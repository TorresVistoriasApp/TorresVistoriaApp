/**
 * Base comum dos roteiros de homologação: projeto do Compose com nome próprio, segredos temporários, cliente HTTP da API e
 * remoção do que foi criado. Usada por homologate.mjs e homologate-recovery.mjs.
 */
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const release = process.argv[2];
if (!release || release.startsWith("--")) throw new Error("Informe a versão das imagens.");
const flags = new Set(process.argv.slice(3));
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const project = `torres-homolog-${randomBytes(3).toString("hex")}`;
const work = mkdtempSync(path.join(tmpdir(), `${project}-`));
const secrets = path.join(work, "secrets");
const HOST = "vistoria.torres.test";
// Cada roteiro tem portas e rede próprias: podem rodar ao mesmo tempo.
const slot = path.basename(process.argv[1]) === "homologate.mjs" ? 0 : 1;
const HTTPS_PORT = 18443 + slot;
const HTTP_PORT = 18080 + slot;
const PROXY_IP = `172.30.${60 + slot}.2`;
const ORIGIN = `https://${HOST}:${HTTPS_PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Relatório ---
let failed = 0;
let passed = 0;
const fail = () => { failed += 1; };
function check(name, ok, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "ok  " : "FALHA"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const stage = (name) => console.log(`\n# ${name}`);

// --- Processos ---
const environment = {
  ...process.env,
  TORRES_PROJECT: project,
  TORRES_RELEASE: release,
  TORRES_SECRETS_DIR: secrets.replaceAll("\\", "/"),
  TORRES_SITE_ADDRESS: HOST,
  TORRES_HTTP_BIND: `127.0.0.1:${HTTP_PORT}`,
  TORRES_HTTPS_BIND: `127.0.0.1:${HTTPS_PORT}`,
  TORRES_WEB_SUBNET: `172.30.${60 + slot}.0/28`,
  TORRES_WEB_DYNAMIC_RANGE: `172.30.${60 + slot}.8/29`,
  TORRES_PROXY_IP: PROXY_IP,
  AUTH_VISTORIA_ORIGINS: ORIGIN,
  R2_ENDPOINT: "https://r2.torres.test:9443",
  R2_BUCKET: "torres-homologacao",
  MFA_ENCRYPTION_KEY_VERSION: "1",
  MFA_RECOVERY_HMAC_KEY_VERSION: "1",
  TORRES_BACKUP_DB_ENDPOINT: "https://s3.torres.test:9000",
  TORRES_BACKUP_DB_BUCKET: "torres-db",
  TORRES_BACKUP_DB_REGION: "eu-central-1",
  TORRES_BACKUP_FILES_ENDPOINT: "https://s3.torres.test:9000",
  TORRES_BACKUP_FILES_BUCKET: "torres-arquivos",
  TORRES_BACKUP_FILES_REGION: "eu-central-1",
};
function run(command, args, { input, onOutput, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env: { ...environment, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk) => { output += chunk; onOutput?.(output, child.stdin); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
    if (!onOutput) child.stdin.end(input ?? "");
  });
}
async function must(command, args, options) {
  const result = await run(command, args, options);
  if (result.code !== 0) throw new Error(`${command} ${args.slice(0, 8).join(" ")} → ${result.code}\n${result.output.slice(-2000)}`);
  return result.output;
}
const files = ["compose", "-f", "infra/production/compose.yaml", "-f", "infra/production/homologation/compose.homologation.yaml"];
const compose = (...args) => [...files, ...args];
const container = (service) => `${project}-${service}-1`;
const psql = (sql, database = "torres") => must("docker", ["exec", "-i", container("postgres"), "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], { input: sql }).then((out) => out.trim());
const r2 = async (query = "") => JSON.parse(await must("docker", ["exec", container("r2"), "node", "-e", `fetch("http://127.0.0.1:9444/__control?${query}").then((r) => r.text()).then((t) => process.stdout.write(t))`]));
const inspect = async (service, format) => (await must("docker", ["inspect", "-f", format, container(service)])).trim();
async function until(what, probe, timeoutMs = 60_000) {
  const limit = Date.now() + timeoutMs;
  for (;;) {
    if (await probe().catch(() => false)) return;
    if (Date.now() > limit) throw new Error(`Tempo esgotado: ${what}`);
    await sleep(500);
  }
}
const job = async (service) => {
  const { code, output } = await run("docker", compose("run", "--rm", "-T", service));
  const events = output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  return { code, output, event: (name) => events.findLast((entry) => entry.code === name) };
};
/** Comando administrativo num terminal de verdade (pseudoterminal dentro do container), respondendo a cada pergunta. */
async function admin(command, answers) {
  let consumed = 0;
  return run("docker", compose("run", "--rm", "-i", "-T", "admin", "script", "-qec", `node dist/admin-remote.js ${command}`, "/dev/null"), {
    onOutput(output, stdin) {
      const pending = output.slice(consumed);
      const phrase = /digite "([^"]+)": $/.exec(pending);
      const reply = phrase ? phrase[1] : answers.find(([pattern]) => pattern.test(pending))?.[1];
      if (reply === undefined) return;
      consumed = output.length;
      stdin.write(`${typeof reply === "function" ? reply() : reply}\n`);
    },
  });
}

