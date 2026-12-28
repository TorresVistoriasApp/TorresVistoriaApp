import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { ARGON2ID_DEFAULT_PARAMS, ARGON2ID_LIMITS } from "../modules/auth/password/argon2id.ts";
import { AUTH_PRODUCTS, type AuthProduct } from "../modules/auth/products.ts";
import { Secret } from "./secret.ts";
import { resolveSecrets, type SecretIsolation, type SecretProcess } from "./secrets.ts";

/**
 * Configuração central da API.
 *
 * Único ponto do backend (com secrets.ts, que resolve os segredos e as variáveis
 * `_FILE`) que conhece nomes de variáveis de ambiente. O restante do código recebe um `ApiConfig` já validado. Mensagens de erro
 * nunca repetem o valor recebido, para não vazar segredos em logs.
 */

export const SERVICE_NAME = "torres-api";

export type RuntimeEnv = "development" | "test" | "production";
export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

/**
 * Proxies confiáveis (repassado ao `trustProxy` do Fastify).
 * - `false`: conexão direta; `X-Forwarded-*` ignorados; IP = socket.
 * - lista: IPs/CIDRs (ou `loopback`, `linklocal`, `uniquelocal`) dos proxies.
 *
 * Número de saltos não é aceito: no Fastify 5.12 a confiança só por contagem
 * é "fail closed" (ignora X-Forwarded-*), porque não valida o par imediato.
 */
export type TrustProxySetting = false | string[];

/**
 * TLS da conexão PostgreSQL. Em production só `verify` é aceito (cadeia e nome do host conferidos);
 * `disable` e `unspecified` (variável ausente) existem só para development e test.
 */
export type DatabaseTlsMode = "unspecified" | "disable" | "verify";

export interface TimeoutConfig {
  /** Tempo máximo para receber a requisição inteira (socket; Node `server.requestTimeout`). */
  requestMs: number;
  /** Tempo máximo do ciclo da rota até a resposta (aplicação; Fastify `handlerTimeout` → 503). */
  handlerMs: number;
  /** Ociosidade entre requisições numa conexão keep-alive (Node `server.keepAliveTimeout`). */
  keepAliveMs: number;
  /** Inatividade máxima do socket, último recurso (Node `server.setTimeout`). */
  connectionMs: number;
  /** Prazo do encerramento gracioso antes de forçar a saída. */
  shutdownMs: number;
}

/**
 * Rate limit em memória (por processo). Com várias instâncias, cada uma conta
 * separadamente: o limite efetivo vira max × instâncias. Ambientes com mais de
 * uma instância precisam de armazenamento compartilhado (ex.: Redis) — fase futura.
 */
export interface RateLimitConfig {
  enabled: boolean;
  /** Requisições por cliente (IP resolvido via trustProxy) por janela, nas rotas em geral. */
  max: number;
  windowMs: number;
  /** Limite próprio, mais folgado, para os endpoints de saúde (monitoramento). */
  healthMax: number;
}

export interface ApiConfig {
  env: RuntimeEnv;
  host: string;
  port: number;
  logLevel: LogLevel;
  /** Origens liberadas para CORS. Vazio = nenhum cabeçalho CORS (mesma origem). */
  corsOrigins: string[];
  docsEnabled: boolean;
  /** Mensagens originais de erro 500 na resposta. Só em development. */
  exposeInternalErrors: boolean;
  trustProxy: TrustProxySetting;
  /** Aceita `x-request-id` do proxy. Exige `trustProxy` diferente de `false`. */
  trustRequestId: boolean;
  timeouts: TimeoutConfig;
  rateLimit: RateLimitConfig;
  /** Versão publicada (ex.: tag ou SHA do CI). `null` quando não informada. */
  version: string | null;
  /** `null` quando DATABASE_URL não foi configurada. */
  database: DatabaseConfig | null;
  passwordHashing: PasswordHashingConfig;
  session: SessionConfig;
  login: LoginConfig;
  mfa: MfaConfig;
  /** Armazenamento privado das fotos (Cloudflare R2, API S3). Obrigatório em production; fora dela, `null` sem configuração: rotas de fotos em 503. */
  photoStorage: PhotoStorageConfig | null;
}

/**
 * Cloudflare R2 pela API compatível com S3 (P1.6.7). Bucket PRIVADO; a credencial (token de API do R2 com acesso
 * de leitura e escrita SÓ a este bucket) fica no servidor, em `Secret`. O navegador nunca a recebe.
 */
export interface PhotoStorageConfig {
  /** Origem da API S3: `https://<conta>.r2.cloudflarestorage.com` (http só em loopback, fora de production). */
  endpoint: string;
  bucket: string;
  accessKeyId: Secret<string>;
  secretAccessKey: Secret<string>;
  /** R2: `auto`. */
  region: string;
  /** Prazo de cada operação no armazenamento. */
  timeoutMs: number;
}

/**
 * Conjunto VERSIONADO de chaves de 32 bytes (P1.5.2.1, decisão D4). `activeVersion` cifra/assina o que é
 * novo; as demais versões continuam aceitas só para LER o que já existe (rotação sem perda). As chaves
 * ficam fora do banco, em `Secret` (nunca serializadas em log).
 */
export interface MfaKeyRing {
  readonly activeVersion: number;
  readonly keys: ReadonlyMap<number, Secret<Buffer>>;
}

/**
 * MFA TOTP (P1.5.2.1). As duas chaves são SEPARADAS: girar a de criptografia não afeta os hashes dos
 * códigos de recuperação, e vice-versa. Obrigatórias em production (decisão D4); fora dela, `null` =
 * MFA indisponível. Validadas com rigor quando informadas, tudo-ou-nada.
 */
export interface MfaConfig {
  /** AES-256-GCM dos segredos TOTP (`MFA_ENCRYPTION_KEYS` + `MFA_ENCRYPTION_KEY_VERSION`). */
  encryptionKeys: MfaKeyRing | null;
  /** HMAC-SHA-256 dos códigos de recuperação (`MFA_RECOVERY_HMAC_KEYS` + `MFA_RECOVERY_HMAC_KEY_VERSION`). */
  recoveryHmacKeys: MfaKeyRing | null;
}

/** Tamanho EXATO de cada chave de MFA, em bytes decodificados (AES-256 e HMAC-SHA-256). */
export const MFA_KEY_BYTES = 32;
/** Versões de chave: inteiro positivo que cabe em `smallint` (coluna `key_version` das próximas etapas). */
export const MFA_KEY_VERSION_MAX = 32_767;
/** Limite de versões simultâneas por conjunto (rotação não deve acumular chaves sem fim). */
export const MFA_KEY_RING_MAX = 8;

/**
 * Login (P1.4.1): limites de tentativas por janela em `iam.auth_attempts`,
 * compartilhados entre instâncias (no banco, não em memória).
 */
export interface LoginConfig {
  /**
   * Chave do HMAC-SHA-256 dos identificadores de e-mail e IP
   * (`AUTH_RATE_LIMIT_HMAC_KEY`). Obrigatória em production; `null` fora dela
   * quando não informada (a aplicação usa uma chave aleatória por processo).
   */
  rateLimitHmacKey: Secret<Buffer> | null;
  /** Tentativas por e-mail normalizado por janela. */
  emailMax: number;
  /** Tentativas por IP (IPv6 agrupado em /64) por janela. */
  ipMax: number;
  windowMs: number;
}

/** Tamanho mínimo da chave HMAC, em bytes decodificados. */
export const AUTH_RATE_LIMIT_HMAC_KEY_MIN_BYTES = 32;

export type SessionSameSite = "lax" | "strict" | "none";

/** Perfil de sessão de um produto (Vistoria ou Consulta). */
export interface ProductSessionConfig {
  /** Nome do cookie. Em production, sempre com prefixo `__Host-`. */
  cookieName: string;
  /** Inatividade máxima (renovação deslizante). */
  idleTimeoutMs: number;
  /** Vida máxima da sessão, independente de atividade. */
  absoluteTimeoutMs: number;
  /**
   * Allowlist exata de `Origin` para operações mutáveis (CSRF). Vazia: em production, produto NÃO publicado
   * (`isProductPublished`); fora dela, só `Sec-Fetch-Site: same-origin`.
   */
  allowedOrigins: string[];
}

/**
 * O produto atende neste ambiente? Em production, só com origens configuradas: sem `AUTH_CONSULTA_ORIGINS`, o
 * Consulta não está publicado e nenhuma rota dele responde (auth-plugin.ts), nem para a mesma origem.
 */
export function isProductPublished(environment: RuntimeEnv, profile: Pick<ProductSessionConfig, "allowedOrigins">): boolean {
  return environment !== "production" || profile.allowedOrigins.length > 0;
}

/**
 * Sessões opacas em `iam.sessions` (topologia A1: front e API na mesma
 * origem, via proxy). Cookie de sessão do navegador: sem `Max-Age`/`Expires`.
 */
export interface SessionConfig {
  /** Intervalo mínimo entre atualizações de `last_seen_at`. */
  touchIntervalMs: number;
  cookieSameSite: SessionSameSite;
  cookieSecure: boolean;
  products: Record<AuthProduct, ProductSessionConfig>;
}

/**
 * Hash de senhas (Argon2id nativo). Sem pepper nesta fase. Os limites mínimos
 * e máximos são os de `ARGON2ID_LIMITS` (política OWASP como piso).
 */
export interface PasswordHashingConfig {
  argon2id: {
    memoryKib: number;
    passes: number;
    parallelism: number;
  };
  /** Operações de hash/verificação simultâneas por processo (threadpool do libuv). */
  maxConcurrency: number;
  /** Operações aguardando vaga; além disso a operação é recusada (503). */
  maxQueued: number;
}

