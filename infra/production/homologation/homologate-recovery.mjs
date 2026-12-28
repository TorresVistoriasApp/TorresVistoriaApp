#!/usr/bin/env node
/**
 * Homologação LOCAL do backup, da perda total e da recuperação, com o compose.yaml e os scripts de produção.
 *
 *   node infra/production/homologation/homologate-recovery.mjs <versão das imagens> [--quick] [--keep]
 *
 * Cria dados pela API, copia banco e arquivos para um S3 descartável com versionamento, destrói tudo que ficaria no servidor
 * e no R2, recupera e compara registro por registro e byte por byte. Mede RPO e RTO: o RPO no pior momento, logo antes de um
 * segmento de WAL ser arquivado, com o prazo real de 5 minutos (--quick usa 30 s e não serve como medida).
 * Nada é lido de `.env`, e nenhum serviço real é acessado. Remove só o que criou.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { V1, admin, age, anonymous, apiReady, bootstrapCodeOf, check, complete, compose, container, draft, emissionsOf, environment, execute, firstAccess, flags, job, login, must, people, prepare, project, psql, r2, release, run, secrets, sleep, stage, until, work } from "./harness.mjs";

const quick = flags.has("--quick");
const archiveTimeout = quick ? 30 : 300;
environment.TORRES_PG_ARCHIVE_TIMEOUT = String(archiveTimeout);
const state = path.join(work, "state");
mkdirSync(state);
writeFileSync(path.join(work, "empty.env"), "");
const posix = (file) => file.replaceAll("\\", "/");
const sha = (body) => createHash("sha256").update(body).digest("hex");

// --- Scripts do servidor, com a stack de homologação no lugar da de produção ---
const serverEnv = {
  MSYS_NO_PATHCONV: "1",
  COMPOSE_FILE: ["infra/production/compose.yaml", "infra/production/homologation/compose.homologation.yaml"].join(path.delimiter),
  COMPOSE_ENV_FILES: posix(path.join(work, "empty.env")),
  TORRES_STATE_DIR: posix(state),
  TORRES_JOB_PREFIX: `${project}-job`,
};
const script = (name, args = [], env = {}) => run("bash", [`infra/production/scripts/${name}`, ...args], { env: { ...serverEnv, ...env } });
const jsonOf = (output, code) => output.split("\n").filter((line) => line.includes(`"code":"${code}"`)).map((line) => JSON.parse(line.slice(line.indexOf("{")))).at(-1);
const runJob = async (name) => { const result = await script("run-job.sh", [name]); return { ...result, event: (code) => jsonOf(result.output, code) }; };

// --- Destino do backup: pedidos S3 assinados, a partir de um container da rede ---
const s3 = (code) => must("docker", ["exec", "-i", "-w", "/app/server", container("r2"), "node", "--input-type=module", "-"], {
  input: `import https from "node:https"; import { readFileSync } from "node:fs"; import { createHash } from "node:crypto"; import { signRequest } from "/app/server/dist/infra/storage/s3-signer.js";
    const read = (name) => readFileSync("/homologation/secrets/" + name, "utf8").trim();
    const send = (method, target, body = "") => new Promise((resolve, reject) => {
      const url = new URL("https://s3.torres.test:9000" + target); const payloadHash = createHash("sha256").update(body).digest("hex");
      const signed = signRequest({ method, url, headers: {}, payloadHash }, { accessKeyId: read("backup_db_s3_key_id"), secretAccessKey: read("backup_db_s3_secret"), region: "eu-central-1" }, new Date());
      https.request(url, { method, ca: read("db_ca_cert"), headers: signed }, (response) => { let text = ""; response.on("data", (chunk) => { text += chunk; }).on("end", () => resolve({ status: response.statusCode, text })); }).on("error", reject).end(body);
    });
    const list = async (bucket, prefix) => { const keys = []; let token = ""; do { const { text } = await send("GET", "/" + bucket + "?" + (token ? "continuation-token=" + encodeURIComponent(token) + "&" : "") + "list-type=2&prefix=" + encodeURIComponent(prefix)); keys.push(...[...text.matchAll(/<Key>([^<]+)</g)].map((m) => m[1])); token = /<NextContinuationToken>([^<]+)</.exec(text)?.[1] ?? ""; } while (token); return keys; };
    const encode = (key) => key.split("/").map(encodeURIComponent).join("/");
    ${code}`,
}).then((out) => out.trim());
const stored = (command) => must("docker", ["exec", container("s3"), "sh", "-c", `cd /data/b && ${command}`]).then((out) => out.trim());

// --- Avisos recebidos ---
const alerts = [];
let refuseAlerts = false;
const receiver = http.createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (refuseAlerts) return void response.writeHead(500).end();
  alerts.push(request.url === "/heartbeat" ? "heartbeat" : JSON.parse(body).text);
  response.end();
});
const monitor = async (env) => { const from = alerts.length; const result = await script("monitor.sh", [], env); return { ...result, sent: alerts.slice(from).filter((text) => text !== "heartbeat").join("\n"), beats: alerts.slice(from).filter((text) => text === "heartbeat").length }; };

/** Fotografia de todas as tabelas: quantidade e hash do conteúdo, linha a linha. */
const snapshot = async () => {
  const tables = (await psql("SELECT format('%I.%I', n.nspname, c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' ORDER BY 1")).split("\n");
  const rows = await psql(tables.map((name) => `SELECT '${name}', count(*), md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) FROM ${name} t;`).join("\n"));
  return new Map(rows.split("\n").map((line) => { const [name, count, hash] = line.split("|"); return [name, `${count} ${hash}`]; }));
};
const differences = (a, b, ignore = []) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => !ignore.includes(name) && a.get(name) !== b.get(name));
const archived = () => psql("SELECT coalesce(last_archived_wal, '') FROM pg_stat_archiver");
/** Fecha o segmento atual e espera chegar ao destino. */
async function flushWal() {
  // A marca garante que há o que arquivar: num segmento vazio a troca não faz nada.
  await psql("SELECT pg_create_restore_point('homologacao')");
  const wal = await psql("SELECT pg_walfile_name(pg_switch_wal())");
  await until(`WAL ${wal} arquivado`, async () => (await archived()) >= wal, 90_000);
}
/** Perda total: containers, volumes do banco e todos os objetos do R2 (que o simulado guarda só na memória). */
async function destroyServer() {
  await must("docker", compose("kill"));
  await must("docker", compose("rm", "--force", "api", "proxy", "postgres", "r2"));
  await must("docker", ["volume", "rm", `${project}_pg_data`, `${project}_pg_socket`]);
  await must("docker", compose("up", "-d", "r2", "s3"));
  await until("R2 novo, vazio", async () => (await r2()).objects.length === 0);
}

