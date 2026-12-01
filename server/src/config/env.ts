import { isIP } from "node:net";
import { z } from "zod";
import { Secret } from "./secret.ts";

/**
 * Configuração central da API.
 *
 * Único ponto do backend que conhece nomes de variáveis de ambiente. O
 * restante do código recebe um `ApiConfig` já validado. Mensagens de erro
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
 * Intenção de TLS para o futuro pool PostgreSQL. A conexão ainda não existe;
 * `unspecified` deixa a decisão para o provedor escolhido (ver .env.example).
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
    .enum(["true", "false", "1", "0"], {
      errorMap: () => ({ message: `${name} deve ser true, false, 1 ou 0.` }),
    })
    .transform((value) => value === "true" || value === "1");

const milliseconds = (name: string, min: number, max: number, fallback: number) =>
  z.coerce
    .number({ invalid_type_error: `${name} deve ser um número de milissegundos.` })
    .int(`${name} deve ser inteiro.`)
    .min(min, `${name} deve estar entre ${min} e ${max}.`)
    .max(max, `${name} deve estar entre ${min} e ${max}.`)
    .default(fallback);

const positiveInt = (name: string, min: number, max: number, fallback: number) =>
  z.coerce
    .number({ invalid_type_error: `${name} deve ser um número.` })
    .int(`${name} deve ser inteiro.`)
    .min(min, `${name} deve estar entre ${min} e ${max}.`)
    .max(max, `${name} deve estar entre ${min} e ${max}.`)
    .default(fallback);

const rawSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"], {
    errorMap: (issue) => ({
      message:
        issue.code === "invalid_type"
          ? "NODE_ENV é obrigatória (development, test ou production)."
          : "NODE_ENV deve ser development, test ou production.",
    }),
  }),
  API_HOST: z.string().min(1, "API_HOST não pode ser vazia.").default("127.0.0.1"),
  API_PORT: z.coerce
    .number({ invalid_type_error: "API_PORT deve ser um número." })
    .int("API_PORT deve ser inteiro.")
    .min(1, "API_PORT deve estar entre 1 e 65535.")
    .max(65535, "API_PORT deve estar entre 1 e 65535.")
    .default(3333),
  API_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"], {
      errorMap: () => ({
        message: "API_LOG_LEVEL deve ser fatal, error, warn, info, debug, trace ou silent.",
      }),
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
  API_SHUTDOWN_TIMEOUT_MS: milliseconds("API_SHUTDOWN_TIMEOUT_MS", 1_000, 60_000, 10_000),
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
  DATABASE_TLS: z
    .enum(["disable", "verify"], {
      errorMap: () => ({ message: "DATABASE_TLS deve ser disable ou verify." }),
    })
    .optional(),
  DATABASE_TLS_CA_FILE: z.string().optional(),
  DATABASE_POOL_MAX: positiveInt("DATABASE_POOL_MAX", 1, 100, 10),
  DATABASE_CONNECT_TIMEOUT_MS: milliseconds("DATABASE_CONNECT_TIMEOUT_MS", 500, 60_000, 5_000),
  DATABASE_IDLE_TIMEOUT_MS: milliseconds("DATABASE_IDLE_TIMEOUT_MS", 1_000, 600_000, 30_000),
  DATABASE_STATEMENT_TIMEOUT_MS: milliseconds("DATABASE_STATEMENT_TIMEOUT_MS", 100, 300_000, 15_000),
  DATABASE_HEALTH_TIMEOUT_MS: milliseconds("DATABASE_HEALTH_TIMEOUT_MS", 100, 30_000, 2_000),
});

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

/** Remove strings vazias: `FOO=` no ambiente equivale a não definida. */
function withoutEmptyValues(source: Record<string, string | undefined>) {
  return Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
}

export function loadConfig(source: Record<string, string | undefined>): ApiConfig {
  const parsed = rawSchema.safeParse(withoutEmptyValues(source));
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => issue.message));
  }

  const raw = parsed.data;
  const issues: string[] = [];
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
  if (raw.DATABASE_TLS_CA_FILE !== undefined && raw.DATABASE_TLS !== "verify") {
    issues.push("DATABASE_TLS_CA_FILE exige DATABASE_TLS=verify.");
  }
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
  };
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
  };
}