export interface DatabaseConfig {
  url: Secret<string>;
  tls: DatabaseTlsMode;
  /** Arquivo PEM da CA do provedor (opcional; com `verify`, sem ele usa as CAs do sistema). */
  tlsCaFile: string | null;
  /** Conexões simultâneas por processo. */
  poolMax: number;
  /** Prazo para obter/abrir uma conexão. */
  connectTimeoutMs: number;
  /** Conexão ociosa é fechada após este tempo. */
  idleTimeoutMs: number;
  /** Limite por comando, aplicado no servidor (`statement_timeout`) e no cliente. */
  statementTimeoutMs: number;
  /** Prazo do `SELECT 1` do /health/ready. */
  healthTimeoutMs: number;
}

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Configuração inválida da API:\n- ${issues.join("\n- ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

const booleanFlag = (name: string) =>
  z
    .enum(["true", "false", "1", "0"], { error: `${name} deve ser true, false, 1 ou 0.` })
    .transform((value) => value === "true" || value === "1");

const milliseconds = (name: string, min: number, max: number, fallback: number) =>
  z.coerce
    .number({ error: `${name} deve ser um número de milissegundos.` })
    .int(`${name} deve ser inteiro.`)
    .min(min, `${name} deve estar entre ${min} e ${max}.`)
    .max(max, `${name} deve estar entre ${min} e ${max}.`)
    .default(fallback);

const positiveInt = (name: string, min: number, max: number, fallback: number) =>
  z.coerce
    .number({ error: `${name} deve ser um número.` })
    .int(`${name} deve ser inteiro.`)
    .min(min, `${name} deve estar entre ${min} e ${max}.`)
    .max(max, `${name} deve estar entre ${min} e ${max}.`)
    .default(fallback);

const rawSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"], {
    // Zod 4 usa o mesmo código (invalid_value) para ausente e inválido; distingue pela entrada.
    error: (issue) =>
      issue.input === undefined
        ? "NODE_ENV é obrigatória (development, test ou production)."
        : "NODE_ENV deve ser development, test ou production.",
  }),
  API_HOST: z.string().min(1, "API_HOST não pode ser vazia.").default("127.0.0.1"),
  API_PORT: z.coerce
    .number({ error: "API_PORT deve ser um número." })
    .int("API_PORT deve ser inteiro.")
    .min(1, "API_PORT deve estar entre 1 e 65535.")
    .max(65535, "API_PORT deve estar entre 1 e 65535.")
    .default(3333),
  API_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"], {
      error: "API_LOG_LEVEL deve ser fatal, error, warn, info, debug, trace ou silent.",
    })
    .optional(),
  API_CORS_ORIGINS: z.string().optional(),
  API_DOCS_ENABLED: booleanFlag("API_DOCS_ENABLED").optional(),
  API_TRUST_PROXY: z.string().optional(),
  API_TRUST_REQUEST_ID: booleanFlag("API_TRUST_REQUEST_ID").optional(),
  API_REQUEST_TIMEOUT_MS: milliseconds("API_REQUEST_TIMEOUT_MS", 1_000, 300_000, 30_000),
  API_HANDLER_TIMEOUT_MS: milliseconds("API_HANDLER_TIMEOUT_MS", 1_000, 300_000, 30_000),
  API_KEEP_ALIVE_TIMEOUT_MS: milliseconds("API_KEEP_ALIVE_TIMEOUT_MS", 1_000, 600_000, 72_000),
  API_CONNECTION_TIMEOUT_MS: milliseconds("API_CONNECTION_TIMEOUT_MS", 1_000, 900_000, 120_000),
  API_SHUTDOWN_TIMEOUT_MS: milliseconds("API_SHUTDOWN_TIMEOUT_MS", 1_000, 180_000, 10_000),
  API_RATE_LIMIT_ENABLED: booleanFlag("API_RATE_LIMIT_ENABLED").optional(),
  API_RATE_LIMIT_MAX: positiveInt("API_RATE_LIMIT_MAX", 1, 100_000, 300),
  API_RATE_LIMIT_WINDOW_MS: milliseconds("API_RATE_LIMIT_WINDOW_MS", 1_000, 3_600_000, 60_000),
  API_RATE_LIMIT_HEALTH_MAX: positiveInt("API_RATE_LIMIT_HEALTH_MAX", 1, 100_000, 600),
  API_VERSION: z
    .string()
    .max(64, "API_VERSION deve ter no máximo 64 caracteres.")
    .regex(/^[A-Za-z0-9._+-]+$/, "API_VERSION aceita apenas letras, números e . _ + -.")
    .optional(),
  DATABASE_URL: z.string().optional(),
  // Lidas só para recusar a mesma credencial (em production, nem podem estar presentes: secrets.ts).
  // A API nunca conecta com elas: ver loadMigrationConfig e loadPhotoMaintenanceConfig.
  MIGRATION_DATABASE_URL: z.string().optional(),
  MAINTENANCE_DATABASE_URL: z.string().optional(),
  AUTH_CLEANUP_DATABASE_URL: z.string().optional(),
  DATABASE_TLS: z
    .enum(["disable", "verify"], { error: "DATABASE_TLS deve ser disable ou verify." })
    .optional(),
  DATABASE_TLS_CA_FILE: z.string().optional(),
  DATABASE_POOL_MAX: positiveInt("DATABASE_POOL_MAX", 1, 100, 10),
  DATABASE_CONNECT_TIMEOUT_MS: milliseconds("DATABASE_CONNECT_TIMEOUT_MS", 500, 60_000, 5_000),
  DATABASE_IDLE_TIMEOUT_MS: milliseconds("DATABASE_IDLE_TIMEOUT_MS", 1_000, 600_000, 30_000),
  DATABASE_STATEMENT_TIMEOUT_MS: milliseconds("DATABASE_STATEMENT_TIMEOUT_MS", 100, 300_000, 15_000),
  DATABASE_HEALTH_TIMEOUT_MS: milliseconds("DATABASE_HEALTH_TIMEOUT_MS", 100, 30_000, 2_000),
  PASSWORD_ARGON2_MEMORY_KIB: positiveInt(
    "PASSWORD_ARGON2_MEMORY_KIB",
    ARGON2ID_LIMITS.memoryKib.min,
    ARGON2ID_LIMITS.memoryKib.max,
    ARGON2ID_DEFAULT_PARAMS.memoryKib,
  ),
  PASSWORD_ARGON2_PASSES: positiveInt(
    "PASSWORD_ARGON2_PASSES",
    ARGON2ID_LIMITS.passes.min,
    ARGON2ID_LIMITS.passes.max,
    ARGON2ID_DEFAULT_PARAMS.passes,
  ),
  PASSWORD_ARGON2_PARALLELISM: positiveInt(
    "PASSWORD_ARGON2_PARALLELISM",
    ARGON2ID_LIMITS.parallelism.min,
    ARGON2ID_LIMITS.parallelism.max,
    ARGON2ID_DEFAULT_PARAMS.parallelism,
  ),
  PASSWORD_HASH_MAX_CONCURRENCY: positiveInt("PASSWORD_HASH_MAX_CONCURRENCY", 1, 16, 2),
  PASSWORD_HASH_MAX_QUEUED: positiveInt("PASSWORD_HASH_MAX_QUEUED", 0, 1_000, 32),
  // Sessões (P1.3.3B). Padrões: inatividade 30 min, absoluta 12 h, atividade a cada 5 min.
  SESSION_VISTORIA_IDLE_TIMEOUT_MS: milliseconds("SESSION_VISTORIA_IDLE_TIMEOUT_MS", 60_000, 86_400_000, 1_800_000),
  SESSION_VISTORIA_ABSOLUTE_TIMEOUT_MS: milliseconds(
    "SESSION_VISTORIA_ABSOLUTE_TIMEOUT_MS",
    300_000,
    2_592_000_000,
    43_200_000,
  ),
  SESSION_CONSULTA_IDLE_TIMEOUT_MS: milliseconds("SESSION_CONSULTA_IDLE_TIMEOUT_MS", 60_000, 86_400_000, 1_800_000),
  SESSION_CONSULTA_ABSOLUTE_TIMEOUT_MS: milliseconds(
    "SESSION_CONSULTA_ABSOLUTE_TIMEOUT_MS",
    300_000,
    2_592_000_000,
    43_200_000,
  ),
  SESSION_TOUCH_INTERVAL_MS: milliseconds("SESSION_TOUCH_INTERVAL_MS", 10_000, 3_600_000, 300_000),
  SESSION_COOKIE_SAMESITE: z
    .enum(["lax", "strict", "none"], { error: "SESSION_COOKIE_SAMESITE deve ser lax, strict ou none." })
    .default("lax"),
  SESSION_COOKIE_SECURE: booleanFlag("SESSION_COOKIE_SECURE").optional(),
  SESSION_VISTORIA_COOKIE_NAME: z.string().optional(),
  SESSION_CONSULTA_COOKIE_NAME: z.string().optional(),
  AUTH_VISTORIA_ORIGINS: z.string().optional(),
  AUTH_CONSULTA_ORIGINS: z.string().optional(),
  // Login (P1.4.1). A chave é validada à parte (mensagem nunca repete o valor).
  AUTH_RATE_LIMIT_HMAC_KEY: z.string().optional(),
  MFA_ENCRYPTION_KEYS: z.string().optional(),
  MFA_ENCRYPTION_KEY_VERSION: z.string().optional(),
  MFA_RECOVERY_HMAC_KEYS: z.string().optional(),
  MFA_RECOVERY_HMAC_KEY_VERSION: z.string().optional(),
  AUTH_LOGIN_EMAIL_MAX: positiveInt("AUTH_LOGIN_EMAIL_MAX", 1, 1_000, 10),
  AUTH_LOGIN_IP_MAX: positiveInt("AUTH_LOGIN_IP_MAX", 1, 100_000, 50),
  AUTH_LOGIN_WINDOW_MS: milliseconds("AUTH_LOGIN_WINDOW_MS", 60_000, 86_400_000, 900_000),
  // Fotos (P1.6.7): Cloudflare R2. Tudo-ou-nada; validadas à parte (mensagens nunca repetem valores).
  R2_ENDPOINT: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_REGION: z.string().optional(),
  R2_TIMEOUT_MS: milliseconds("R2_TIMEOUT_MS", 1_000, 60_000, 15_000),
});

/**
 * R2 (P1.6.7): as quatro variáveis principais juntas, ou nenhuma (sem fotos: 503). Configuração parcial é erro,
 * nunca "armazenamento desligado". Endpoint só origem https (http apenas em loopback fora de production, para um
 * emulador S3 local); bucket com nome S3 válido; credenciais sem espaços.
 */
function parsePhotoStorageConfig(
  raw: { R2_ENDPOINT?: string; R2_BUCKET?: string; R2_ACCESS_KEY_ID?: string; R2_SECRET_ACCESS_KEY?: string; R2_REGION?: string; R2_TIMEOUT_MS: number },
  isProduction: boolean,
  issues: string[],
): PhotoStorageConfig | null {
  const values = [raw.R2_ENDPOINT, raw.R2_BUCKET, raw.R2_ACCESS_KEY_ID, raw.R2_SECRET_ACCESS_KEY];
  if (values.every((value) => value === undefined)) {
    if (raw.R2_REGION !== undefined) issues.push("R2_REGION exige R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID e R2_SECRET_ACCESS_KEY.");
    return null;
  }
  if (values.some((value) => value === undefined)) {
    issues.push("R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID e R2_SECRET_ACCESS_KEY são tudo-ou-nada: informe as quatro ou nenhuma.");
    return null;
  }
  const before = issues.length;
  const endpoint = parseOrigin(raw.R2_ENDPOINT!.trim());
  if (!endpoint) {
    issues.push("R2_ENDPOINT deve ser só a origem da API S3 (https://<conta>.r2.cloudflarestorage.com).");
  } else if (endpoint.protocol !== "https:" && (isProduction || !LOOPBACK_HOSTS.has(endpoint.hostname))) {
    issues.push("R2_ENDPOINT deve usar https (http só em loopback, fora de production).");
  }
  const bucket = raw.R2_BUCKET!.trim();
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) issues.push("R2_BUCKET deve ser um nome de bucket válido (3 a 63 letras minúsculas, dígitos ou hífen).");
  const accessKeyId = raw.R2_ACCESS_KEY_ID!.trim();
  if (!/^[A-Za-z0-9]{16,128}$/.test(accessKeyId)) issues.push("R2_ACCESS_KEY_ID deve ter de 16 a 128 letras ou dígitos.");
  const secretAccessKey = raw.R2_SECRET_ACCESS_KEY!.trim();
  if (secretAccessKey.length < 16 || secretAccessKey.length > 256 || /\s/.test(secretAccessKey)) issues.push("R2_SECRET_ACCESS_KEY deve ter de 16 a 256 caracteres, sem espaços.");
  const region = (raw.R2_REGION ?? "auto").trim();
  if (!/^[a-z0-9-]{1,32}$/.test(region)) issues.push("R2_REGION deve ter de 1 a 32 letras minúsculas, dígitos ou hífen.");
  if (issues.length > before || !endpoint) return null;
  return {
    endpoint: endpoint.origin,
    bucket,
    accessKeyId: new Secret(accessKeyId),
    secretAccessKey: new Secret(secretAccessKey),
    region,
    timeoutMs: raw.R2_TIMEOUT_MS,
  };
}