async function main() {
  stage("Preparação");
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const { readable } = await prepare();
  for (const [file, route] of [["alert_webhook_url", "alert"], ["alert_heartbeat_url", "heartbeat"]]) writeFileSync(path.join(secrets, file), `http://127.0.0.1:${receiver.address().port}/${route}\n`);
  await must("docker", compose("up", "-d", "--wait", "postgres", "r2", "s3"));
  await s3(`for (const bucket of ["torres-db", "torres-arquivos"]) { const { status, text } = await send("PUT", "/" + bucket + "?versioning=", '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>'); if (status !== 200) throw new Error(status + text); }`);
  await must("docker", compose("run", "--rm", "-T", "db-provision"));
  const plan = /^Plano: (\S+)/m.exec(await must("docker", compose("run", "--rm", "-T", "migrations")))[1];
  await must("docker", compose("run", "--rm", "-T", "migrations", "node", "dist/migrate-remote.js", "up", "--plan", plan));
  await must("docker", compose("up", "-d", "--wait", "--wait-timeout", "120", "api", "proxy"));
  await apiReady();
  const hidden = (person) => [[/Senha de quem autoriza \(oculta\): $/, () => people.platform.password], [/Senha da conta \(oculta\): $/, person.password], [/Confirme a senha: $/, person.password]];
  await admin(`create-platform-admin --email ${people.platform.email}`, hidden(people.platform));
  await firstAccess(people.platform, bootstrapCodeOf((await admin(`issue-mfa-bootstrap --email ${people.platform.email}`, [])).output.replaceAll("\r", "")));
  await admin(`create-tenant --name "Empresa de Homologacao" --status active --admin-email ${people.owner.email}`, hidden(people.owner));
  const issuer = await people.platform.totp.code();
  await firstAccess(people.owner, bootstrapCodeOf((await admin(`issue-mfa-bootstrap --email ${people.owner.email} --issued-by ${people.platform.email}`, [...hidden(people.owner), [/autenticador de quem autoriza \(oculto\): $/, issuer]])).output.replaceAll("\r", "")));
  let { client } = await login(people.owner);
  const type = (await client.post(`${V1}/inspection-types`, { name: "Vistoria Cautelar", price: "350.00" })).json;
  const typeId = type.id ?? type.inspectionType?.id;
  const issue = async (plate) => {
    const inspection = await draft(client, typeId, plate);
    const done = await complete(client, inspection);
    if (done.status !== 200) throw new Error(`laudo: ${done.status} ${done.raw}`);
    return { ...inspection, laudo: done.json.laudo, pdf: (await client.get(`${inspection.base}/laudo/content`)).raw, photo: (await client.get(`${inspection.base}/photos/${inspection.photoId}/content`)).raw };
  };
  const [one, two] = [await issue("REC1A23"), await issue("REC2A23")];
  const open = await draft(client, typeId, "REC3A23");
  // Emissão cortada no meio: PDF gravado, sem laudo.
  await r2("hold=laudos");
  const cut = complete(client, open).catch(() => null);
  await until("PDF gravado", async () => (await r2()).waiting === 1);
  await must("docker", ["kill", container("api")]);
  await cut;
  await r2("hold=none");
  await must("docker", ["start", container("api")]);
  await apiReady();
  check("dados criados: 2 laudos, 3 fotos, 1 emissão pendente", (await r2()).objects.length === 6 && (await emissionsOf(open)) === "pending");

  stage("Por que não pg_dump");
  const ownerUrl = readFileSync(path.join(secrets, "migration_database_url"), "utf8").trim();
  const dump = (...args) => run("docker", ["exec", "-e", "PGSSLMODE=require", container("postgres"), "pg_dump", ...args, "--data-only", "--table=vistoria.inspection_laudos", ownerUrl.replace("db.torres.internal", "127.0.0.1")]);
  const [refused, silent] = [await dump(), await dump("--enable-row-security")];
  check("dono das tabelas: pg_dump falha por causa da RLS", refused.code !== 0 && /row.level security/i.test(refused.output), refused.output.slice(-200));
  check("com --enable-row-security: termina sem erro e SEM os laudos", !silent.output.includes(one.laudo.verificationCode), `código ${silent.code}`);

  stage("Backup");
  const [backup, ...copies] = await Promise.all([runJob("db-backup"), runJob("file-backup"), runJob("file-backup")]);
  const full = backup.event("DB_BACKUP_FINISHED");
  check("backup completo, com identificação, horário, tamanho e verificação", backup.code === 0 && full.type === "full" && full.verified === true && full.databaseBytes > 0 && /^\d{8}-\d{6}F$/.test(full.label), backup.output.slice(-600));
  check("agendadores simultâneos: um executa, o outro sai com 75", copies.map(({ code }) => code).sort().join() === "0,75", copies.map(({ code, output }) => `${code} ${output.slice(-300)}`).join(" | "));
  check("arquivos copiados: fotos, PDFs e o PDF sem laudo", copies.find(({ code }) => code === 0)?.event("FILE_BACKUP_FINISHED").copied === 6);
  const twins = await Promise.all([job("file-backup"), job("file-backup")]);
  check("cópias simultâneas fora do agendador não se atrapalham nem duplicam", twins.every(({ code, event }) => code === 0 && event("FILE_BACKUP_FINISHED").copied === 0));
  const twoBackups = await Promise.all([job("db-backup"), job("db-backup")]);
  check("backups simultâneos do banco: a trava recusa um deles", twoBackups.map(({ code }) => code).sort().join() === "0,1" && twoBackups.find(({ code }) => code === 1).event("DB_BACKUP_FINISHED").reason === "already_running", twoBackups.map(({ code, output }) => `${code} ${output.slice(-200)}`).join(" | "));
  check("o seguinte é diferencial", twoBackups.find(({ code }) => code === 0)?.event("DB_BACKUP_FINISHED").type === "diff");
  check("verificação completa da cópia dos arquivos", (await job2("file-backup-verify", "node", "dist/file-backup.js", "verify", "--all")).event("FILE_VERIFY_FINISHED").verified === 6);
  await runJob("file-backup-verify");
  const plain = await stored(`grep -rlE '%PDF-|WEBP|REC1A23|${one.laudo.verificationCode}|SCRAM-SHA-256' . | wc -l`);
  check("nada legível no destino: nem PDF, foto, placa, código ou senha", plain === "0", plain);
  const keys = ["backup_db_cipher_pass", "backup_files_keys", "backup_db_s3_secret"].map((name) => readFileSync(path.join(secrets, name), "utf8").trim().replace(/^1:/, ""));
  check("chaves fora do destino e da saída dos comandos", (await stored(`grep -rlF -e '${keys[0]}' -e '${keys[1]}' . | wc -l`)) === "0" && !keys.some((key) => backup.output.includes(key)));
  const rehearsal = await runJob("db-restore-test");
  check("teste periódico de restauração", rehearsal.code === 0 && rehearsal.event("DB_RESTORE_TEST_FINISHED").tables === (await snapshot()).size, rehearsal.output.slice(-600));
  for (const name of ["photo-maintenance", "auth-cleanup"]) await runJob(name);

  stage("Monitoramento");
  const calm = await monitor();
  check("tudo certo: nenhum aviso, só o sinal externo", calm.code === 0 && calm.sent === "" && calm.beats === 1, calm.output.slice(-600));
  const crowded = await monitor({ TORRES_DISK_ALERT_PERCENT: "0", TORRES_CERT_ALERT_DAYS: "500" });
  check("avisa disco cheio e certificados a vencer", crowded.code === 2 && /Disco \(dados\)/.test(crowded.sent) && /Certificado do site/.test(crowded.sent) && /Certificado do banco/.test(crowded.sent), crowded.output);
  const repeated = await monitor({ TORRES_DISK_ALERT_PERCENT: "0", TORRES_CERT_ALERT_DAYS: "500" });
  check("problema já avisado não repete", repeated.code === 2 && repeated.sent === "");
  check("avisa quando acaba", /Resolvido: disk-dados/.test((await monitor()).sent));

  stage("Falhas do destino e do armazenamento");
  await must("docker", ["stop", container("s3")]);
  const offline = await Promise.all([runJob("file-backup"), runJob("db-backup")]);
  check("destino fora: as duas cópias falham com código próprio", offline[0].code === 2 && offline[1].code === 1 && offline[1].event("DB_BACKUP_FINISHED").status === "failed", offline.map(({ code, output }) => `${code} ${output.slice(-300)}`).join(" | "));
  await psql("SELECT pg_switch_wal()");
  await until("falha de WAL registrada", async () => (await psql("SELECT failed_count > 0 FROM pg_stat_archiver")) === "t", 90_000);
  const four = await issue("REC4A23");
  check("a produção continua emitindo laudos sem o destino do backup", four.pdf.subarray(0, 5).toString() === "%PDF-");
  const down = await monitor();
  check("avisa backup, cópia dos arquivos e WAL", /Backup do banco: falhou/.test(down.sent) && /Cópia dos arquivos do R2: terminou com pendências/.test(down.sent) && /arquivar o WAL/.test(down.sent), down.output);
  await must("docker", ["start", container("s3")]);
  await flushWal();
  check("destino de volta: o WAL guardado é enviado, sem lacuna", (await runJob("file-backup")).code === 0 && (await runJob("db-backup")).code === 0 && (await job2("db-backup", "db-backup.sh", "verify")).code === 0);
  await r2("status=503");
  const noSource = await runJob("file-backup");
  await r2("status=none");
  check("R2 principal fora: código 2", noSource.code === 2 && noSource.event("FILE_BACKUP_FINISHED").status === "incomplete");
  await must("docker", ["stop", container("api")]);
  refuseAlerts = true;
  const undelivered = await monitor();
  refuseAlerts = false;
  const retried = await monitor();
  check("aviso não entregue é tentado de novo", undelivered.code === 1 && /Serviço api indisponível/.test(retried.sent), `${undelivered.code} ${retried.sent}`);
  await must("docker", ["start", container("api")]);
  await apiReady();

  stage("Cópia adulterada, apagada e chave ausente");
  const target = (await r2()).objects.find((entry) => entry.key.includes("/laudos/")).key.replace(/^\/[^/]+\//, "");
  const copy = `torres-arquivos/files/v1/objects/${target}`;
  await s3(`await send("DELETE", "/${copy}");`);
  const missing = await job2("file-backup-verify", "node", "dist/file-backup.js", "verify", "--all");
  check("cópia de arquivo apagada: verificação acusa", missing.code === 2 && missing.event("FILE_VERIFY_FINISHED").missing === 1, missing.output.slice(-300));
  const refill = await runJob("file-backup");
  check("a cópia seguinte repõe e avisa", refill.code === 2 && refill.event("FILE_BACKUP_FINISHED").reason === "backup_objects_were_missing" && (await runJob("file-backup")).code === 0, refill.output.slice(-300));
  await stored(`cp ${copy} /data/keep && printf XXXX | dd of=${copy} bs=1 seek=900 conv=notrunc 2>/dev/null`);
  const tampered = await job2("file-backup-verify", "node", "dist/file-backup.js", "verify", "--all");
  await stored(`cat /data/keep > ${copy}`);
  check("cópia de arquivo adulterada: verificação acusa", tampered.code === 2 && tampered.event("FILE_VERIFY_FINISHED").corrupt === 1, tampered.output.slice(-300));
  const wal = await stored("find torres-db/db/archive -name '*.zst' | sort | head -n 1");
  await stored(`cp ${wal} /data/keep && printf XXXX | dd of=${wal} bs=1 seek=900 conv=notrunc 2>/dev/null`);
  const brokenDb = await job2("db-backup", "db-backup.sh", "verify");
  await stored(`cat /data/keep > ${wal}`);
  check("backup do banco adulterado: código 2", brokenDb.code === 2 && brokenDb.event("DB_BACKUP_FINISHED").reason === "verify_failed", brokenDb.output.slice(-300));
  const withSecret = async (name, value, work) => { const file = path.join(secrets, name); renameSync(file, `${file}.keep`); if (value !== null) writeFileSync(file, value); readable(); try { return await work(); } finally { rmSync(file, { force: true }); renameSync(`${file}.keep`, file); } };
  const otherKey = await withSecret("backup_files_keys", `2:${randomBytes(32).toString("base64url")}`, () => job2("file-backup-verify", "node", "dist/file-backup.js", "verify", "--all", { TORRES_BACKUP_FILES_KEY_VERSION: "2" }));
  check("sem a chave dos arquivos: código 2, motivo explícito", otherKey.code === 2 && /key_missing/.test(otherKey.output), otherKey.output.slice(-300));
  const wrongPass = await withSecret("backup_db_cipher_pass", "x".repeat(64), () => job2("db-backup", "db-backup.sh", "verify"));
  check("chave errada do banco: não abre", wrongPass.code === 2, `${wrongPass.code}`);
  const noPass = await withSecret("backup_db_cipher_pass", "", () => job2("db-backup", "db-backup.sh", "diff"));
  check("chave ausente do banco: recusado antes de copiar", noPass.code === 1 && noPass.event("DB_BACKUP_FINISHED").reason === "config_invalid", noPass.output.slice(-300));
  const small = await run("docker", ["run", "--rm", "--network", `${project}_backup`, "--tmpfs", "/restore:uid=999,gid=999,size=16m", "--tmpfs", "/run/torres-backup:uid=999,gid=999,mode=0700", "--volumes-from", container("postgres"), "-e", "BACKUP_DB_ENDPOINT=https://s3.torres.test:9000", "-e", "BACKUP_DB_BUCKET=torres-db", "-e", "BACKUP_DB_REGION=eu-central-1", "-v", `${environment.TORRES_SECRETS_DIR}:/run/secrets:ro`, "--entrypoint", "db-restore-test.sh", `torres/postgres:${release}`], { env: { MSYS_NO_PATHCONV: "1" } });
  check("disco insuficiente para o teste de restauração: recusa antes de começar", small.code === 1 && /not_enough_disk/.test(small.output), small.output.slice(-300));
  const occupied = await script("recover.sh", ["db", "latest"]);
  check("recuperação recusada com o banco no ar", occupied.code === 1 && /pare a stack/.test(occupied.output));
  const nonEmpty = await job2("db-restore", "db-restore.sh", "latest");
  check("restauração recusada em volume com dados", nonEmpty.code === 1 && /não está vazio/.test(nonEmpty.output) && (await psql("SELECT 1")) === "1");

  stage("Perda total no pior momento");
  await psql("CREATE TABLE public.rpo_probe (at timestamptz NOT NULL)");
  await runJob("file-backup");
  const late = await issue("REC5A23"); // banco arquivado, arquivos ainda não copiados
  const lateLaudo = await psql(`SELECT id FROM vistoria.inspection_laudos WHERE inspection_id = '${late.id}'`);
  await flushWal();
  const [archivedAt, before] = [Date.now(), await snapshot()];
  const lastSegment = await archived();
  let writing = true;
  const writer = (async () => { while (writing) { await psql("INSERT INTO public.rpo_probe VALUES (clock_timestamp())"); await sleep(1_000); } })();
  const wait = (archiveTimeout - 12) * 1000 - (Date.now() - archivedAt);
  console.log(`     escrevendo a cada segundo por ${Math.round(wait / 1000)} s, até logo antes do próximo arquivamento`);
  await sleep(wait);
  writing = false;
  await writer;
  check("nenhum segmento arquivado desde então", (await archived()) === lastSegment);
  const lostAt = new Date(await psql("SELECT max(at) FROM public.rpo_probe"));
  await destroyServer();

  const recovering = Date.now();
  const database = await script("recover.sh", ["db", "latest"]);
  check("banco restaurado", database.code === 0 && /Pendentes: 0\./.test(database.output), database.output.slice(-1500));
  const databaseSeconds = Math.round((Date.now() - recovering) / 1000);
  const after = await snapshot();
  const filesBack = await script("recover.sh", ["files"]);
  await must("docker", compose("up", "-d", "--wait", "--wait-timeout", "120", "api", "proxy"));
  await apiReady();
  const rto = Math.round((Date.now() - recovering) / 1000);
  const restoredTo = await psql("SELECT coalesce(max(at)::text, '') FROM public.rpo_probe");
  const rpo = Math.round((lostAt - (restoredTo ? new Date(restoredTo) : archivedAt)) / 1000);
  console.log(`     RTO medido: ${rto} s (banco ${databaseSeconds} s). RPO medido: ${rpo} s (prazo de arquivamento: ${archiveTimeout} s).`);
  check("RPO dentro da meta de 15 min", rpo <= 900);
  check("RTO dentro da meta de 4 h, com este volume de dados", rto <= 4 * 3600);
  const changed = differences(before, after, ["public.rpo_probe"]);
  check(`todas as ${after.size} tabelas idênticas ao último WAL arquivado, linha a linha`, changed.length === 0, changed.join());

  stage("Reconciliação");
  const restoredFiles = jsonOf(filesBack.output, "RECOVERY_FILES_FINISHED");
  const report = jsonOf(filesBack.output, "RECOVERY_CHECK_FINISHED");
  check("laudo posterior à última cópia dos arquivos é apontado, não escondido", filesBack.code === 2 && restoredFiles?.notInBackup === 2 && report?.laudosMissingPdf === 1 && report.photosMissing === 1 && report.hashMismatch === 0 && filesBack.output.includes(`"laudosMissingPdf","kind":"laudo","id":"${lateLaudo}"`), filesBack.output.slice(-1500));
  check("emissão pendente aparece no relatório", report?.emissionsUnsettled === 1 && report.status === "attention");
  check("o monitoramento avisa a reconciliação com pendências", /após restauração: terminou com pendências/.test((await monitor()).sent));
  const names = (await r2()).objects.map((entry) => entry.key);
  const again = await script("recover.sh", ["files"]);
  check("repetir não grava nada", jsonOf(again.output, "RECOVERY_FILES_FINISHED")?.restored === 0 && (await r2()).objects.length === names.length);
  const laudoKey = names.find((key) => key.includes(`/${one.id}/laudos/`));
  const photoKey = names.find((key) => key.includes(`/${two.id}/photos/`));
  const swap = (key) => key.replace(/[0-9a-f]{12}(\.pdf)?$/, "000000000000$1");
  await r2(`copy=${encodeURIComponent(`${laudoKey},${swap(laudoKey)}`)}`);
  await r2(`copy=${encodeURIComponent(`${photoKey},${swap(photoKey)}`)}`);
  await r2(`corrupt=${encodeURIComponent(photoKey)}`);
  const messy = (await job("recovery")).event("RECOVERY_CHECK_FINISHED");
  check("PDF sem laudo, foto órfã e hash divergente são apontados", messy?.pdfsWithoutLaudo === 1 && messy.photosOrphaned === 1 && messy.hashMismatch === 1, JSON.stringify(messy));
  await r2("status=503");
  const blind = await job("recovery");
  await r2("status=none");
  check("R2 fora: sem conclusão, nada dado como ausente", blind.code !== 0 && !/laudosMissingPdf":[1-9]/.test(blind.output), blind.output.slice(-400));
  check("a reconciliação não apaga nem altera nada", (await r2()).objects.length === names.length + 2 && differences(after, await snapshot(), ["public.rpo_probe", "iam.sessions"]).length === 0);
  await r2(`remove=${encodeURIComponent(photoKey)}`);
  await r2(`remove=${encodeURIComponent(swap(photoKey))}`);
  await r2(`remove=${encodeURIComponent(swap(laudoKey))}`);
  check("foto adulterada no principal volta da cópia", jsonOf((await script("recover.sh", ["files"])).output, "RECOVERY_FILES_FINISHED")?.restored === 1);

  stage("API depois da recuperação");
  ({ client } = await login(people.owner));
  check("login com a senha e o MFA de antes", client.session !== undefined);
  let intact = 0;
  for (const item of [one, two, four]) {
    const [pdf, photo] = [await client.get(`${item.base}/laudo/content`), await client.get(`${item.base}/photos/${item.photoId}/content`)];
    const valid = (await anonymous.get(`${V1}/public/laudos/${item.laudo.verificationCode}`)).json;
    if (pdf.raw.equals(item.pdf) && sha(pdf.raw) === item.laudo.sha256 && photo.raw.equals(item.photo) && valid?.valid && valid.integrity === "OK") intact += 1;
  }
  check("PDFs e fotos idênticos byte a byte, com validação pública", intact === 3, `${intact} de 3`);
  check("novo laudo emitido no ambiente recuperado", (await issue("REC6A23")).pdf.length > 0);
  await age();
  check("emissão cortada antes da perda é apurada pela conciliação", (await job("photo-maintenance")).event("LAUDO_RECONCILIATION_FINISHED")?.orphaned === 1 && (await emissionsOf(open)) === "orphaned");
  const [dbAgain, filesAgain] = [await runJob("db-backup"), await runJob("file-backup")];
  check("os backups continuam no mesmo destino depois da recuperação", dbAgain.code === 0 && filesAgain.code === 0, `${dbAgain.output.slice(-300)} ${filesAgain.output.slice(-300)}`);

  stage("Volta no tempo, com o repositório do backup apagado");
  await flushWal();
  await sleep(1_500);
  const instant = (await psql("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') || '+00'"));
  await sleep(1_500);
  const good = await snapshot();
  await psql("BEGIN; SET LOCAL session_replication_role = replica; DELETE FROM vistoria.inspection_laudos; COMMIT;");
  await flushWal();
  await sleep(1_500);
  const repoInstant = `${new Date().toISOString().slice(0, 19).replace("T", " ")}+00`;
  await sleep(1_500);
  const erased = await s3(`const keys = await list("torres-db", "db/"); for (const key of keys) await send("DELETE", "/torres-db/" + encode(key)); console.log(keys.length + " " + (await list("torres-db", "db/")).length);`);
  await must("docker", compose("stop", "api", "proxy"));
  await must("docker", compose("rm", "--force", "--stop", "postgres"));
  await must("docker", ["volume", "rm", `${project}_pg_data`]);
  const gone = await script("recover.sh", ["db", "latest"]);
  check(`repositório apagado (${erased.split(" ")[0]} objetos): restauração comum falha, sem banco vazio no ar`, /^\d+ 0$/.test(erased) && gone.code !== 0 && (await run("docker", ["exec", container("postgres"), "true"])).code !== 0, gone.output.slice(-300));
  const back = await script("recover.sh", ["db", "time", instant, "--repo-at", repoInstant]);
  check("versionamento do destino: restaurado como era antes da exclusão", back.code === 0, back.output.slice(-1500));
  const returned = differences(good, await snapshot());
  check("banco no instante pedido, com os laudos apagados depois dele", returned.length === 0, returned.join());

  stage("Segredos nos registros");
  const everything = `${await must("docker", compose("logs", "--no-color"))}${readFileSync(path.join(state, "jobs.log"), "utf8")}`;
  const values = [...keys, ...["backup_db_s3_key_id", "r2_backup_secret_access_key"].map((name) => readFileSync(path.join(secrets, name), "utf8").trim()), one.laudo.verificationCode, people.owner.email];
  check("nenhum segredo, e-mail ou código nos logs e no histórico", values.every((value) => !everything.includes(value)));
  check("histórico com início, fim, duração, código e resumo", readFileSync(path.join(state, "jobs.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).every((entry) => entry.job && entry.startedAt && entry.finishedAt && entry.seconds >= 0 && Number.isInteger(entry.exitCode)));
}

/** Serviço com outro comando, fora do registro do agendador. */
async function job2(service, ...command) {
  const env = typeof command.at(-1) === "object" ? command.pop() : {};
  const { code, output } = await run("docker", compose("run", "--rm", "--no-deps", "-T", service, ...command), { env });
  return { code, output, event: (name) => jsonOf(output, name) };
}

await execute(main, { onEnd: () => receiver.close() });
