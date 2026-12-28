import fs from "node:fs";
import path from "node:path";

/**
 * Regras do build de produção do modo Torres (Bloco 4A). Usadas por vite.config.ts e scripts/build-torres.mjs.
 *
 * O build só existe com as DUAS condições: `TORRES_PRODUCTION_BUILD=1` e `VITE_AUTH_PROVIDER=torres`. Uma sem a outra
 * é recusada. O `envDir` é um diretório vazio: nenhum `.env` do repositório é lido. Só as variáveis públicas abaixo
 * podem existir; qualquer outra `VITE_*` (ex.: as do Supabase) é recusada, sem imprimir o valor.
 */
export const TORRES_PRODUCTION_BUILD_ENV = "TORRES_PRODUCTION_BUILD";
export const TORRES_BUILD_ALLOWED_ENV = Object.freeze(["VITE_AUTH_PROVIDER", "VITE_APP_NAME", "VITE_APP_URL"]);

/** `true` = build Torres pedido. Valor diferente de `1` é erro, nunca "desligado" em silêncio. */
export function torresProductionBuildRequested(env = process.env) {
  const value = env[TORRES_PRODUCTION_BUILD_ENV];
  if (value === undefined || value === "") return false;
  if (value !== "1") throw new Error(`${TORRES_PRODUCTION_BUILD_ENV} só aceita o valor 1.`);
  return true;
}

/** Confere o pedido inteiro. `viteEnv`: as `VITE_*` que chegariam ao bundle. */
export function assertTorresProductionBuild({ mode, viteEnv }) {
  if (mode !== "production") throw new Error(`${TORRES_PRODUCTION_BUILD_ENV}=1 só vale para --mode production.`);
  if (viteEnv.VITE_AUTH_PROVIDER !== "torres") throw new Error(`${TORRES_PRODUCTION_BUILD_ENV}=1 exige VITE_AUTH_PROVIDER=torres.`);
  const refused = Object.keys(viteEnv).filter((name) => name.startsWith("VITE_") && !TORRES_BUILD_ALLOWED_ENV.includes(name));
  if (refused.length > 0) throw new Error(`Variáveis não permitidas no build Torres: ${refused.sort().join(", ")}.`);
}

/** O que nunca pode aparecer nos arquivos publicados. `label` é o que a mensagem mostra (nunca o trecho). */
const FORBIDDEN = [
  ["endereço do Supabase", /supabase\.(co|in|net)\b/i],
  ["SDK do Supabase", /@supabase\/|\bGoTrueClient\b|\bPostgrestClient\b|\bSupabaseClient\b|x-supabase-|\/auth\/v1\b|\/rest\/v1\b|\/storage\/v1\/object\/(?!sign\/|public\/)/],
  ["chave do Supabase", /\bsb_(publishable|secret)_[A-Za-z0-9]{8,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/],
  ["variável do Supabase", /VITE_(SUPABASE|API)_(URL|ANON_KEY)/],
  ["segredo do servidor", /\b(DATABASE_URL|R2_SECRET_ACCESS_KEY|R2_ACCESS_KEY_ID|MFA_ENCRYPTION_KEYS|MFA_RECOVERY_HMAC_KEYS|AUTH_RATE_LIMIT_HMAC_KEY)\b/],
  ["armazenamento R2", /r2\.cloudflarestorage\.com|X-Amz-Signature/i],
  ["chave privada", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["URL de banco", /postgres(ql)?:\/\/[^\s"'`]+@/],
];

/** Varre os arquivos de texto do build. Devolve os problemas (arquivo e motivo). */
export function scanTorresBundle(distDir) {
  const problems = [];
  const files = fs.existsSync(distDir) ? fs.readdirSync(distDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()) : [];
  for (const entry of files) {
    if (!/\.(js|css|html|json|webmanifest|map|txt)$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const text = fs.readFileSync(file, "utf8");
    for (const [label, pattern] of FORBIDDEN) if (pattern.test(text)) problems.push(`${path.relative(distDir, file).replaceAll("\\", "/")}: ${label}`);
    if (entry.name.endsWith(".map")) problems.push(`${entry.name}: mapa de código-fonte`);
  }
  const index = path.join(distDir, "index.html");
  if (!fs.existsSync(index)) problems.push("index.html ausente");
  return problems;
}