/** Base64 ou base64url (com ou sem `=`), sem espaços. */
const BASE64_KEY_PATTERN = /^(?:[A-Za-z0-9+/]+|[A-Za-z0-9_-]+)={0,2}$/;

/**
 * Chave HMAC do limite de login. Production: obrigatória. Qualquer ambiente:
 * se informada, precisa ser base64/base64url com ao menos 32 bytes.
 */
function parseRateLimitHmacKey(raw: string | undefined, isProduction: boolean, issues: string[]): Secret<Buffer> | null {
  if (raw === undefined) {
    if (isProduction) issues.push("AUTH_RATE_LIMIT_HMAC_KEY é obrigatória em production.");
    return null;
  }
  const value = raw.trim();
  const bytes = BASE64_KEY_PATTERN.test(value) ? Buffer.from(value, value.includes("-") || value.includes("_") ? "base64url" : "base64") : null;
  if (!bytes || bytes.length < AUTH_RATE_LIMIT_HMAC_KEY_MIN_BYTES) {
    issues.push(
      `AUTH_RATE_LIMIT_HMAC_KEY deve ser base64 ou base64url com pelo menos ${AUTH_RATE_LIMIT_HMAC_KEY_MIN_BYTES} bytes aleatórios.`,
    );
    return null;
  }
  if (bytes.every((byte) => byte === bytes[0])) {
    issues.push("AUTH_RATE_LIMIT_HMAC_KEY não pode ter todos os bytes iguais.");
    return null;
  }
  return new Secret(bytes);
}

/**
 * Um conjunto de chaves de MFA: `"<versão>:<chave base64url>,<versão>:<chave>"` + a versão ativa.
 * Regras: versões inteiras 1..32767, sem repetição; cada chave com EXATAMENTE 32 bytes, sem todos os bytes
 * iguais, sem repetir material dentro do conjunto; no máximo 8 versões; a ativa precisa existir na lista.
 * Mensagens citam só a variável e a regra, nunca valores.
 */
function parseMfaKeyRing(name: string, versionVar: string, rawKeys: string, rawVersion: string, issues: string[]): MfaKeyRing | null {
  const before = issues.length;
  const entries = rawKeys.split(",").map((entry) => entry.trim());
  if (entries.length === 0 || entries.length > MFA_KEY_RING_MAX || entries.some((entry) => entry === "")) {
    issues.push(`${name} deve listar de 1 a ${MFA_KEY_RING_MAX} chaves no formato <versão>:<chave base64url>, separadas por vírgula.`);
    return null;
  }
  const keys = new Map<number, Secret<Buffer>>();
  const seen = new Set<string>();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const versionText = separator === -1 ? "" : entry.slice(0, separator).trim();
    const keyText = separator === -1 ? "" : entry.slice(separator + 1).trim();
    const version = /^[1-9][0-9]{0,4}$/.test(versionText) ? Number(versionText) : NaN;
    if (!Number.isInteger(version) || version > MFA_KEY_VERSION_MAX) {
      issues.push(`${name}: cada versão deve ser um inteiro de 1 a ${MFA_KEY_VERSION_MAX}.`);
      continue;
    }
    if (keys.has(version)) {
      issues.push(`${name}: versão repetida.`);
      continue;
    }
    const bytes = BASE64_KEY_PATTERN.test(keyText)
      ? Buffer.from(keyText, keyText.includes("-") || keyText.includes("_") ? "base64url" : "base64")
      : null;
    if (!bytes || bytes.length !== MFA_KEY_BYTES) {
      issues.push(`${name}: cada chave deve ser base64 ou base64url com exatamente ${MFA_KEY_BYTES} bytes aleatórios.`);
      continue;
    }
    if (bytes.every((byte) => byte === bytes[0])) {
      issues.push(`${name}: uma chave não pode ter todos os bytes iguais.`);
      continue;
    }
    const fingerprint = bytes.toString("hex");
    if (seen.has(fingerprint)) {
      issues.push(`${name}: a mesma chave aparece em mais de uma versão.`);
      continue;
    }
    seen.add(fingerprint);
    keys.set(version, new Secret(bytes));
  }
  const active = /^[1-9][0-9]{0,4}$/.test(rawVersion.trim()) ? Number(rawVersion.trim()) : NaN;
  if (!Number.isInteger(active) || active > MFA_KEY_VERSION_MAX) {
    issues.push(`${versionVar} deve ser um inteiro de 1 a ${MFA_KEY_VERSION_MAX}.`);
  } else if (issues.length === before && !keys.has(active)) {
    issues.push(`${versionVar} precisa ser uma das versões listadas em ${name}.`);
  }
  if (issues.length > before) return null;
  return Object.freeze({ activeVersion: active, keys: keys as ReadonlyMap<number, Secret<Buffer>> });
}

/**
 * MFA (P1.5.2.1): as quatro variáveis são tudo-ou-nada (configuração parcial é erro, não "MFA desligado").
 * As duas famílias de chaves precisam ser distintas entre si e da chave de tentativas de login: cada
 * chave tem uma única finalidade.
 */
function parseMfaConfig(
  raw: { MFA_ENCRYPTION_KEYS?: string; MFA_ENCRYPTION_KEY_VERSION?: string; MFA_RECOVERY_HMAC_KEYS?: string; MFA_RECOVERY_HMAC_KEY_VERSION?: string },
  rateLimitHmacKey: Secret<Buffer> | null,
  isProduction: boolean,
  issues: string[],
): MfaConfig {
  const values = [raw.MFA_ENCRYPTION_KEYS, raw.MFA_ENCRYPTION_KEY_VERSION, raw.MFA_RECOVERY_HMAC_KEYS, raw.MFA_RECOVERY_HMAC_KEY_VERSION];
  const present = values.filter((value) => value !== undefined).length;
  if (present === 0) {
    if (isProduction) {
      issues.push("MFA_ENCRYPTION_KEYS, MFA_ENCRYPTION_KEY_VERSION, MFA_RECOVERY_HMAC_KEYS e MFA_RECOVERY_HMAC_KEY_VERSION são obrigatórias em production.");
    }
    return { encryptionKeys: null, recoveryHmacKeys: null };
  }
  if (present !== values.length) {
    issues.push(
      "MFA_ENCRYPTION_KEYS, MFA_ENCRYPTION_KEY_VERSION, MFA_RECOVERY_HMAC_KEYS e MFA_RECOVERY_HMAC_KEY_VERSION devem ser informadas juntas.",
    );
    return { encryptionKeys: null, recoveryHmacKeys: null };
  }
  const encryptionKeys = parseMfaKeyRing("MFA_ENCRYPTION_KEYS", "MFA_ENCRYPTION_KEY_VERSION", raw.MFA_ENCRYPTION_KEYS!, raw.MFA_ENCRYPTION_KEY_VERSION!, issues);
  const recoveryHmacKeys = parseMfaKeyRing("MFA_RECOVERY_HMAC_KEYS", "MFA_RECOVERY_HMAC_KEY_VERSION", raw.MFA_RECOVERY_HMAC_KEYS!, raw.MFA_RECOVERY_HMAC_KEY_VERSION!, issues);
  if (!encryptionKeys || !recoveryHmacKeys) return { encryptionKeys: null, recoveryHmacKeys: null };

  const fingerprints = (ring: MfaKeyRing) => new Set([...ring.keys.values()].map((key) => key.reveal().toString("hex")));
  const encryption = fingerprints(encryptionKeys);
  if ([...fingerprints(recoveryHmacKeys)].some((fingerprint) => encryption.has(fingerprint))) {
    issues.push("MFA_ENCRYPTION_KEYS e MFA_RECOVERY_HMAC_KEYS não podem compartilhar chaves.");
  }
  const rateLimit = rateLimitHmacKey?.reveal().toString("hex");
  if (rateLimit !== undefined && (encryption.has(rateLimit) || fingerprints(recoveryHmacKeys).has(rateLimit))) {
    issues.push("As chaves de MFA não podem repetir AUTH_RATE_LIMIT_HMAC_KEY.");
  }
  return { encryptionKeys, recoveryHmacKeys };
}

/** Teto de memória simultânea do Argon2id (memória × concorrência): 1 GiB. */
const PASSWORD_HASH_MEMORY_BUDGET_KIB = 1_048_576;

const passwordHashingRawSchema = rawSchema.pick({
  PASSWORD_ARGON2_MEMORY_KIB: true,
  PASSWORD_ARGON2_PASSES: true,
  PASSWORD_ARGON2_PARALLELISM: true,
  PASSWORD_HASH_MAX_CONCURRENCY: true,
  PASSWORD_HASH_MAX_QUEUED: true,
});

function parsePasswordHashing(raw: z.infer<typeof passwordHashingRawSchema>, issues: string[]): PasswordHashingConfig {
  if (raw.PASSWORD_ARGON2_MEMORY_KIB * raw.PASSWORD_HASH_MAX_CONCURRENCY > PASSWORD_HASH_MEMORY_BUDGET_KIB) {
    issues.push("PASSWORD_ARGON2_MEMORY_KIB × PASSWORD_HASH_MAX_CONCURRENCY não deve passar de 1 GiB (1048576 KiB).");
  }
  return {
    argon2id: {
      memoryKib: raw.PASSWORD_ARGON2_MEMORY_KIB,
      passes: raw.PASSWORD_ARGON2_PASSES,
      parallelism: raw.PASSWORD_ARGON2_PARALLELISM,
    },
    maxConcurrency: raw.PASSWORD_HASH_MAX_CONCURRENCY,
    maxQueued: raw.PASSWORD_HASH_MAX_QUEUED,
  };
}

/** Nome de cookie (token do RFC 6265/9110), até 64 caracteres. */
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Nomes padrão: `__Host-` em production; sem prefixo fora dela (localhost sem HTTPS). */
const DEFAULT_SESSION_COOKIE_NAMES: Record<AuthProduct, { production: string; local: string }> = {
  vistoria: { production: "__Host-torres_vistoria_sid", local: "torres_vistoria_sid" },
  consulta: { production: "__Host-torres_consulta_sid", local: "torres_consulta_sid" },
};