// --- Cliente HTTP: nome público resolvido para 127.0.0.1, certificado conferido com a CA temporária ---
let ca;
class Client {
  cookies = new Map();
  session = null;
  request(method, url, { body, headers = {}, onRequest } = {}) {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const write = method === "GET" ? {} : { origin: ORIGIN, "x-torres-request": "1", ...(this.session ? { "x-torres-session": this.session } : {}) };
    return new Promise((resolve, reject) => {
      const request = https.request({
        host: HOST, port: HTTPS_PORT, path: url, method, ca, agent: false,
        lookup: (_name, options, done) => (options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)),
        headers: { ...write, ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}), ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...headers },
      }, async (response) => {
        const chunks = [];
        try { for await (const chunk of response) chunks.push(chunk); } catch (error) { reject(error); return; }
        for (const line of response.headers["set-cookie"] ?? []) {
          const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
          if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
          else this.cookies.set(name, value);
        }
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString("utf8")); } catch { /* não é JSON */ }
        resolve({ status: response.statusCode, headers: response.headers, raw, json });
      });
      request.on("error", reject);
      onRequest?.(request);
      request.end(payload);
    });
  }
  get(url, options) { return this.request("GET", url, options); }
  post(url, body, options = {}) { return this.request("POST", url, { ...options, body }); }
  put(url, body) { return this.request("PUT", url, { body }); }
}
const V1 = "/api/v1/vistoria";
const anonymous = new Client();

// --- TOTP: cada código serve uma vez, então espera o próximo intervalo quando preciso ---
function base32(text) {
  const bits = [...text].map((char) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char).toString(2).padStart(5, "0")).join("");
  return Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
}
class Authenticator {
  last = 0;
  constructor(key) { this.key = base32(key); }
  async code() {
    while (Math.floor(Date.now() / 30_000) <= this.last) await sleep(500);
    this.last = Math.floor(Date.now() / 30_000);
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(this.last));
    const mac = createHmac("sha1", this.key).update(counter).digest();
    const offset = mac[19] & 15;
    return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
  }
}
const password = () => `Aa1!${randomBytes(12).toString("base64url")}`;
const people = { platform: { email: "plataforma@exemplo.test", password: password() }, owner: { email: "responsavel@exemplo.test", password: password() } };
const bootstrapCodeOf = (output) => /^\s*(?:C[óo]digo[^:\n]*:\s*)?([A-Za-z0-9_-]{40,})\s*$/m.exec(output)?.[1];

