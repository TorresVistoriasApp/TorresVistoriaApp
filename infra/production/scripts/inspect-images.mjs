#!/usr/bin/env node
/**
 * Confere as imagens de produção: usuário sem root, nenhum segredo em variável, histórico ou arquivo, sem npm, sem código
 * de testes e sem mapas de código. Não executa nada da aplicação e não imprime trechos encontrados.
 *
 *   node infra/production/scripts/inspect-images.mjs <versão>
 */
import { spawnSync } from "node:child_process";

const release = process.argv[2];
if (!release) throw new Error("Informe a versão.");
const docker = (...args) => {
  const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`docker ${args[0]} falhou: ${result.stderr.slice(0, 300)}`);
  return result.stdout;
};
/** Um arquivo desses, em qualquer imagem, é erro. Certificados públicos do sistema ficam em /etc/ssl e /usr. */
const FORBIDDEN_FILE = /(^|\/)(\.env(\..*)?|\.git|\.npmrc|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519)|.*\.(test|spec)\.[jt]sx?|vitest.*)$/;
const SECRET = String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----|postgres(ql)?://[^ ]+:[^ @]{12,}@[a-z0-9.-]+|eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}|sb_secret_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16}`;
const EXPECT = {
  api: { user: "10001:10001", own: "/app/server /app/healthcheck.mjs", present: ["/app/server/dist/main.js", "/app/server/dist/auth-cleanup.js", "/app/server/dist/photo-maintenance.js", "/app/server/dist/file-backup.js"], absent: ["/app/server/migrations", "/app/server/dist/recovery.js", "/app/server/dist/admin-remote.js", "/app/server/dist/migrate-remote.js", "/app/server/src"] },
  operations: { user: "10001:10001", own: "/app/server", present: ["/app/server/dist/migrate-remote.js", "/app/server/dist/admin-remote.js", "/app/server/dist/recovery.js", "/app/server/migrations.manifest.json"], absent: ["/app/server/dist/main.js", "/app/server/dist/file-backup.js", "/app/server/src"] },
  proxy: { user: "10002:10002", own: "/srv/app /etc/caddy", present: ["/srv/app/index.html", "/srv/app/sw.js", "/etc/caddy/Caddyfile"], absent: ["/srv/app/server", "/srv/app/migrations"] },
  postgres: { user: "999:999", own: "/etc/torres", present: ["/etc/torres/pg_hba.conf", "/usr/local/bin/provision-roles.sh", "/usr/local/bin/db-backup.sh", "/usr/bin/pgbackrest"], absent: [] },
};

let failures = 0;
const fail = (image, reason) => { failures += 1; console.error(`FALHA ${image}: ${reason}`); };
for (const [name, expected] of Object.entries(EXPECT)) {
  const image = `torres/${name}:${release}`;
  const before = failures;
  const [info] = JSON.parse(docker("image", "inspect", image));
  if (info.Config.User !== expected.user) fail(image, `usuário ${info.Config.User || "root"}`);
  if (info.Config.Labels?.["org.opencontainers.image.version"] !== release) fail(image, "versão ausente no rótulo");
  const text = `${info.Config.Env.join("\n")}\n${docker("history", "--no-trunc", "--format", "{{.CreatedBy}}", image)}`;
  if (new RegExp(SECRET).test(text)) fail(image, "segredo em variável ou histórico");
  if (info.Config.Env.some((entry) => /(PASSWORD|SECRET|_KEY|_KEYS|DATABASE_URL)(_FILE)?=/.test(entry))) fail(image, "variável de segredo definida");
  const shell = (script) => docker("run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--entrypoint", "sh", image, "-c", script);
  const files = shell("find / -xdev \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o \\( -type f -o -type l \\) -print 2>/dev/null || true").split("\n").filter(Boolean);
  const known = new Set(files);
  for (const file of files) {
    if (FORBIDDEN_FILE.test(file) && !/^\/(etc\/ssl[0-9.]*|usr\/(share|lib))\//.test(file)) fail(image, `arquivo proibido: ${file}`);
  }
  if (files.some((file) => /^\/(app\/server\/dist|srv\/app)\/.*\.map$/.test(file))) fail(image, "mapa de código-fonte");
  if (files.some((file) => /\/bin\/(npm|npx|yarn|corepack|tsc)$/.test(file))) fail(image, "ferramenta de desenvolvimento");
  for (const file of expected.present) if (!known.has(file)) fail(image, `falta ${file}`);
  for (const file of expected.absent) if (files.some((entry) => entry === file || entry.startsWith(`${file}/`))) fail(image, `não deveria ter ${file}`);
  if (shell(`grep -rlE -e '${SECRET}' ${expected.own} 2>/dev/null || true`).trim() !== "") fail(image, "conteúdo com formato de segredo");
  if (failures === before) console.log(`ok ${image}: ${files.length} arquivos, ${Math.round(info.Size / 1e6)} MB, usuário ${expected.user}`);
}
process.exit(failures === 0 ? 0 : 1);