type RawConfig = z.infer<typeof rawSchema>;

/** Variáveis de sessão de cada produto (nomes usados também nas mensagens de erro). */
function productSessionEnv(raw: RawConfig, product: AuthProduct) {
  return product === "vistoria"
    ? {
        idleName: "SESSION_VISTORIA_IDLE_TIMEOUT_MS",
        absoluteName: "SESSION_VISTORIA_ABSOLUTE_TIMEOUT_MS",
        cookieVar: "SESSION_VISTORIA_COOKIE_NAME",
        originsVar: "AUTH_VISTORIA_ORIGINS",
        idle: raw.SESSION_VISTORIA_IDLE_TIMEOUT_MS,
        absolute: raw.SESSION_VISTORIA_ABSOLUTE_TIMEOUT_MS,
        cookieName: raw.SESSION_VISTORIA_COOKIE_NAME,
        origins: raw.AUTH_VISTORIA_ORIGINS,
      }
    : {
        idleName: "SESSION_CONSULTA_IDLE_TIMEOUT_MS",
        absoluteName: "SESSION_CONSULTA_ABSOLUTE_TIMEOUT_MS",
        cookieVar: "SESSION_CONSULTA_COOKIE_NAME",
        originsVar: "AUTH_CONSULTA_ORIGINS",
        idle: raw.SESSION_CONSULTA_IDLE_TIMEOUT_MS,
        absolute: raw.SESSION_CONSULTA_ABSOLUTE_TIMEOUT_MS,
        cookieName: raw.SESSION_CONSULTA_COOKIE_NAME,
        origins: raw.AUTH_CONSULTA_ORIGINS,
      };
}

/** Parâmetros de TLS na URL sobrescrevem as opções do pool no `pg`; TLS é definido só por DATABASE_TLS. */
const URL_TLS_PARAMS = ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslpassword", "uselibpqcompat"];

const DEFAULT_LOG_LEVEL: Record<RuntimeEnv, LogLevel> = {
  development: "debug",
  test: "silent",
  production: "info",
};

const NAMED_PROXY_RANGES = new Set(["loopback", "linklocal", "uniquelocal"]);

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "postgres:" || url.protocol === "postgresql:") && url.hostname !== "";
  } catch {
    return false;
  }
}

/**
 * Mesma credencial e mesmo destino? Compara usuário, host, porta e banco (sem caixa no host), não o texto
 * bruto: `localhost` × `LOCALHOST` ou porta implícita × explícita não escapam da regra. Sem senha na comparação
 * (a mesma conta com senhas diferentes continua sendo a mesma conta). URL inválida → comparação textual.
 */
function sameConnectionUrl(a: string, b: string): boolean {
  const identity = (value: string) => {
    try {
      const url = new URL(value);
      const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
      return `${decodeURIComponent(url.username)}@${host}:${url.port || "5432"}/${decodeURIComponent(url.pathname.replace(/^\//, ""))}`;
    } catch {
      return value.trim();
    }
  };
  return identity(a) === identity(b);
}

function parseOrigin(value: string): URL | null {
  try {
    const url = new URL(value);
    const isOriginOnly = url.pathname === "/" && !url.search && !url.hash && !url.username;
    return (url.protocol === "http:" || url.protocol === "https:") && isOriginOnly ? url : null;
  } catch {
    return null;
  }
}

function isIpOrCidr(value: string): boolean {
  const [address, prefix, ...rest] = value.split("/");
  if (rest.length > 0 || !address) return false;
  const version = isIP(address);
  if (version === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}

function parseTrustProxy(raw: string | undefined, issues: string[]): TrustProxySetting {
  if (raw === undefined) return false;
  const value = raw.trim();
  if (value === "false") return false;
  if (value === "true" || value === "*") {
    issues.push("API_TRUST_PROXY não aceita confiança irrestrita; informe IPs/CIDRs dos proxies.");
    return false;
  }
  if (/^\d+$/.test(value)) {
    issues.push(
      "API_TRUST_PROXY não aceita número de saltos (o Fastify o ignora por segurança); informe IPs/CIDRs.",
    );
    return false;
  }
  const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0 || !entries.every((entry) => NAMED_PROXY_RANGES.has(entry) || isIpOrCidr(entry))) {
    issues.push("API_TRUST_PROXY deve ser uma lista de IPs/CIDRs separados por vírgula.");
    return false;
  }
  return entries;
}

/**
 * Origens autorizadas (CSRF) de um produto. Allowlist exata, sem curingas.
 * Production: só https. Fora de production: https, ou http apenas em loopback.
 */
function parseAuthOrigins(raw: string | undefined, name: string, isProduction: boolean, issues: string[]): string[] {
  const origins = new Set<string>();
  for (const entry of (raw ?? "").split(",").map((item) => item.trim())) {
    if (entry === "") continue;
    if (entry.includes("*")) {
      issues.push(`${name} não aceita curingas; liste as origens explicitamente.`);
      continue;
    }
    const origin = parseOrigin(entry);
    if (!origin) {
      issues.push(`${name} contém uma origem inválida (use esquema://host[:porta]).`);
      continue;
    }
    if (origin.protocol === "http:" && (isProduction || !LOOPBACK_HOSTS.has(origin.hostname))) {
      issues.push(
        isProduction
          ? `${name} deve usar apenas https em production.`
          : `${name} só aceita http para localhost, 127.0.0.1 ou [::1].`,
      );
      continue;
    }
    origins.add(origin.origin);
  }
  return [...origins];
}

function parseSessionConfig(raw: RawConfig, isProduction: boolean, issues: string[]): SessionConfig {
  const cookieSecure = raw.SESSION_COOKIE_SECURE ?? isProduction;
  const cookieSameSite = raw.SESSION_COOKIE_SAMESITE;

  if (isProduction && !cookieSecure) {
    issues.push("SESSION_COOKIE_SECURE não pode ser desligada em production.");
  }
  if (cookieSameSite === "none") {
    if (isProduction) {
      issues.push("SESSION_COOKIE_SAMESITE=none não é permitido em production (topologia de mesma origem).");
    } else if (!cookieSecure) {
      issues.push("SESSION_COOKIE_SAMESITE=none exige SESSION_COOKIE_SECURE=true.");
    }
  }
  if (raw.SESSION_TOUCH_INTERVAL_MS >= Math.min(raw.SESSION_VISTORIA_IDLE_TIMEOUT_MS, raw.SESSION_CONSULTA_IDLE_TIMEOUT_MS)) {
    issues.push("SESSION_TOUCH_INTERVAL_MS deve ser menor que o timeout de inatividade de cada produto.");
  }

  const products = {} as Record<AuthProduct, ProductSessionConfig>;
  for (const product of AUTH_PRODUCTS) {
    const env = productSessionEnv(raw, product);
    if (env.idle > env.absolute) {
      issues.push(`${env.idleName} não pode ser maior que ${env.absoluteName}.`);
    }

    const defaults = DEFAULT_SESSION_COOKIE_NAMES[product];
    const cookieName = env.cookieName?.trim() ?? (isProduction ? defaults.production : defaults.local);
    if (!COOKIE_NAME_PATTERN.test(cookieName)) {
      issues.push(`${env.cookieVar} deve ter até 64 caracteres válidos para nome de cookie.`);
    } else if (isProduction && !cookieName.startsWith("__Host-")) {
      issues.push(`${env.cookieVar} deve começar com __Host- em production.`);
    } else if (/^__(Host|Secure)-/i.test(cookieName) && !cookieSecure) {
      issues.push(`${env.cookieVar} com prefixo __Host-/__Secure- exige SESSION_COOKIE_SECURE=true.`);
    }

    const allowedOrigins = parseAuthOrigins(env.origins, env.originsVar, isProduction, issues);
    // Production: o Vistoria exige allowlist. O Consulta pode não estar publicado: sem a variável, nenhuma rota dele
    // atende (isProductPublished). Informada sem nenhuma origem válida continua sendo erro, não "não publicado".
    if (isProduction && allowedOrigins.length === 0 && (product === "vistoria" || env.origins !== undefined)) {
      issues.push(
        product === "vistoria"
          ? `${env.originsVar} é obrigatória em production (origens https do produto, separadas por vírgula).`
          : `${env.originsVar} não contém nenhuma origem válida; informe as origens https ou remova a variável se o Consulta não estiver publicado.`,
      );
    }

    products[product] = {
      cookieName,
      idleTimeoutMs: env.idle,
      absoluteTimeoutMs: env.absolute,
      allowedOrigins,
    };
  }

  // Nomes comparados sem caixa: navegadores tratam prefixos sem distinguir maiúsculas.
  if (products.vistoria.cookieName.toLowerCase() === products.consulta.cookieName.toLowerCase()) {
    issues.push("SESSION_VISTORIA_COOKIE_NAME e SESSION_CONSULTA_COOKIE_NAME devem ser diferentes.");
  }
  if (isProduction && products.vistoria.allowedOrigins.some((origin) => products.consulta.allowedOrigins.includes(origin))) {
    issues.push("AUTH_VISTORIA_ORIGINS e AUTH_CONSULTA_ORIGINS não podem compartilhar origens em production.");
  }

  return { touchIntervalMs: raw.SESSION_TOUCH_INTERVAL_MS, cookieSameSite, cookieSecure, products };
}

/** Remove strings vazias: `FOO=` no ambiente equivale a não definida. */
function withoutEmptyValues(source: Record<string, string | undefined>) {
  return Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
}

/** Segredos resolvidos (variável ou arquivo). Arquivo recusado interrompe aqui: validar o resto daria erros enganosos. */
function resolveSource(source: Record<string, string | undefined>, process: SecretProcess, isolation?: SecretIsolation) {
  const resolved = resolveSecrets(source, process, isolation ?? (source.NODE_ENV === "production" ? "isolated" : "shared"));
  if (resolved.unreadable) throw new ConfigError(resolved.issues);
  return { values: withoutEmptyValues(resolved.values), issues: resolved.issues };
}

/** Conexões de processos distintos nunca usam a mesma conta. Em production, a de outro processo nem chega aqui. */
function refuseSharedConnections(
  own: { name: string; url: string | undefined; reason: string },
  others: Array<[name: string, url: string | undefined]>,
  issues: string[],
): void {
  for (const [name, url] of others) {
    if (own.url !== undefined && url !== undefined && sameConnectionUrl(own.url, url)) issues.push(`${own.name} e ${name} não podem ser iguais: ${own.reason}`);
  }
}