async function firstAccess(person, bootstrapCode) {
  const client = new Client();
  const started = await client.post(`${V1}/auth/mfa/bootstrap`, { email: person.email, password: person.password, bootstrapCode });
  if (started.status !== 200) throw new Error(`primeiro acesso: ${started.status} ${started.raw}`);
  person.totp = new Authenticator(started.json.enrollment.manualEntryKey);
  return client.post(`${V1}/auth/mfa/bootstrap/confirm`, { code: await person.totp.code() });
}
async function login(person) {
  const client = new Client();
  const first = await client.post(`${V1}/auth/login`, { email: person.email, password: person.password });
  const second = first.json?.mfaRequired ? await client.post(`${V1}/auth/mfa/verify`, { code: await person.totp.code() }) : first;
  if (second.status !== 200) throw new Error(`login: ${first.status}/${second.status} ${second.raw}`);
  client.session = (await client.get(`${V1}/session/identity`)).json.session.id;
  return { client, first, second };
}

// --- Vistoria completa pela API ---
let photo;
async function draft(client, typeId, plate) {
  const created = await client.post(`${V1}/inspections`, { inspectionTypeId: typeId, inspectionDate: "2026-12-20", clientName: "Cliente de homologação", plate, chassis: "9BWZZZ377VT004251", brand: "Fiat", model: "Uno", situation: "PARTICULAR" });
  if (created.status !== 201) throw new Error(`vistoria: ${created.status} ${created.raw}`);
  const base = `${V1}/inspections/${created.json.id}`;
  const checklist = await client.get(`${base}/checklist`);
  for (const category of checklist.json.categories) {
    for (const item of category.items) {
      const saved = await client.put(`${base}/checklist/items`, { category: category.key, itemName: item.name, status: "CONFORME", notes: null, rowVersion: 0 });
      if (saved.status === 429) throw new Error("limite de requisições atingido no checklist");
      if (saved.status !== 200) throw new Error(`checklist: ${saved.status} ${saved.raw}`);
    }
  }
  const uploaded = await client.post(`${base}/photos`, { category: "DOC_VEICULO", mimeType: "image/webp", data: photo.toString("base64") });
  if (uploaded.status !== 201) throw new Error(`foto: ${uploaded.status} ${uploaded.raw}`);
  const assessed = await client.put(`${base}/assessment`, { opinion: "APROVADO", technicalNotes: "Veículo sem avarias.", rowVersion: 0 });
  if (assessed.status !== 200) throw new Error(`parecer: ${assessed.status} ${assessed.raw}`);
  return { id: created.json.id, rowVersion: created.json.rowVersion, base, photoId: uploaded.json.id ?? uploaded.json.photo?.id };
}
const complete = (client, inspection, options) => client.post(`${inspection.base}/complete`, { rowVersion: inspection.rowVersion }, options);
const statusOf = (inspection) => psql(`SELECT status FROM vistoria.inspections WHERE id = '${inspection.id}'`);
const laudosOf = (inspection) => psql(`SELECT count(*) FROM vistoria.inspection_laudos WHERE inspection_id = '${inspection.id}'`).then(Number);
const emissionsOf = (inspection) => psql(`SELECT string_agg(state, ',' ORDER BY created_at) FROM vistoria.inspection_laudo_emissions WHERE inspection_id = '${inspection.id}'`);
const pdfsOf = async (inspection) => (await r2()).objects.filter((entry) => entry.key.includes(`/inspections/${inspection.id}/laudos/`));
const apiReady = () => until("API pronta", async () => (await anonymous.get("/healthz")).status === 200, 90_000);
/** O superusuário envelhece as pendências; em uso normal isso são 30 minutos. */
const age = () => psql("BEGIN; SET LOCAL session_replication_role = replica; UPDATE vistoria.inspection_laudo_emissions SET created_at = now() - interval '2 hours', next_check_at = NULL; COMMIT;");

