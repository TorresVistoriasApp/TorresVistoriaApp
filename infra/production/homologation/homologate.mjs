#!/usr/bin/env node
/**
 * Homologação LOCAL da stack de produção, com o compose.yaml real, certificados temporários e R2 simulado.
 *
 *   node infra/production/homologation/homologate.mjs <versão das imagens> [--browser] [--keep]
 *
 * Cria um projeto do Compose com nome próprio e, ao final, remove só ele (containers, redes e volumes) e a pasta
 * temporária dos segredos. Portas só em 127.0.0.1. Nada é lido de `.env`, e nenhum serviço real é acessado.
 * Não valida servidor, DNS, certificado público, firewall nem o R2 de verdade.
 */
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import http from "node:http";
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
const HTTPS_PORT = 18443;
const HTTP_PORT = 18080;
const ORIGIN = `https://${HOST}:${HTTPS_PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Relatório ---
let failed = 0;
let passed = 0;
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
  AUTH_VISTORIA_ORIGINS: ORIGIN,
  R2_ENDPOINT: "https://r2.torres.test:9443",
  R2_BUCKET: "torres-homologacao",
  MFA_ENCRYPTION_KEY_VERSION: "1",
  MFA_RECOVERY_HMAC_KEY_VERSION: "1",
};
function run(command, args, { input, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env: environment, stdio: ["pipe", "pipe", "pipe"] });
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

async function main() {
  stage("Preparação");
  const certs = "infra/production/scripts/init-db-certs.sh";
  const caDir = path.join(work, "ca").replaceAll("\\", "/");
  const secretsDir = environment.TORRES_SECRETS_DIR;
  for (const [host, name] of [[HOST, "proxy_tls"], ["r2.torres.test", "r2_tls"]]) {
    await must("bash", [certs, caDir, secretsDir, host]);
    for (const part of ["cert", "key"]) renameSync(path.join(secrets, `db_server_${part}`), path.join(secrets, `${name}_${part}`));
  }
  await must("bash", [certs, caDir, secretsDir]);
  await must("bash", ["infra/production/scripts/init-secrets.sh", secretsDir]);
  for (const who of ["api", "maintenance"]) {
    writeFileSync(path.join(secrets, `r2_${who}_access_key_id`), randomBytes(16).toString("hex"));
    writeFileSync(path.join(secrets, `r2_${who}_secret_access_key`), randomBytes(32).toString("hex"));
  }
  // Em Linux os containers leem com o próprio uid. Aqui os segredos são descartáveis; em produção, secure-secrets.sh.
  const readable = () => { for (const dir of [work, secrets]) chmodSync(dir, 0o755); for (const name of readdirSync(secrets)) chmodSync(path.join(secrets, name), 0o444); };
  readable();
  ca = readFileSync(path.join(secrets, "db_ca_cert"));
  check("gerar segredos de novo é recusado", (await run("bash", ["infra/production/scripts/init-secrets.sh", secretsDir])).code === 1);
  photo = await createRequire(path.join(root, "server/package.json"))("sharp")({ create: { width: 640, height: 480, channels: 3, background: "#225577" } }).webp().toBuffer();
  await must("docker", compose("config", "--quiet"));

  stage("PostgreSQL, papéis e migrations");
  await must("docker", compose("up", "-d", "--wait", "postgres", "r2"));
  const early = await run("docker", compose("run", "--rm", "-T", "migrations"));
  check("migrations recusadas antes do provisionamento", early.code === 1);
  check("provisionamento dos papéis", (await run("docker", compose("run", "--rm", "-T", "db-provision"))).output.includes("provisionados"));
  check("provisionamento repetido", (await run("docker", compose("run", "--rm", "-T", "db-provision"))).code === 0);
  check("API recusa subir antes das migrations", (await run("docker", compose("run", "--rm", "-T", "api"))).code === 1);
  const status = await must("docker", compose("run", "--rm", "-T", "migrations"));
  const plan = /^Plano: (\S+)/m.exec(status)?.[1];
  check("plano errado recusado", (await run("docker", compose("run", "--rm", "-T", "migrations", "node", "dist/migrate-remote.js", "up", "--plan", "0".repeat(64)))).code === 1);
  const up = await run("docker", compose("run", "--rm", "-T", "migrations", "node", "dist/migrate-remote.js", "up", "--plan", plan));
  check("migrations aplicadas pelo plano conferido", up.code === 0, up.output.slice(-400));
  check("nenhuma pendente", (await must("docker", compose("run", "--rm", "-T", "migrations"))).includes("Pendentes: 0."));
  const settings = await psql("SELECT string_agg(name || '=' || setting, ' ' ORDER BY name) FROM pg_settings WHERE name IN ('data_checksums','password_encryption','ssl','server_version')");
  check(`servidor: ${settings}`, /data_checksums=on password_encryption=scram-sha-256 server_version=17\.\S+.* ssl=on/.test(settings), settings);
  check("senhas guardadas como SCRAM", (await psql("SELECT bool_and(rolpassword LIKE 'SCRAM-SHA-256$%') FROM pg_authid WHERE rolcanlogin AND rolname LIKE 'torres%'", "postgres")) === "t");
  check("nenhum papel da aplicação com privilégio administrativo", (await psql("SELECT count(*) FROM pg_roles WHERE rolname LIKE 'torres%' AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)")) === "0");

  stage("Acesso ao banco pela rede");
  const probe = `
    import fs from "node:fs"; import pg from "pg"; import net from "node:net"; import dns from "node:dns/promises";
    const url = new URL(fs.readFileSync("/run/secrets/migration_database_url", "utf8")); const ca = fs.readFileSync("/run/secrets/db_ca_cert", "utf8");
    const base = { host: url.hostname, port: 5432, database: "torres", user: url.username, password: url.password };
    const attempt = async (config) => { const client = new pg.Client({ ...base, connectionTimeoutMillis: 5000, ...config }); try { await client.connect(); const r = await client.query("SELECT version, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()"); await client.end(); return "conectou " + r.rows[0].version; } catch (error) { return "recusado " + (error.code ?? error.message); } };
    const [ip] = await dns.resolve4(url.hostname);
    const ssl = { ca, rejectUnauthorized: true };
    console.log("RESULTADO " + JSON.stringify({ tls: await attempt({ ssl }), semTls: await attempt({ ssl: false }), semCa: await attempt({ ssl: { rejectUnauthorized: true } }), nomeErrado: await attempt({ ssl: { ...ssl, servername: "outro.torres.internal" }, host: ip }), superusuario: await attempt({ ssl, user: "postgres" }), senhaErrada: await attempt({ ssl, password: "x".repeat(40) }), outroBanco: await attempt({ ssl, database: "postgres" }),
      saida: await new Promise((resolve) => { const s = net.connect({ host: "1.1.1.1", port: 443, timeout: 3000 }, () => { s.destroy(); resolve("saiu"); }); s.on("error", () => resolve("sem saída")); s.on("timeout", () => { s.destroy(); resolve("sem saída"); }); }) }));`;
  const probed = await run("docker", compose("run", "--rm", "-T", "migrations", "node", "--input-type=module", "-e", probe));
  const access = JSON.parse(/RESULTADO (.*)/.exec(probed.output)?.[1] ?? "{}");
  check(`TLS com certificado conferido (${access.tls})`, /^conectou TLSv1\.[23]$/.test(access.tls ?? ""), probed.output.slice(-500));
  for (const [key, name] of [["semTls", "sem TLS"], ["semCa", "sem a CA"], ["nomeErrado", "nome diferente do certificado"], ["superusuario", "superusuário pela rede"], ["senhaErrada", "senha errada"], ["outroBanco", "outro banco"]]) {
    check(`recusado: ${name} (${access[key]})`, /^recusado/.test(access[key] ?? ""), access[key]);
  }
  check("rede do banco sem saída para a internet", access.saida === "sem saída", access.saida);

  stage("Stack no ar");
  await must("docker", compose("up", "-d", "--wait", "--wait-timeout", "120", "api", "proxy"));
  await apiReady();
  const published = (await must("docker", ["ps", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Label \"com.docker.compose.service\"}} {{.Ports}}"])).trim().split("\n").filter((line) => line.includes("->"));
  check("só o proxy publica portas", published.length === 1 && published[0].startsWith("proxy "), published.join(" | "));
  for (const service of ["api", "postgres", "proxy"]) {
    const facts = await inspect(service, "{{.Config.User}} ro={{.HostConfig.ReadonlyRootfs}} drop={{.HostConfig.CapDrop}} add={{.HostConfig.CapAdd}} {{.HostConfig.SecurityOpt}} priv={{.HostConfig.Privileged}} mem={{.HostConfig.Memory}} pids={{.HostConfig.PidsLimit}}");
    check(`${service}: sem root, somente leitura, sem capabilities, com limites`, /^(?!0|root)\d+:\d+ ro=true drop=\[ALL\] add=\[\] \[no-new-privileges:true\] priv=false mem=[1-9]\d* pids=[1-9]/.test(facts), facts);
  }
  const secretsOf = async (service) => (await must("docker", ["exec", container(service), "ls", "/run/secrets"])).trim().split(/\s+/).sort().join(",");
  check("API sem credencial de migrations ou manutenção", !/migration|maintenance|cleanup|server_key/.test(await secretsOf("api")));
  check("PostgreSQL só com o próprio certificado", (await secretsOf("postgres")) === "db_server_cert,db_server_key");
  check("proxy só com o próprio certificado", (await secretsOf("proxy")) === "proxy_tls_cert,proxy_tls_key");

  stage("Proxy e frontend");
  const redirect = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: HTTP_PORT, path: "/login?x=1", headers: { host: HOST } }, (response) => { response.resume(); resolve(`${response.statusCode} ${response.headers.location}`); }).on("error", reject));
  check("HTTP redireciona para HTTPS", redirect === `308 https://${HOST}/login?x=1`, redirect);
  const home = await anonymous.get("/");
  const html = home.raw.toString("utf8");
  check("index.html sem cache, com CSP sem Supabase", home.status === 200 && /max-age=0/.test(home.headers["cache-control"]) && /default-src 'self'/.test(home.headers["content-security-policy"]) && !/supabase/i.test(home.headers["content-security-policy"]));
  check("cabeçalhos de segurança", home.headers["x-content-type-options"] === "nosniff" && home.headers["x-frame-options"] === "DENY" && /max-age=63072000/.test(home.headers["strict-transport-security"]) && !home.headers.server && !home.headers.via, JSON.stringify(home.headers));
  for (const route of ["/login", "/primeiro-acesso", "/vistorias/qualquer/laudo"]) check(`rota direta ${route}`, (await anonymous.get(route)).raw.equals(home.raw));
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)[1];
  const asset = await anonymous.get(script, { headers: { "accept-encoding": "gzip" } });
  check("asset com hash: imutável e comprimido", asset.status === 200 && /immutable/.test(asset.headers["cache-control"]) && asset.headers["content-encoding"] === "gzip", JSON.stringify(asset.headers));
  const missing = await anonymous.get("/assets/nao-existe-12345678.js");
  check("asset inexistente: 404 sem cache longo", missing.status === 404 && !/immutable/.test(missing.headers["cache-control"] ?? ""), `${missing.status} ${missing.headers["cache-control"]}`);
  const worker = await anonymous.get("/sw.js");
  check("service worker: sem cache", worker.status === 200 && /javascript/.test(worker.headers["content-type"]) && /max-age=0/.test(worker.headers["cache-control"]));
  check("manifest do PWA", (await anonymous.get("/manifest.webmanifest")).status === 200);
  const health = await anonymous.get("/healthz");
  check("saúde pública sem detalhes", health.status === 200 && health.raw.toString() === "ok", health.raw.toString());
  for (const route of ["/health", "/health/ready", "/docs"]) check(`${route} não é público`, (await anonymous.get(route)).status === 404);
  const unknown = await anonymous.get("/api/v1/nao-existe");
  check("/api inexistente: erro da API, nunca o aplicativo", unknown.status === 404 && unknown.json?.error?.code === "ROUTE_NOT_FOUND", unknown.raw.toString().slice(0, 200));
  const huge = await anonymous.post(`${V1}/auth/login`, Buffer.alloc(5 * 1024 * 1024, 32)).catch((error) => ({ status: error.code }));
  check("corpo acima do limite recusado", huge.status === 413 || huge.status === "ECONNRESET" || huge.status === "EPIPE", String(huge.status));

  stage("IP de origem");
  const remaining = async (headers) => Number((await anonymous.get(`${V1}/session`, { headers })).headers["x-ratelimit-remaining"]);
  const before = await remaining({});
  const spoofed = [];
  for (const ip of ["203.0.113.7", "198.51.100.9"]) spoofed.push(await remaining({ "x-forwarded-for": ip, "x-real-ip": ip, forwarded: `for=${ip}`, "cf-connecting-ip": ip }));
  check("X-Forwarded-For falso não troca a contagem de quem chama", spoofed[0] === before - 1 && spoofed[1] === before - 2, `${before} → ${spoofed}`);
  const direct = await run("docker", compose("run", "--rm", "-T", "migrations", "node", "-e", `(async () => { const left = []; for (const ip of ["203.0.113.7", "198.51.100.9", "192.0.2.1"]) left.push(Number((await fetch("http://api:3333${V1}/session", { headers: { "x-forwarded-for": ip } })).headers.get("x-ratelimit-remaining"))); console.log("LEFT " + left); })()`));
  const left = (/LEFT (.*)/.exec(direct.output)?.[1] ?? "").split(",").map(Number);
  check("chamada direta, fora do proxy, não escolhe o próprio IP", left.length === 3 && left[1] === left[0] - 1 && left[2] === left[0] - 2, direct.output.slice(-300));

  stage("Primeiro administrador, primeiro acesso e MFA");
  const hidden = (person) => [[/Senha de quem autoriza \(oculta\): $/, () => people.platform.password], [/Senha da conta \(oculta\): $/, person.password], [/Confirme a senha: $/, person.password]];
  const created = await admin(`create-platform-admin --email ${people.platform.email}`, hidden(people.platform));
  check("primeiro administrador criado", created.code === 0, created.output.slice(-400));
  const issuedPlatform = await admin(`issue-mfa-bootstrap --email ${people.platform.email}`, []);
  const platformCode = bootstrapCodeOf(issuedPlatform.output.replaceAll("\r", ""));
  check("autorização do primeiro acesso emitida", issuedPlatform.code === 0 && Boolean(platformCode), issuedPlatform.output.replace(/[A-Za-z0-9_-]{40,}/g, "<oculto>").slice(-400));
  check("MFA do administrador cadastrado", (await firstAccess(people.platform, platformCode)).json?.recoveryCodes?.length > 0);
  const tenant = await admin(`create-tenant --name "Empresa de Homologacao" --status active --admin-email ${people.owner.email}`, hidden(people.owner));
  check("empresa e responsável criados", tenant.code === 0, tenant.output.slice(-400));
  const issuerCode = await people.platform.totp.code();
  const issuedOwner = await admin(`issue-mfa-bootstrap --email ${people.owner.email} --issued-by ${people.platform.email}`, [...hidden(people.owner), [/autenticador de quem autoriza \(oculto\): $/, issuerCode]]);
  const ownerCode = bootstrapCodeOf(issuedOwner.output.replaceAll("\r", ""));
  check("autorização emitida por administrador com MFA", issuedOwner.code === 0 && Boolean(ownerCode), issuedOwner.output.replace(/[A-Za-z0-9_-]{40,}/g, "<oculto>").slice(-400));
  check("senhas nunca aparecem no terminal", ![created, tenant, issuedOwner].some(({ output }) => Object.values(people).some((person) => output.includes(person.password))));
  if (flags.has("--browser")) await browserFirstAccess(ownerCode);
  else check("MFA do responsável cadastrado", (await firstAccess(people.owner, ownerCode)).json?.recoveryCodes?.length > 0);
  check("código de autorização usado é recusado", (await new Client().post(`${V1}/auth/mfa/bootstrap`, { ...people.owner, totp: undefined, bootstrapCode: ownerCode })).status === 401);

  const { client, first, second } = await login(people.owner);
  check("login exige o segundo fator", first.json.mfaRequired === true);
  const cookie = (second.headers["set-cookie"] ?? []).find((line) => line.startsWith("__Host-"));
  check("cookie de sessão protegido", /; ?Secure/i.test(cookie ?? "") && /HttpOnly/i.test(cookie) && /SameSite=/i.test(cookie), (cookie ?? "").replace(/=[^;]*/, "=<oculto>"));
  check("escrita sem Origin recusada", (await client.request("POST", `${V1}/inspections`, { body: {}, headers: { origin: "https://outro.exemplo.test" } })).status === 403);

  stage("Vistoria, checklist, fotos e laudo");
  const type = await client.post(`${V1}/inspection-types`, { name: "Vistoria Cautelar", price: "350.00" });
  const one = await draft(client, type.json.id ?? type.json.inspectionType?.id, "HML1A23");
  const issued = await complete(client, one);
  check("laudo emitido", issued.status === 200, issued.raw.toString().slice(0, 300));
  const pdf = await client.get(`${one.base}/laudo/content`);
  check("PDF baixado íntegro", pdf.status === 200 && pdf.raw.subarray(0, 5).toString() === "%PDF-" && createHash("sha256").update(pdf.raw).digest("hex") === issued.json.laudo.sha256);
  check("emissão repetida recusada", (await complete(client, one)).status === 409);
  const photoContent = await client.get(`${one.base}/photos/${one.photoId}/content`);
  check("foto baixada", photoContent.status === 200 && photoContent.headers["content-type"] === "image/webp", `${photoContent.status} ${one.photoId}`);
  const report = await client.get(`${one.base}/report`);
  check("relatório em PDF", report.status === 200 && report.raw.subarray(0, 5).toString() === "%PDF-", String(report.status));
  const publicCheck = await anonymous.get(`${V1}/public/laudos/${issued.json.laudo.verificationCode}`);
  check("validação pública do laudo", publicCheck.json?.valid === true && publicCheck.json.integrity === "OK", publicCheck.raw.toString());

  if (flags.has("--browser")) await browserJourney(one);

  stage("Interrupções durante a emissão");
  const next = (plate) => draft(client, type.json.id ?? type.json.inspectionType?.id, plate);
  const [killed, stopped, outage, lostClient] = [await next("HML2A23"), await next("HML3A23"), await next("HML4A23"), await next("HML5A23")];

  await r2("hold=laudos");
  let pending = complete(client, killed).catch((error) => ({ status: error.code ?? "queda" }));
  await until("PDF gravado", async () => (await r2()).waiting === 1);
  await must("docker", ["kill", container("api")]);
  const cut = await pending;
  check("processo morto entre o arquivo e a confirmação: nunca responde sucesso", cut.status !== 200, String(cut.status));
  await r2("hold=none");
  await must("docker", ["start", container("api")]);
  await apiReady();
  check("vistoria continua rascunho, sem laudo, com o PDF preservado", (await statusOf(killed)) === "DRAFT" && (await laudosOf(killed)) === 0 && (await pdfsOf(killed)).length === 1);
  check("emissão registrada como pendente", (await emissionsOf(killed)) === "pending");
  check("sessão sobrevive ao reinício da API", (await client.get(`${V1}/session`)).json.authenticated === true);
  check("nova tentativa emite um só laudo", (await complete(client, killed)).status === 200 && (await laudosOf(killed)) === 1);

  await r2("hold=laudos");
  pending = complete(client, stopped).catch((error) => ({ status: error.code ?? "queda" }));
  await until("PDF gravado", async () => (await r2()).waiting === 1);
  const stopping = must("docker", compose("stop", "api"));
  await sleep(3_000);
  await r2("hold=none");
  const drained = await pending;
  await stopping;
  check("parada normal espera a emissão em andamento", drained.status === 200, String(drained.status));
  check("API encerrou com código 0", (await inspect("api", "{{.State.ExitCode}}")) === "0");
  await must("docker", compose("start", "api"));
  await apiReady();

  const startedAt = await inspect("api", "{{.State.StartedAt}}");
  await r2("hold=laudos");
  pending = complete(client, outage).catch((error) => ({ status: error.code ?? "queda" }));
  await until("PDF gravado", async () => (await r2()).waiting === 1);
  await must("docker", ["kill", container("postgres")]);
  await r2("hold=none");
  const during = await pending;
  check("banco derrubado durante a emissão: erro, sem afirmar sucesso", [500, 503].includes(during.status), `${during.status} ${during.json?.error?.code}`);
  const sick = await anonymous.get("/healthz");
  check("saúde pública acusa o banco fora, sem detalhes", sick.status === 503 && sick.raw.toString() === "unavailable", `${sick.status} ${sick.raw}`);
  check("frontend continua no ar sem o banco", (await anonymous.get("/login")).status === 200);
  await must("docker", ["start", container("postgres")]);
  await apiReady();
  check("API reconecta sozinha, sem reiniciar o processo", (await inspect("api", "{{.State.StartedAt}}")) === startedAt);
  // O banco não pôde confirmar que não há laudo: o PDF não é removido, e a conciliação apura.
  check("nenhum laudo pela metade; sem confirmação do banco, o PDF é preservado", (await laudosOf(outage)) === 0 && (await statusOf(outage)) === "DRAFT" && (await pdfsOf(outage)).length === 1 && (await emissionsOf(outage)) === "pending");
  check("emissão refeita depois da queda", (await complete(client, outage)).status === 200);

  await r2("hold=laudos");
  let socket;
  pending = complete(client, lostClient, { onRequest: (request) => { socket = request; } }).catch(() => ({ status: "queda" }));
  await until("PDF gravado", async () => (await r2()).waiting === 1);
  socket.destroy();
  await r2("hold=none");
  await pending;
  await until("laudo confirmado", async () => (await laudosOf(lostClient)) === 1);
  check("resposta perdida pelo cliente: laudo confirmado, e repetir não duplica", (await complete(client, lostClient)).status === 409 && (await laudosOf(lostClient)) === 1 && (await pdfsOf(lostClient)).length === 1);

  stage("Processos periódicos e conciliação");
  const [photos, cleanup] = await Promise.all([job("photo-maintenance"), job("auth-cleanup")]);
  check("os dois ao mesmo tempo, com sucesso", photos.code === 0 && cleanup.code === 0, `${photos.code}/${cleanup.code} ${photos.output.slice(-400)}`);
  check("pendência recente não é decidida", (await emissionsOf(killed)) === "pending,confirmed");
  await age();
  const settled = await job("photo-maintenance");
  check("PDF sem laudo vira órfão e continua guardado", settled.code === 0 && settled.event("LAUDO_RECONCILIATION_FINISHED")?.orphaned === 2 && settled.event("LAUDO_RECONCILIATION_FINISHED").discarded === 0 && (await pdfsOf(killed)).length === 2 && (await pdfsOf(outage)).length === 2 && (await emissionsOf(killed)) === "orphaned,confirmed", settled.output.slice(-600));
  const again = await job("photo-maintenance");
  check("repetir não muda nada", again.code === 0 && again.event("LAUDO_RECONCILIATION_FINISHED")?.orphaned === 0);
  const twins = await Promise.all([job("photo-maintenance"), job("photo-maintenance"), job("auth-cleanup"), job("auth-cleanup")]);
  check("execuções simultâneas do mesmo processo não se atrapalham", twins.every(({ code }) => code === 0), twins.map(({ code }) => code).join());
  await r2("status=503");
  await age();
  await psql("BEGIN; SET LOCAL session_replication_role = replica; UPDATE vistoria.inspection_laudo_emissions SET file_checked_at = NULL, file_status = NULL; COMMIT;");
  const offline = await job("photo-maintenance");
  await r2("status=none");
  check("armazenamento fora: código 2, nada decidido", offline.code === 2 && (await psql("SELECT count(*) FROM vistoria.inspection_laudo_emissions WHERE file_status IN ('missing','corrupt')")) === "0", `${offline.code} ${offline.output.slice(-400)}`);
  for (const [code, reason] of [["NoSuchBucket", "storage_rejected"], ["NoSuchKey", "storage_unverified"]]) {
    await age();
    await r2(`missing=${code}`);
    const wrong = await job("photo-maintenance");
    await r2("missing=none");
    check(`bucket errado (${code}): código 2, nenhum laudo dado como sem arquivo`, wrong.code === 2 && wrong.event("LAUDO_RECONCILIATION_FINISHED")?.abortReason === reason && (await psql("SELECT count(*) FROM vistoria.inspection_laudo_emissions WHERE file_status IN ('missing','corrupt') OR state = 'discarded'")) === "0", `${wrong.code} ${wrong.output.slice(-400)}`);
  }
  const [lostPdf] = await pdfsOf(one);
  await r2(`remove=${encodeURIComponent(lostPdf.key)}`);
  await psql("BEGIN; SET LOCAL session_replication_role = replica; UPDATE vistoria.inspection_laudo_emissions SET next_check_at = NULL; COMMIT;");
  const alarm = await job("photo-maintenance");
  check("laudo sem arquivo: código 2, laudo intacto", alarm.code === 2 && alarm.event("LAUDO_RECONCILIATION_FINISHED") && (await laudosOf(one)) === 1 && (await psql(`SELECT file_status FROM vistoria.inspection_laudo_emissions WHERE inspection_id = '${one.id}'`)) === "missing", `${alarm.code} ${alarm.output.slice(-600)}`);
  await must("docker", ["stop", container("postgres")]);
  const [noDbPhotos, noDbCleanup] = await Promise.all([job("photo-maintenance"), job("auth-cleanup")]);
  check("banco fora: os dois saem com código 1", noDbPhotos.code === 1 && noDbCleanup.code === 1, `${noDbPhotos.code}/${noDbCleanup.code}`);
  await must("docker", ["start", container("postgres")]);
  await apiReady();

  stage("Privilégios mínimos");
  const denied = async (role, sql) => (await run("docker", ["exec", "-i", container("postgres"), "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "torres"], { input: `SET ROLE ${role}; ${sql};` })).output.includes("permission denied");
  for (const [role, sql] of [
    ["torres_runtime", "DELETE FROM vistoria.inspection_laudos"], ["torres_runtime", "DELETE FROM vistoria.inspection_laudo_emissions"], ["torres_runtime", "CREATE TABLE public.x (a int)"],
    ["torres_maintenance", "SELECT * FROM iam.accounts"], ["torres_maintenance", "DELETE FROM vistoria.inspection_laudos"], ["torres_maintenance", "SELECT verification_code FROM vistoria.inspection_laudos"],
    ["torres_auth_maintenance", "SELECT email FROM iam.accounts"], ["torres_auth_maintenance", "SELECT * FROM vistoria.inspections"],
  ]) check(`${role} não pode: ${sql}`, await denied(role, sql));

  stage("Migration obrigatória");
  await psql("ALTER TABLE vistoria.inspection_laudos DISABLE TRIGGER inspection_laudos_require_emission;");
  const outdated = await run("docker", compose("run", "--rm", "-T", "api"));
  await psql("ALTER TABLE vistoria.inspection_laudos ENABLE TRIGGER inspection_laudos_require_emission;");
  check("API recusa subir sem a proteção das emissões", outdated.code === 1 && outdated.output.includes("DATABASE_SCHEMA_REJECTED"), outdated.output.slice(-400));

  stage("Reinício completo e segredos nos logs");
  const fingerprint = () => must("docker", ["exec", container("postgres"), "openssl", "x509", "-in", "/run/torres-tls/server.crt", "-noout", "-fingerprint"]);
  const oldCertificate = await fingerprint();
  for (const name of ["db_ca_cert", "db_server_cert", "db_server_key"]) chmodSync(path.join(secrets, name), 0o644);
  await must("bash", [certs, caDir, secretsDir]);
  readable();
  await must("docker", compose("restart", "postgres", "api", "proxy"));
  await apiReady();
  check("certificado do banco renovado com a mesma CA", (await fingerprint()) !== oldCertificate);
  check("proxy volta com o mesmo endereço interno", (await inspect("proxy", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}")).split(" ").includes("172.30.60.2"));
  check("dados e sessão depois de reiniciar tudo", (await client.get(`${killed.base}/laudo/content`)).status === 200);
  check("sair encerra a sessão", (await client.post(`${V1}/auth/logout`, {})).status === 204 && (await client.get(`${V1}/session`)).json.authenticated === false);
  const logs = await must("docker", compose("logs", "--no-color", "api", "proxy", "postgres"));
  const values = ["migration_database_url", "database_url", "maintenance_database_url", "auth_cleanup_database_url"].map((name) => /:([^:@]+)@/.exec(readFileSync(path.join(secrets, name), "utf8"))[1]);
  for (const name of ["auth_rate_limit_hmac_key", "r2_api_access_key_id", "r2_api_secret_access_key", "r2_maintenance_secret_access_key"]) values.push(readFileSync(path.join(secrets, name), "utf8").trim());
  for (const name of ["mfa_encryption_keys", "mfa_recovery_hmac_keys"]) values.push(readFileSync(path.join(secrets, name), "utf8").trim().slice(2));
  values.push(...Object.values(people).flatMap((person) => [person.email, person.password]), platformCode, ownerCode, issued.json.laudo.verificationCode, ...client.cookies.values());
  const leaked = values.filter((value) => value && logs.includes(value)).length;
  check(`logs (${Math.round(logs.length / 1024)} KiB) sem senha, chave, e-mail, código ou cookie`, leaked === 0, `${leaked} valor(es)`);
  check("R2 simulado recusou zero assinaturas da aplicação", (await r2()).refused === 0);
}

// --- Navegador (Chrome instalado, via Playwright do projeto) ---
let browserContext;
async function openPage() {
  const { chromium } = createRequire(path.join(root, "package.json"))("playwright");
  const spki = (await must("bash", ["-c", `openssl x509 -in "${environment.TORRES_SECRETS_DIR}/proxy_tls_cert" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64`])).trim();
  const browser = await chromium.launch({ channel: "chrome", args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1, MAP * ~NOTFOUND`, `--ignore-certificate-errors-spki-list=${spki}`] });
  browserContext = { browser, context: await browser.newContext(), problems: [] };
  browserContext.context.setDefaultTimeout(20_000);
}
function watch(page) {
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text()) && !/fonts\.g/.test(message.text())) browserContext.problems.push(message.text().slice(0, 200)); });
  page.on("pageerror", (error) => browserContext.problems.push(`erro: ${error.message.slice(0, 200)}`));
  page.on("request", (request) => { if (/supabase/i.test(request.url())) browserContext.problems.push(`pedido ao Supabase: ${request.url()}`); });
}
async function browserFirstAccess(code) {
  stage("Navegador: primeiro acesso");
  await openPage();
  const page = await browserContext.context.newPage();
  watch(page);
  await page.goto(`${ORIGIN}/primeiro-acesso`);
  await page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first().click({ timeout: 3_000 }).catch(() => undefined);
  await page.getByLabel(/^E-mail/).filter({ visible: true }).fill(people.owner.email);
  await page.getByLabel(/^Senha/).filter({ visible: true }).first().fill(people.owner.password);
  await page.getByLabel(/^Código de autorização/).filter({ visible: true }).fill(code);
  await page.locator("form button[type=submit]").filter({ visible: true }).click();
  const key = await page.getByText(/^[A-Z2-7 ]{32,}$/).filter({ visible: true }).first().textContent({ timeout: 15_000 });
  people.owner.totp = new Authenticator(key.replaceAll(" ", ""));
  await page.getByLabel(/Código/).filter({ visible: true }).first().fill(await people.owner.totp.code());
  await page.locator("form button[type=submit]").filter({ visible: true }).click();
  await page.getByText(/códigos de recuperação/i).filter({ visible: true }).first().waitFor({ timeout: 15_000 });
  check("MFA do responsável cadastrado pela tela /primeiro-acesso", (await psql("SELECT count(*) FROM iam.mfa_totp_factors WHERE status = 'active'")) === "2");
  await page.close();
}
async function browserJourney(inspection) {
  stage("Navegador: entrar, navegar e PWA");
  const page = await browserContext.context.newPage();
  watch(page);
  await page.goto(`${ORIGIN}/login`);
  await page.getByLabel(/^E-mail/).filter({ visible: true }).fill(people.owner.email);
  await page.getByLabel(/^Senha/).filter({ visible: true }).first().fill(people.owner.password);
  for (const terms of await page.locator("form input[type=checkbox]").filter({ visible: true }).all()) await terms.check();
  check("sem marca de desenvolvimento na tela", (await page.getByText(/desenvolvimento\)/).count()) === 0);
  await page.getByRole("button", { name: /Entrar no painel/ }).filter({ visible: true }).click();
  await page.getByLabel(/^Código do autenticador$/).filter({ visible: true }).fill(await people.owner.totp.code());
  await page.getByRole("button", { name: "Confirmar código" }).filter({ visible: true }).click();
  await page.getByRole("button", { name: /Abrir menu da conta/ }).filter({ visible: true }).first().waitFor({ timeout: 20_000 });
  check("login com MFA pela tela", true);
  const detail = `/vistorias/${inspection.id}`;
  await page.goto(`${ORIGIN}${detail}`);
  await page.getByText("HML1A23").filter({ visible: true }).first().waitFor({ timeout: 20_000 });
  await page.reload();
  await page.getByText("HML1A23").filter({ visible: true }).first().waitFor({ timeout: 20_000 });
  check("rota direta e atualização da página com a sessão", true);
  const worker = await page.evaluate(async () => { const registration = await navigator.serviceWorker.ready; return registration.active?.scriptURL ?? ""; });
  check("service worker ativo", worker.endsWith("/sw.js"), worker);
  const cached = await page.evaluate(async () => { const urls = []; for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) urls.push(request.url); return urls.filter((url) => new URL(url).pathname.startsWith("/api/")).length; });
  check("nenhuma resposta da API no cache do navegador", cached === 0, String(cached));
  check("sem violação da CSP, erro de script ou pedido ao Supabase", browserContext.problems.length === 0, browserContext.problems.slice(0, 4).join(" | "));
}

const started = Date.now();
try {
  await main();
} catch (error) {
  failed += 1;
  console.error(`\nINTERROMPIDA: ${error.stack}`);
  for (const page of browserContext?.context.pages() ?? []) console.error(`Tela em ${new URL(page.url()).pathname}: ${(await page.locator("body").innerText().catch(() => "")).replaceAll(/\s+/g, " ").slice(0, 900)}\nProblemas: ${browserContext.problems.join(" | ")}`);
  console.error((await run("docker", compose("logs", "--no-color", "--tail", "15", "api", "proxy", "postgres"))).output.slice(-5_000));
} finally {
  await browserContext?.browser.close();
  if (flags.has("--keep")) console.log(`\nMantido: projeto ${project}, pasta ${work}`);
  else {
    const down = await run("docker", compose("--profile", "ops", "--profile", "jobs", "down", "--volumes", "--timeout", "5"));
    rmSync(work, { recursive: true, force: true });
    console.log(`\nRemoção do projeto ${project}: ${down.code === 0 ? "concluída" : down.output}`);
  }
  console.log(`${passed} verificações aprovadas, ${failed} falhas, ${Math.round((Date.now() - started) / 1000)} s.`);
  process.exitCode = failed === 0 ? 0 : 1;
}