export function loadConfig(source: Record<string, string | undefined>): ApiConfig {
  const { values, issues } = resolveSource(source, "api");
  const parsed = rawSchema.safeParse(values);
  if (!parsed.success) {
    throw new ConfigError([...issues, ...parsed.error.issues.map((issue) => issue.message)]);
  }

  const raw = parsed.data;
  const isProduction = raw.NODE_ENV === "production";

  if (raw.DATABASE_URL !== undefined && !isPostgresUrl(raw.DATABASE_URL)) {
    issues.push("DATABASE_URL deve ser uma URL postgres:// ou postgresql:// válida.");
  }
  if (isProduction && raw.DATABASE_URL === undefined) {
    issues.push("DATABASE_URL é obrigatória em production.");
  }
  if (raw.DATABASE_URL !== undefined && isPostgresUrl(raw.DATABASE_URL)) {
    const params = new URL(raw.DATABASE_URL).searchParams;
    if (URL_TLS_PARAMS.some((name) => params.has(name))) {
      issues.push("DATABASE_URL não deve conter parâmetros de TLS (sslmode, sslrootcert...); use DATABASE_TLS.");
    }
  }
  if (raw.DATABASE_TLS !== undefined && raw.DATABASE_URL === undefined) {
    issues.push("DATABASE_TLS exige DATABASE_URL.");
  }
  if (isProduction && raw.DATABASE_TLS !== "verify") {
    issues.push("DATABASE_TLS=verify é obrigatória em production (conexão com o banco sempre cifrada e com certificado conferido).");
  }
  if (raw.DATABASE_TLS_CA_FILE !== undefined && raw.DATABASE_TLS !== "verify") {
    issues.push("DATABASE_TLS_CA_FILE exige DATABASE_TLS=verify.");
  }
  // P1.5.1: a API conecta com o papel de EXECUÇÃO (restrito); migrations, com o papel administrativo.
  // Nunca a mesma credencial, e em production a credencial de outro processo nem entra na API (secrets.ts).
  refuseSharedConnections(
    { name: "DATABASE_URL", url: raw.DATABASE_URL, reason: "a API usa um papel restrito, separado dos papéis de migrations e de manutenção." },
    [["MIGRATION_DATABASE_URL", raw.MIGRATION_DATABASE_URL], ["MAINTENANCE_DATABASE_URL", raw.MAINTENANCE_DATABASE_URL], ["AUTH_CLEANUP_DATABASE_URL", raw.AUTH_CLEANUP_DATABASE_URL]],
    issues,
  );
  if (raw.DATABASE_URL !== undefined && raw.DATABASE_STATEMENT_TIMEOUT_MS >= raw.API_HANDLER_TIMEOUT_MS) {
    issues.push("DATABASE_STATEMENT_TIMEOUT_MS deve ser menor que API_HANDLER_TIMEOUT_MS.");
  }
  if (isProduction && raw.API_DOCS_ENABLED === true) {
    issues.push("API_DOCS_ENABLED não pode ser habilitada em production.");
  }

  const corsOrigins: string[] = [];
  for (const entry of (raw.API_CORS_ORIGINS ?? "").split(",").map((item) => item.trim())) {
    if (entry === "") continue;
    if (entry === "*") {
      issues.push("API_CORS_ORIGINS não aceita '*'; liste as origens explicitamente.");
      continue;
    }
    const origin = parseOrigin(entry);
    if (!origin) {
      issues.push("API_CORS_ORIGINS contém uma origem inválida (use esquema://host[:porta]).");
      continue;
    }
    if (isProduction && origin.protocol !== "https:") {
      issues.push("API_CORS_ORIGINS deve usar apenas https em production.");
      continue;
    }
    corsOrigins.push(origin.origin);
  }

  const trustProxy = parseTrustProxy(raw.API_TRUST_PROXY, issues);
  const trustRequestId = raw.API_TRUST_REQUEST_ID ?? false;
  if (trustRequestId && trustProxy === false) {
    issues.push("API_TRUST_REQUEST_ID exige API_TRUST_PROXY com IPs/CIDRs dos proxies.");
  }

  const timeouts: TimeoutConfig = {
    requestMs: raw.API_REQUEST_TIMEOUT_MS,
    handlerMs: raw.API_HANDLER_TIMEOUT_MS,
    keepAliveMs: raw.API_KEEP_ALIVE_TIMEOUT_MS,
    connectionMs: raw.API_CONNECTION_TIMEOUT_MS,
    shutdownMs: raw.API_SHUTDOWN_TIMEOUT_MS,
  };
  if (timeouts.connectionMs <= Math.max(timeouts.keepAliveMs, timeouts.requestMs, timeouts.handlerMs)) {
    issues.push(
      "API_CONNECTION_TIMEOUT_MS deve ser maior que os timeouts de keep-alive, requisição e handler.",
    );
  }

  if (isProduction && raw.API_RATE_LIMIT_ENABLED === false) {
    issues.push("API_RATE_LIMIT_ENABLED não pode ser desligada em production.");
  }

  const passwordHashing = parsePasswordHashing(raw, issues);

  const session = parseSessionConfig(raw, isProduction, issues);
  const rateLimitHmacKey = parseRateLimitHmacKey(raw.AUTH_RATE_LIMIT_HMAC_KEY, isProduction, issues);
  const mfa = parseMfaConfig(raw, rateLimitHmacKey, isProduction, issues);
  const storageIssues: string[] = [];
  const photoStorage = parsePhotoStorageConfig(raw, isProduction, storageIssues);
  issues.push(...storageIssues);
  if (isProduction && !photoStorage && storageIssues.length === 0) {
    issues.push("R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID e R2_SECRET_ACCESS_KEY são obrigatórias em production (fotos e laudos).");
  }

  if (issues.length > 0) throw new ConfigError(issues);

  return {
    env: raw.NODE_ENV,
    host: raw.API_HOST,
    port: raw.API_PORT,
    logLevel: raw.API_LOG_LEVEL ?? DEFAULT_LOG_LEVEL[raw.NODE_ENV],
    corsOrigins,
    docsEnabled: !isProduction && (raw.API_DOCS_ENABLED ?? raw.NODE_ENV === "development"),
    exposeInternalErrors: raw.NODE_ENV === "development",
    trustProxy,
    trustRequestId,
    timeouts,
    rateLimit: {
      enabled: raw.API_RATE_LIMIT_ENABLED ?? true,
      max: raw.API_RATE_LIMIT_MAX,
      windowMs: raw.API_RATE_LIMIT_WINDOW_MS,
      healthMax: raw.API_RATE_LIMIT_HEALTH_MAX,
    },
    version: raw.API_VERSION ?? null,
    database: raw.DATABASE_URL
      ? {
          url: new Secret(raw.DATABASE_URL),
          tls: raw.DATABASE_TLS ?? "unspecified",
          tlsCaFile: raw.DATABASE_TLS_CA_FILE ?? null,
          poolMax: raw.DATABASE_POOL_MAX,
          connectTimeoutMs: raw.DATABASE_CONNECT_TIMEOUT_MS,
          idleTimeoutMs: raw.DATABASE_IDLE_TIMEOUT_MS,
          statementTimeoutMs: raw.DATABASE_STATEMENT_TIMEOUT_MS,
          healthTimeoutMs: raw.DATABASE_HEALTH_TIMEOUT_MS,
        }
      : null,
    passwordHashing,
    session,
    login: {
      rateLimitHmacKey,
      emailMax: raw.AUTH_LOGIN_EMAIL_MAX,
      ipMax: raw.AUTH_LOGIN_IP_MAX,
      windowMs: raw.AUTH_LOGIN_WINDOW_MS,
    },
    mfa,
    photoStorage,
  };
}

// ---------------------------------------------------------------------------
// Conexão de MIGRATIONS (P1.5.1)
// ---------------------------------------------------------------------------

/**
 * Conexão do processo de migrations e das ferramentas administrativas de desenvolvimento (seed): o papel
 * dono da estrutura. Nunca é usada pela API, e a API nunca a usa como alternativa: são variáveis
 * próprias, sem fallback para DATABASE_URL (nem o contrário).
 */
export interface MigrationDatabaseConfig {
  url: Secret<string>;
  tls: DatabaseTlsMode;
  tlsCaFile: string | null;
  connectTimeoutMs: number;
}

const migrationRawSchema = z.object({
  MIGRATION_DATABASE_URL: z.string().optional(),
  MIGRATION_DATABASE_TLS: z
    .enum(["disable", "verify"], { error: "MIGRATION_DATABASE_TLS deve ser disable ou verify." })
    .optional(),
  MIGRATION_DATABASE_TLS_CA_FILE: z.string().optional(),
  MIGRATION_DATABASE_CONNECT_TIMEOUT_MS: milliseconds("MIGRATION_DATABASE_CONNECT_TIMEOUT_MS", 500, 60_000, 5_000),
  // Lidas só para recusar a mesma credencial em conexões de processos distintos.
  DATABASE_URL: z.string().optional(),
  MAINTENANCE_DATABASE_URL: z.string().optional(),
  AUTH_CLEANUP_DATABASE_URL: z.string().optional(),
});

/** Valida a conexão de migrations. Mensagens nunca repetem valores. */
export function loadMigrationConfig(source: Record<string, string | undefined>): MigrationDatabaseConfig {
  // Só destinos locais (assertLocalDatabaseTarget), inclusive com NODE_ENV=production: ambiente compartilhado.
  const { values, issues } = resolveSource(source, "migrations", "shared");
  const parsed = migrationRawSchema.safeParse(values);
  if (!parsed.success) {
    throw new ConfigError([...issues, ...parsed.error.issues.map((issue) => issue.message)]);
  }
  const raw = parsed.data;

  if (raw.MIGRATION_DATABASE_URL === undefined) {
    issues.push(
      "MIGRATION_DATABASE_URL é obrigatória para migrations e ferramentas administrativas (a DATABASE_URL da API nunca é usada como alternativa).",
    );
  } else if (!isPostgresUrl(raw.MIGRATION_DATABASE_URL)) {
    issues.push("MIGRATION_DATABASE_URL deve ser uma URL postgres:// ou postgresql:// válida.");
  } else {
    const params = new URL(raw.MIGRATION_DATABASE_URL).searchParams;
    if (URL_TLS_PARAMS.some((name) => params.has(name))) {
      issues.push("MIGRATION_DATABASE_URL não deve conter parâmetros de TLS (sslmode, sslrootcert...); use MIGRATION_DATABASE_TLS.");
    }
    refuseSharedConnections(
      { name: "MIGRATION_DATABASE_URL", url: raw.MIGRATION_DATABASE_URL, reason: "só as migrations usam o papel dono da estrutura." },
      [["DATABASE_URL", raw.DATABASE_URL], ["MAINTENANCE_DATABASE_URL", raw.MAINTENANCE_DATABASE_URL], ["AUTH_CLEANUP_DATABASE_URL", raw.AUTH_CLEANUP_DATABASE_URL]],
      issues,
    );
  }
  if (raw.MIGRATION_DATABASE_TLS_CA_FILE !== undefined && raw.MIGRATION_DATABASE_TLS !== "verify") {
    issues.push("MIGRATION_DATABASE_TLS_CA_FILE exige MIGRATION_DATABASE_TLS=verify.");
  }
  if (issues.length > 0) throw new ConfigError(issues);

  return {
    url: new Secret(raw.MIGRATION_DATABASE_URL!),
    tls: raw.MIGRATION_DATABASE_TLS ?? "unspecified",
    tlsCaFile: raw.MIGRATION_DATABASE_TLS_CA_FILE ?? null,
    connectTimeoutMs: raw.MIGRATION_DATABASE_CONNECT_TIMEOUT_MS,
  };
}