/** CA, certificados e segredos temporários, pelos scripts de produção. */
async function prepare() {
  const certs = "infra/production/scripts/init-db-certs.sh";
  const caDir = path.join(work, "ca").replaceAll("\\", "/");
  const secretsDir = environment.TORRES_SECRETS_DIR;
  for (const [host, name] of [[HOST, "proxy_tls"], ["r2.torres.test", "r2_tls"], ["s3.torres.test", "s3_tls"]]) {
    await must("bash", [certs, caDir, secretsDir, host]);
    for (const part of ["cert", "key"]) renameSync(path.join(secrets, `db_server_${part}`), path.join(secrets, `${name}_${part}`));
  }
  await must("bash", [certs, caDir, secretsDir]);
  await must("bash", ["infra/production/scripts/init-secrets.sh", secretsDir]);
  for (const who of ["api", "maintenance", "backup"]) {
    writeFileSync(path.join(secrets, `r2_${who}_access_key_id`), randomBytes(16).toString("hex"));
    writeFileSync(path.join(secrets, `r2_${who}_secret_access_key`), randomBytes(32).toString("hex"));
  }
  // Destino do backup simulado: uma credencial para os dois buckets.
  const [s3Key, s3Secret] = [randomBytes(10).toString("hex"), randomBytes(32).toString("hex")];
  for (const which of ["db", "files"]) {
    writeFileSync(path.join(secrets, `backup_${which}_s3_key_id`), s3Key);
    writeFileSync(path.join(secrets, `backup_${which}_s3_secret`), s3Secret);
  }
  // Em Linux os containers leem com o próprio uid. Aqui os segredos são descartáveis; em produção, secure-secrets.sh.
  const readable = () => { for (const dir of [work, secrets]) chmodSync(dir, 0o755); for (const name of readdirSync(secrets)) chmodSync(path.join(secrets, name), 0o444); };
  readable();
  ca = readFileSync(path.join(secrets, "db_ca_cert"));
  check("gerar segredos de novo é recusado", (await run("bash", ["infra/production/scripts/init-secrets.sh", secretsDir])).code === 1);
  photo = await createRequire(path.join(root, "server/package.json"))("sharp")({ create: { width: 640, height: 480, channels: 3, background: "#225577" } }).webp().toBuffer();
  return { certs, caDir, secretsDir, readable };
}

/** Executa o roteiro e, no fim, remove só o que ele criou. */
async function execute(main, { onError, onEnd } = {}) {
  const started = Date.now();
  try {
    await main();
  } catch (error) {
    fail();
    console.error(`\nINTERROMPIDA: ${error.stack}`);
    await onError?.();
    console.error((await run("docker", compose("logs", "--no-color", "--tail", "15", "api", "proxy", "postgres", "s3"))).output.slice(-5_000));
  } finally {
    await onEnd?.();
    if (flags.has("--keep")) console.log(`\nMantido: projeto ${project}, pasta ${work}`);
    else {
      const down = await run("docker", compose("--profile", "ops", "--profile", "jobs", "down", "--volumes", "--timeout", "5"));
      rmSync(work, { recursive: true, force: true });
      console.log(`\nRemoção do projeto ${project}: ${down.code === 0 ? "concluída" : down.output}`);
    }
    console.log(`${passed} verificações aprovadas, ${failed} falhas, ${Math.round((Date.now() - started) / 1000)} s.`);
    process.exitCode = failed === 0 ? 0 : 1;
  }
}

export { release, flags, root, project, work, secrets, HOST, HTTP_PORT, ORIGIN, PROXY_IP, sleep, check, stage, environment, run, must, compose, container, psql, r2, inspect, until, job, admin, Client, V1, anonymous, Authenticator, people, bootstrapCodeOf, firstAccess, login, draft, complete, statusOf, laudosOf, emissionsOf, pdfsOf, apiReady, age, prepare, execute };