// ---------------------------------------------------------------------------
// Migrations REMOTAS (production): comando separado, server/src/migrate-remote.ts
// ---------------------------------------------------------------------------

/** Papel dono do banco em production: o único aceito pelo comando remoto (docs/backend-database-roles.md). */
export const MIGRATION_OWNER_ROLE = "torres_owner";

/**
 * Conexão do comando remoto, já decomposta: host, porta, banco e credenciais vão ao driver como campos próprios,
 * nunca como URL. Assim nenhum parâmetro de URL nem variável `PG*` completa ou troca o destino.
 */
export interface RemoteMigrationConfig {
  host: string;
  port: number;
  database: string;
  user: Secret<string>;
  password: Secret<string>;
  /** Caminho ABSOLUTO do PEM da CA que assina o certificado do servidor. */
  tlsCaFile: string;
  connectTimeoutMs: number;
  /** Espera máxima por uma trava de tabela (`lock_timeout`): a migration falha em vez de enfileirar a API. */
  lockTimeoutMs: number;
}

const remoteMigrationRawSchema = z.object({
  NODE_ENV: z.string().optional(),
  MIGRATION_DATABASE_URL: z.string().optional(),
  MIGRATION_DATABASE_TLS: z.string().optional(),
  MIGRATION_DATABASE_TLS_CA_FILE: z.string().optional(),
  MIGRATION_EXPECTED_HOST: z.string().optional(),
  MIGRATION_EXPECTED_PORT: z.string().optional(),
  MIGRATION_EXPECTED_DATABASE: z.string().optional(),
  MIGRATION_DATABASE_CONNECT_TIMEOUT_MS: migrationRawSchema.shape.MIGRATION_DATABASE_CONNECT_TIMEOUT_MS,
  MIGRATION_LOCK_TIMEOUT_MS: milliseconds("MIGRATION_LOCK_TIMEOUT_MS", 1_000, 60_000, 10_000),
});

/**
 * Nome DNS completo (com ponto). O último rótulo começa por letra: recusa IPv4 em qualquer grafia aceita pelo
 * resolvedor (`127.1`, `0x7f.1`), que a URL `postgresql:` não normaliza. IPv6 e `%` caem fora do alfabeto.
 */
const DNS_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const isLoopbackName = (host: string) => /(^|\.)localhost(\.|$)|(^|\.)localdomain$/.test(host);

/**
 * Valida o ambiente do comando remoto, sem conectar. Tudo é obrigatório e nada tem alternativa: um esquecimento
 * recusa a execução. Mensagens nunca repetem valores.
 */
export function loadRemoteMigrationConfig(source: Record<string, string | undefined>): RemoteMigrationConfig {
  return loadRemoteTarget(source, "migrations").remote;
}

function loadRemoteTarget(source: Record<string, string | undefined>, process: "migrations" | "adminRemote" | "recovery") {
  // `strict`: a simples presença de credencial de outro processo (mesmo vazia ou por arquivo) recusa o comando.
  const { values, issues } = resolveSource(source, process, "strict");
  const parsed = remoteMigrationRawSchema.safeParse(values);
  if (!parsed.success) {
    throw new ConfigError([...issues, ...parsed.error.issues.map((issue) => issue.message)]);
  }
  const raw = parsed.data;

  if (raw.NODE_ENV !== "production") issues.push("O comando remoto exige NODE_ENV=production.");
  // O `pg` completa a conexão com variáveis PG* (PGOPTIONS troca até o papel) e NODE_PG_FORCE_NATIVE troca o driver.
  if (Object.keys(source).some((name) => source[name] !== undefined && (/^PG[A-Z]/i.test(name) || name === "NODE_PG_FORCE_NATIVE"))) {
    issues.push("Variáveis PG* e NODE_PG_FORCE_NATIVE não podem estar no ambiente das migrations remotas: alterariam a conexão.");
  }
  if (raw.MIGRATION_DATABASE_TLS !== "verify") issues.push("MIGRATION_DATABASE_TLS=verify é obrigatória nas migrations remotas.");
  if (raw.MIGRATION_DATABASE_TLS_CA_FILE === undefined) {
    issues.push("MIGRATION_DATABASE_TLS_CA_FILE é obrigatória nas migrations remotas (arquivo PEM da CA).");
  } else if (!path.isAbsolute(raw.MIGRATION_DATABASE_TLS_CA_FILE)) {
    issues.push("MIGRATION_DATABASE_TLS_CA_FILE deve ser um caminho absoluto.");
  }

  const expectedHost = raw.MIGRATION_EXPECTED_HOST?.toLowerCase();
  const expectedPort = raw.MIGRATION_EXPECTED_PORT;
  const expectedDatabase = raw.MIGRATION_EXPECTED_DATABASE;
  if (expectedHost === undefined) issues.push("MIGRATION_EXPECTED_HOST é obrigatória nas migrations remotas.");
  if (expectedPort === undefined) issues.push("MIGRATION_EXPECTED_PORT é obrigatória nas migrations remotas.");
  else if (!/^[1-9][0-9]{0,4}$/.test(expectedPort) || Number(expectedPort) > 65_535) issues.push("MIGRATION_EXPECTED_PORT deve ser um inteiro entre 1 e 65535.");
  if (expectedDatabase === undefined) issues.push("MIGRATION_EXPECTED_DATABASE é obrigatória nas migrations remotas.");

  const target = raw.MIGRATION_DATABASE_URL === undefined ? null : parseRemoteUrl(raw.MIGRATION_DATABASE_URL, issues);
  if (raw.MIGRATION_DATABASE_URL === undefined) {
    issues.push("MIGRATION_DATABASE_URL é obrigatória nas migrations remotas (nenhuma outra conexão serve de alternativa).");
  }
  if (target) {
    if (expectedHost !== undefined && target.host !== expectedHost) issues.push("O host de MIGRATION_DATABASE_URL é diferente de MIGRATION_EXPECTED_HOST.");
    if (expectedPort !== undefined && String(target.port) !== expectedPort) issues.push("A porta de MIGRATION_DATABASE_URL é diferente de MIGRATION_EXPECTED_PORT.");
    if (expectedDatabase !== undefined && target.database !== expectedDatabase) issues.push("O banco de MIGRATION_DATABASE_URL é diferente de MIGRATION_EXPECTED_DATABASE.");
  }
  if (issues.length > 0 || !target) throw new ConfigError(issues);

  const remote: RemoteMigrationConfig = {
    host: target.host,
    port: target.port,
    database: target.database,
    user: new Secret(target.user),
    password: new Secret(target.password),
    tlsCaFile: raw.MIGRATION_DATABASE_TLS_CA_FILE!,
    connectTimeoutMs: raw.MIGRATION_DATABASE_CONNECT_TIMEOUT_MS,
    lockTimeoutMs: raw.MIGRATION_LOCK_TIMEOUT_MS,
  };
  return { remote, values };
}

/** Comandos administrativos remotos (server/src/admin-remote.ts): a conexão das migrations remotas e a política de hash. */
export interface RemoteAdminConfig {
  remote: RemoteMigrationConfig;
  passwordHashing: PasswordHashingConfig;
  /** Para conferir a senha e o TOTP de quem autoriza (`--issued-by`). `null` = não configurado: esses comandos recusam. */
  issuerVerification: IssuerVerificationConfig | null;
}

export interface IssuerVerificationConfig {
  /** As mesmas chaves da API: abrem o segredo TOTP do emissor. */
  encryptionKeys: MfaKeyRing;
  /** A mesma chave da API: as tentativas erradas contam nos mesmos limites do login e do MFA. */
  attemptHmacKey: Secret<Buffer>;
}

const ISSUER_VERIFICATION_VARIABLES = ["MFA_ENCRYPTION_KEYS", "MFA_ENCRYPTION_KEY_VERSION", "AUTH_RATE_LIMIT_HMAC_KEY"] as const;

/** Tudo ou nada: configuração pela metade é recusada, em vez de desligar a conferência em silêncio. */
function parseIssuerVerification(values: Record<string, string | undefined>, issues: string[]): IssuerVerificationConfig | null {
  const [keys, version, hmac] = ISSUER_VERIFICATION_VARIABLES.map((name) => values[name]);
  if (keys === undefined && version === undefined && hmac === undefined) return null;
  if (keys === undefined || version === undefined || hmac === undefined) {
    issues.push(`${ISSUER_VERIFICATION_VARIABLES.join(", ")} devem ser informadas juntas na administração remota.`);
    return null;
  }
  const encryptionKeys = parseMfaKeyRing("MFA_ENCRYPTION_KEYS", "MFA_ENCRYPTION_KEY_VERSION", keys, version, issues);
  const attemptHmacKey = parseRateLimitHmacKey(hmac, true, issues);
  if (!encryptionKeys || !attemptHmacKey) return null;
  const attempt = attemptHmacKey.reveal();
  if ([...encryptionKeys.keys.values()].some((key) => key.reveal().equals(attempt))) {
    issues.push("As chaves de MFA não podem repetir AUTH_RATE_LIMIT_HMAC_KEY.");
  }
  return { encryptionKeys, attemptHmacKey };
}

/** Senha de conta nunca vem do ambiente. `PASSWORD_ARGON2_*` e `PASSWORD_HASH_*` são parâmetros do hash. */
const PASSWORD_VARIABLE = /PASSWORD|PASSWD|PASSPHRASE|SENHA/i;
const PASSWORD_PARAMETER = /^PASSWORD_(?:ARGON2|HASH)_[A-Z_]+$/;

export function loadRemoteAdminConfig(source: Record<string, string | undefined>): RemoteAdminConfig {
  const { remote, values } = loadRemoteTarget(source, "adminRemote");
  const parsed = passwordHashingRawSchema.safeParse(withoutEmptyValues(source));
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map((issue) => issue.message));
  const issues: string[] = [];
  if (Object.keys(source).some((name) => source[name] !== undefined && PASSWORD_VARIABLE.test(name) && !PASSWORD_PARAMETER.test(name))) {
    issues.push("Há uma variável de senha no ambiente. A senha da conta só é aceita no terminal, sem eco: remova a variável.");
  }
  const passwordHashing = parsePasswordHashing(parsed.data, issues);
  const issuerVerification = parseIssuerVerification(values, issues);
  if (issues.length > 0) throw new ConfigError(issues);
  return { remote, passwordHashing, issuerVerification };
}

function parseRemoteUrl(value: string, issues: string[]) {
  const invalid = () => {
    issues.push("MIGRATION_DATABASE_URL deve ser uma URL postgres:// ou postgresql:// válida.");
    return null;
  };
  if (!isPostgresUrl(value)) return invalid();
  const url = new URL(value);
  let user: string, password: string, database: string;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  } catch {
    return invalid();
  }
  const before = issues.length;
  // Nenhum parâmetro é aceito: host, port, user, options, sslmode... mudariam o destino, o papel ou a sessão.
  if (value.includes("?") || value.includes("#")) {
    issues.push("MIGRATION_DATABASE_URL não aceita parâmetros nas migrations remotas (podem redirecionar o destino ou alterar a sessão).");
  }
  const host = url.hostname.toLowerCase();
  if (isLoopbackName(host) || !DNS_NAME.test(host)) {
    issues.push("MIGRATION_DATABASE_URL deve usar o nome DNS completo do servidor (o do certificado): loopback, IP e nome sem domínio são recusados.");
  }
  if (!database || database.includes("/")) issues.push("MIGRATION_DATABASE_URL não indica um banco de dados.");
  if (user !== MIGRATION_OWNER_ROLE) issues.push("MIGRATION_DATABASE_URL deve usar o papel dono do banco (docs/backend-database-roles.md).");
  if (!password) issues.push("MIGRATION_DATABASE_URL deve conter a senha (nenhuma outra fonte, como .pgpass, é consultada).");
  return issues.length > before ? null : { host, port: url.port ? Number(url.port) : 5432, database, user, password };
}

// ---------------------------------------------------------------------------
// Rotina de MANUTENÇÃO das fotos (P1.6.8)
// ---------------------------------------------------------------------------

/**
 * Processo da limpeza do armazenamento de fotos (server/src/photo-maintenance.ts): conexão PRÓPRIA, com um login
 * membro de `torres_maintenance` (nunca a da API nem a de migrations), e o R2 obrigatório.
 */
export interface PhotoMaintenanceConfig {
  env: RuntimeEnv;
  database: DatabaseConfig;
  storage: PhotoStorageConfig;
  /** Fotos tratadas por execução, no total (todas as empresas). */
  batchSize: number;
  /** Tentativas de remover um arquivo; ao atingir, a foto fica para decisão manual (aumentar o limite reabre). */
  maxAttempts: number;
  /** Envio pendente mais antigo que isso é considerado abandonado (sempre além do prazo de envio da API). */
  pendingMinAgeSeconds: number;
  /** Intervalo progressivo entre tentativas: base × 2^(tentativas anteriores), até o máximo. */
  retryBaseSeconds: number;
  retryMaxSeconds: number;
}

/** Limites da rotina (e padrões). O prazo mínimo do pendente cobre a janela de 15 minutos da API com folga. */
export const PHOTO_MAINTENANCE_LIMITS = Object.freeze({
  batchSize: Object.freeze({ min: 1, max: 1_000, fallback: 100 }),
  maxAttempts: Object.freeze({ min: 1, max: 50, fallback: 8 }),
  pendingMinAgeMinutes: Object.freeze({ min: 30, max: 10_080, fallback: 60 }),
  retryBaseSeconds: Object.freeze({ min: 30, max: 3_600, fallback: 300 }),
  retryMaxSeconds: Object.freeze({ min: 60, max: 604_800, fallback: 86_400 }),
});

const limit = (name: string, range: { min: number; max: number; fallback: number }) => positiveInt(name, range.min, range.max, range.fallback);

const maintenanceRawSchema = z.object({
  NODE_ENV: rawSchema.shape.NODE_ENV,
  MAINTENANCE_DATABASE_URL: z.string().optional(),
  MAINTENANCE_DATABASE_TLS: z
    .enum(["disable", "verify"], { error: "MAINTENANCE_DATABASE_TLS deve ser disable ou verify." })
    .optional(),
  MAINTENANCE_DATABASE_TLS_CA_FILE: z.string().optional(),
  MAINTENANCE_DATABASE_CONNECT_TIMEOUT_MS: milliseconds("MAINTENANCE_DATABASE_CONNECT_TIMEOUT_MS", 500, 60_000, 5_000),
  MAINTENANCE_DATABASE_STATEMENT_TIMEOUT_MS: milliseconds("MAINTENANCE_DATABASE_STATEMENT_TIMEOUT_MS", 100, 300_000, 15_000),
  // Lidas só para recusar a mesma credencial da API ou das migrations.
  DATABASE_URL: z.string().optional(),
  MIGRATION_DATABASE_URL: z.string().optional(),
  AUTH_CLEANUP_DATABASE_URL: z.string().optional(),
  R2_ENDPOINT: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_REGION: z.string().optional(),
  R2_TIMEOUT_MS: rawSchema.shape.R2_TIMEOUT_MS,
  PHOTO_CLEANUP_BATCH_SIZE: limit("PHOTO_CLEANUP_BATCH_SIZE", PHOTO_MAINTENANCE_LIMITS.batchSize),
  PHOTO_CLEANUP_MAX_ATTEMPTS: limit("PHOTO_CLEANUP_MAX_ATTEMPTS", PHOTO_MAINTENANCE_LIMITS.maxAttempts),
  PHOTO_CLEANUP_PENDING_MIN_AGE_MINUTES: limit("PHOTO_CLEANUP_PENDING_MIN_AGE_MINUTES", PHOTO_MAINTENANCE_LIMITS.pendingMinAgeMinutes),
  PHOTO_CLEANUP_RETRY_BASE_SECONDS: limit("PHOTO_CLEANUP_RETRY_BASE_SECONDS", PHOTO_MAINTENANCE_LIMITS.retryBaseSeconds),
  PHOTO_CLEANUP_RETRY_MAX_SECONDS: limit("PHOTO_CLEANUP_RETRY_MAX_SECONDS", PHOTO_MAINTENANCE_LIMITS.retryMaxSeconds),
});

/** Valida a configuração da rotina de manutenção. Mensagens nunca repetem valores. */
export function loadPhotoMaintenanceConfig(source: Record<string, string | undefined>): PhotoMaintenanceConfig {
  const { values, issues } = resolveSource(source, "maintenance");
  const parsed = maintenanceRawSchema.safeParse(values);
  if (!parsed.success) {
    throw new ConfigError([...issues, ...parsed.error.issues.map((issue) => issue.message)]);
  }
  const raw = parsed.data;
  const isProduction = raw.NODE_ENV === "production";

  if (raw.MAINTENANCE_DATABASE_URL === undefined) {
    issues.push("MAINTENANCE_DATABASE_URL é obrigatória para a manutenção de fotos (a DATABASE_URL da API nunca é usada como alternativa).");
  } else if (!isPostgresUrl(raw.MAINTENANCE_DATABASE_URL)) {
    issues.push("MAINTENANCE_DATABASE_URL deve ser uma URL postgres:// ou postgresql:// válida.");
  } else {
    const params = new URL(raw.MAINTENANCE_DATABASE_URL).searchParams;
    if (URL_TLS_PARAMS.some((name) => params.has(name))) {
      issues.push("MAINTENANCE_DATABASE_URL não deve conter parâmetros de TLS (sslmode, sslrootcert...); use MAINTENANCE_DATABASE_TLS.");
    }
    refuseSharedConnections(
      { name: "MAINTENANCE_DATABASE_URL", url: raw.MAINTENANCE_DATABASE_URL, reason: "a manutenção usa um papel técnico próprio (torres_maintenance)." },
      [["DATABASE_URL", raw.DATABASE_URL], ["MIGRATION_DATABASE_URL", raw.MIGRATION_DATABASE_URL], ["AUTH_CLEANUP_DATABASE_URL", raw.AUTH_CLEANUP_DATABASE_URL]],
      issues,
    );
  }
  if (isProduction && raw.MAINTENANCE_DATABASE_TLS !== "verify") {
    issues.push("MAINTENANCE_DATABASE_TLS=verify é obrigatória em production (conexão com o banco sempre cifrada e com certificado conferido).");
  }
  if (raw.MAINTENANCE_DATABASE_TLS_CA_FILE !== undefined && raw.MAINTENANCE_DATABASE_TLS !== "verify") {
    issues.push("MAINTENANCE_DATABASE_TLS_CA_FILE exige MAINTENANCE_DATABASE_TLS=verify.");
  }
  if (raw.PHOTO_CLEANUP_RETRY_MAX_SECONDS < raw.PHOTO_CLEANUP_RETRY_BASE_SECONDS) {
    issues.push("PHOTO_CLEANUP_RETRY_MAX_SECONDS deve ser maior ou igual a PHOTO_CLEANUP_RETRY_BASE_SECONDS.");
  }
  const storageIssues: string[] = [];
  const storage = parsePhotoStorageConfig(raw, isProduction, storageIssues);
  issues.push(...storageIssues);
  if (!storage && storageIssues.length === 0) {
    issues.push("R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID e R2_SECRET_ACCESS_KEY são obrigatórias para a manutenção de fotos.");
  }
  if (issues.length > 0) throw new ConfigError(issues);

  return {
    env: raw.NODE_ENV,
    database: {
      url: new Secret(raw.MAINTENANCE_DATABASE_URL!),
      tls: raw.MAINTENANCE_DATABASE_TLS ?? "unspecified",
      tlsCaFile: raw.MAINTENANCE_DATABASE_TLS_CA_FILE ?? null,
      // A trava da execução usa uma conexão à parte; o trabalho, uma transação por vez.
      poolMax: 2,
      connectTimeoutMs: raw.MAINTENANCE_DATABASE_CONNECT_TIMEOUT_MS,
      idleTimeoutMs: 10_000,
      statementTimeoutMs: raw.MAINTENANCE_DATABASE_STATEMENT_TIMEOUT_MS,
      healthTimeoutMs: 2_000,
    },
    storage: storage!,
    batchSize: raw.PHOTO_CLEANUP_BATCH_SIZE,
    maxAttempts: raw.PHOTO_CLEANUP_MAX_ATTEMPTS,
    pendingMinAgeSeconds: raw.PHOTO_CLEANUP_PENDING_MIN_AGE_MINUTES * 60,
    retryBaseSeconds: raw.PHOTO_CLEANUP_RETRY_BASE_SECONDS,
    retryMaxSeconds: raw.PHOTO_CLEANUP_RETRY_MAX_SECONDS,
  };
}

// ---------------------------------------------------------------------------
// Rotina de LIMPEZA da autenticação (server/src/auth-cleanup.ts)
// ---------------------------------------------------------------------------

/** Conexão PRÓPRIA, com um login membro só de `torres_auth_maintenance`. Os prazos de retenção não são configuráveis. */
export interface AuthCleanupConfig {
  env: RuntimeEnv;
  database: DatabaseConfig;
  /** Linhas por transação. */
  batchSize: number;
}

const authCleanupRawSchema = z.object({
  NODE_ENV: rawSchema.shape.NODE_ENV,
  AUTH_CLEANUP_DATABASE_URL: z.string().optional(),
  AUTH_CLEANUP_DATABASE_TLS: z
    .enum(["disable", "verify"], { error: "AUTH_CLEANUP_DATABASE_TLS deve ser disable ou verify." })
    .optional(),
  AUTH_CLEANUP_DATABASE_TLS_CA_FILE: z.string().optional(),
  AUTH_CLEANUP_DATABASE_CONNECT_TIMEOUT_MS: milliseconds("AUTH_CLEANUP_DATABASE_CONNECT_TIMEOUT_MS", 500, 60_000, 5_000),
  AUTH_CLEANUP_DATABASE_STATEMENT_TIMEOUT_MS: milliseconds("AUTH_CLEANUP_DATABASE_STATEMENT_TIMEOUT_MS", 100, 300_000, 15_000),
  AUTH_CLEANUP_BATCH_SIZE: positiveInt("AUTH_CLEANUP_BATCH_SIZE", 1, 1_000, 500),
  // Lidas só para recusar a mesma credencial de outro processo.
  DATABASE_URL: z.string().optional(),
  MIGRATION_DATABASE_URL: z.string().optional(),
  MAINTENANCE_DATABASE_URL: z.string().optional(),
});

/** Valida a configuração da limpeza. Mensagens nunca repetem valores. */
export function loadAuthCleanupConfig(source: Record<string, string | undefined>): AuthCleanupConfig {
  const { values, issues } = resolveSource(source, "authCleanup");
  const parsed = authCleanupRawSchema.safeParse(values);
  if (!parsed.success) {
    throw new ConfigError([...issues, ...parsed.error.issues.map((issue) => issue.message)]);
  }
  const raw = parsed.data;

  if (raw.AUTH_CLEANUP_DATABASE_URL === undefined) {
    issues.push("AUTH_CLEANUP_DATABASE_URL é obrigatória para a limpeza de autenticação (nenhuma outra conexão serve de alternativa).");
  } else if (!isPostgresUrl(raw.AUTH_CLEANUP_DATABASE_URL)) {
    issues.push("AUTH_CLEANUP_DATABASE_URL deve ser uma URL postgres:// ou postgresql:// válida.");
  } else {
    const params = new URL(raw.AUTH_CLEANUP_DATABASE_URL).searchParams;
    if (URL_TLS_PARAMS.some((name) => params.has(name))) {
      issues.push("AUTH_CLEANUP_DATABASE_URL não deve conter parâmetros de TLS (sslmode, sslrootcert...); use AUTH_CLEANUP_DATABASE_TLS.");
    }
    refuseSharedConnections(
      { name: "AUTH_CLEANUP_DATABASE_URL", url: raw.AUTH_CLEANUP_DATABASE_URL, reason: "a limpeza usa um papel técnico próprio (torres_auth_maintenance)." },
      [["DATABASE_URL", raw.DATABASE_URL], ["MIGRATION_DATABASE_URL", raw.MIGRATION_DATABASE_URL], ["MAINTENANCE_DATABASE_URL", raw.MAINTENANCE_DATABASE_URL]],
      issues,
    );
  }
  if (raw.NODE_ENV === "production" && raw.AUTH_CLEANUP_DATABASE_TLS !== "verify") {
    issues.push("AUTH_CLEANUP_DATABASE_TLS=verify é obrigatória em production (conexão com o banco sempre cifrada e com certificado conferido).");
  }
  if (raw.AUTH_CLEANUP_DATABASE_TLS_CA_FILE !== undefined && raw.AUTH_CLEANUP_DATABASE_TLS !== "verify") {
    issues.push("AUTH_CLEANUP_DATABASE_TLS_CA_FILE exige AUTH_CLEANUP_DATABASE_TLS=verify.");
  }
  if (issues.length > 0) throw new ConfigError(issues);

  return {
    env: raw.NODE_ENV,
    database: {
      url: new Secret(raw.AUTH_CLEANUP_DATABASE_URL!),
      tls: raw.AUTH_CLEANUP_DATABASE_TLS ?? "unspecified",
      tlsCaFile: raw.AUTH_CLEANUP_DATABASE_TLS_CA_FILE ?? null,
      // Uma transação por vez; a trava da execução usa uma conexão à parte.
      poolMax: 1,
      connectTimeoutMs: raw.AUTH_CLEANUP_DATABASE_CONNECT_TIMEOUT_MS,
      idleTimeoutMs: 10_000,
      statementTimeoutMs: raw.AUTH_CLEANUP_DATABASE_STATEMENT_TIMEOUT_MS,
      healthTimeoutMs: 2_000,
    },
    batchSize: raw.AUTH_CLEANUP_BATCH_SIZE,
  };
}

/** Cópia dos arquivos: bucket principal (só leitura), destino em outro provedor e as chaves da cifra. */
export interface FileBackupConfig {
  source: PhotoStorageConfig;
  destination: PhotoStorageConfig;
  keys: MfaKeyRing;
}
export interface RecoveryConfig {
  database: RemoteMigrationConfig;
  storage: PhotoStorageConfig;
  destination: PhotoStorageConfig;
  keys: MfaKeyRing;
}

const fileBackupRawSchema = z.object({
  NODE_ENV: rawSchema.shape.NODE_ENV,
  R2_ENDPOINT: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_REGION: z.string().optional(),
  R2_TIMEOUT_MS: milliseconds("R2_TIMEOUT_MS", 1_000, 60_000, 60_000),
  FILE_BACKUP_ENDPOINT: z.string().optional(),
  FILE_BACKUP_BUCKET: z.string().optional(),
  FILE_BACKUP_ACCESS_KEY_ID: z.string().optional(),
  FILE_BACKUP_SECRET_ACCESS_KEY: z.string().optional(),
  FILE_BACKUP_REGION: z.string().optional(),
  FILE_BACKUP_TIMEOUT_MS: milliseconds("FILE_BACKUP_TIMEOUT_MS", 1_000, 60_000, 60_000),
  FILE_BACKUP_KEYS: z.string().optional(),
  FILE_BACKUP_KEY_VERSION: z.string().optional(),
});

function parseFileBackup(values: Record<string, string | undefined>, issues: string[]): FileBackupConfig | null {
  const parsed = fileBackupRawSchema.safeParse(values);
  if (!parsed.success) {
    issues.push(...parsed.error.issues.map((issue) => issue.message));
    return null;
  }
  const raw = parsed.data;
  const isProduction = raw.NODE_ENV === "production";
  const required = (storage: PhotoStorageConfig | null, found: string[], prefix: string) => {
    if (!storage && found.length === 0) found.push(`${prefix}ENDPOINT, ${prefix}BUCKET, ${prefix}ACCESS_KEY_ID e ${prefix}SECRET_ACCESS_KEY são obrigatórias.`);
    issues.push(...found);
  };
  const sourceIssues: string[] = [];
  const source = parsePhotoStorageConfig(raw, isProduction, sourceIssues);
  required(source, sourceIssues, "R2_");
  const destinationIssues: string[] = [];
  const destination = parsePhotoStorageConfig(
    {
      R2_ENDPOINT: raw.FILE_BACKUP_ENDPOINT, R2_BUCKET: raw.FILE_BACKUP_BUCKET, R2_ACCESS_KEY_ID: raw.FILE_BACKUP_ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: raw.FILE_BACKUP_SECRET_ACCESS_KEY, R2_REGION: raw.FILE_BACKUP_REGION, R2_TIMEOUT_MS: raw.FILE_BACKUP_TIMEOUT_MS,
    },
    isProduction,
    destinationIssues,
  );
  required(destination, destinationIssues.map((issue) => issue.replace(/\bR2_/g, "FILE_BACKUP_")), "FILE_BACKUP_");
  if (source && destination) {
    if (source.endpoint === destination.endpoint && source.bucket === destination.bucket) issues.push("FILE_BACKUP_BUCKET deve ser um bucket diferente do principal.");
    if (source.accessKeyId.reveal() === destination.accessKeyId.reveal()) issues.push("FILE_BACKUP_ACCESS_KEY_ID deve ser uma credencial diferente da do bucket principal.");
  }
  let keys: MfaKeyRing | null = null;
  if (raw.FILE_BACKUP_KEYS === undefined || raw.FILE_BACKUP_KEY_VERSION === undefined) issues.push("FILE_BACKUP_KEYS e FILE_BACKUP_KEY_VERSION são obrigatórias: a cópia sai sempre cifrada.");
  else keys = parseMfaKeyRing("FILE_BACKUP_KEYS", "FILE_BACKUP_KEY_VERSION", raw.FILE_BACKUP_KEYS, raw.FILE_BACKUP_KEY_VERSION, issues);
  return source && destination && keys ? { source, destination, keys } : null;
}

export function loadFileBackupConfig(source: Record<string, string | undefined>): FileBackupConfig {
  const { values, issues } = resolveSource(source, "fileBackup");
  const config = parseFileBackup(values, issues);
  if (issues.length > 0 || !config) throw new ConfigError(issues);
  return config;
}

/** Recuperação: o destino do banco é conferido como nas migrations remotas (TLS, host, porta e banco esperados). */
export function loadRecoveryConfig(source: Record<string, string | undefined>): RecoveryConfig {
  const { remote, values } = loadRemoteTarget(source, "recovery");
  const issues: string[] = [];
  const files = parseFileBackup(values, issues);
  if (issues.length > 0 || !files) throw new ConfigError(issues);
  return { database: remote, storage: files.source, destination: files.destination, keys: files.keys };
}

/** Resumo seguro para logs de inicialização: nunca inclui a URL do banco nem a lista de proxies. */
export function describeConfig(config: ApiConfig) {
  return {
    env: config.env,
    host: config.host,
    port: config.port,
    logLevel: config.logLevel,
    docsEnabled: config.docsEnabled,
    corsOrigins: config.corsOrigins.length,
    trustProxy: config.trustProxy === false ? "disabled" : `${config.trustProxy.length} range(s)`,
    trustRequestId: config.trustRequestId,
    timeouts: config.timeouts,
    rateLimit: config.rateLimit,
    version: config.version,
    databaseConfigured: config.database !== null,
    databaseTls: config.database?.tls ?? null,
    databasePoolMax: config.database?.poolMax ?? null,
    passwordHashing: config.passwordHashing,
    // Sem a lista de origens (como em corsOrigins): só a quantidade.
    session: {
      touchIntervalMs: config.session.touchIntervalMs,
      cookieSameSite: config.session.cookieSameSite,
      cookieSecure: config.session.cookieSecure,
      products: Object.fromEntries(
        AUTH_PRODUCTS.map((product) => {
          const profile = config.session.products[product];
          return [
            product,
            {
              cookieName: profile.cookieName,
              idleTimeoutMs: profile.idleTimeoutMs,
              absoluteTimeoutMs: profile.absoluteTimeoutMs,
              allowedOrigins: profile.allowedOrigins.length,
            },
          ];
        }),
      ),
    },
    // Só se a chave existe; nunca o valor nem o tamanho.
    login: {
      rateLimitHmacKey: config.login.rateLimitHmacKey ? "configured" : "ephemeral",
      emailMax: config.login.emailMax,
      ipMax: config.login.ipMax,
      windowMs: config.login.windowMs,
    },
    // Só presença, versão ativa e quantidade de versões; nunca chaves nem tamanhos.
    mfa: {
      encryptionKeys: config.mfa.encryptionKeys
        ? { activeVersion: config.mfa.encryptionKeys.activeVersion, versions: config.mfa.encryptionKeys.keys.size }
        : "absent",
      recoveryHmacKeys: config.mfa.recoveryHmacKeys
        ? { activeVersion: config.mfa.recoveryHmacKeys.activeVersion, versions: config.mfa.recoveryHmacKeys.keys.size }
        : "absent",
    },
  };
}
