/**
 * Política de sanitização de logs.
 *
 * Princípio: logs não serializam objetos arbitrários. Erros viram uma lista
 * fechada de campos; objetos são percorridos com limites de profundidade e
 * tamanho; chaves sensíveis são substituídas inteiras; strings passam por
 * máscaras (CPF, e-mail, tokens, SQL, credenciais em URL) e são truncadas.
 *
 * As máscaras são uma segunda barreira. A primeira é não logar dados de
 * usuário: corpos de requisição (`body`, `payload`) são sempre descartados.
 */

export const REDACTED = "[REDACTED]";

const MAX_STRING_LENGTH = 500;
const MAX_MESSAGE_LENGTH = 300;
const MAX_DEPTH = 4;
const MAX_KEYS = 50;
const MAX_ARRAY_ITEMS = 20;
const MAX_STACK_FRAMES = 10;

/** Chaves cujo valor nunca é logado, comparadas sem caixa nem separadores. */
const SENSITIVE_KEY_EXACT = new Set([
  "rg",
  "body",
  "payload",
  "rawbody",
  "query",
  "querystring",
  "detail",
  "sql",
  "parameters",
  "values",
  "where",
  "internalquery",
  "headers",
  "pass",
  // MFA (P1.5.2.1): código digitado. Exato, para não atingir chaves comuns como `code` (código de erro).
  "otp",
]);

/** Chaves sensíveis quando contêm um destes termos (ex.: `accessToken`, `user_email`). */
const SENSITIVE_KEY_FRAGMENTS = [
  "password",
  "passwd",
  "senha",
  "secret",
  "token",
  "authorization",
  "cookie",
  "apikey",
  "credential",
  "privatekey",
  "cpf",
  "cnpj",
  "document",
  "email",
  "phone",
  "telefone",
  "celular",
  "connectionstring",
  "databaseurl",
  // MFA (P1.5.2.1): segredo, URI, códigos e material cifrado. Termos específicos de propósito: `otp`
  // sozinho atingiria chaves comuns (`notPermitted`, `footprint`), por isso está na lista exata.
  "totp",
  "otpauth",
  "recoverycode",
  "mfacode",
  "mfasecret",
  "onetimepassword",
  "ciphertext",
];

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true;
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

const STRING_MASKS: ReadonlyArray<[RegExp, string]> = [
  // URI de cadastro do autenticador (contém o segredo TOTP): descartada inteira (P1.5.2.1).
  [/\botpauth:\/\/\S+/gi, REDACTED],
  // Código de recuperação do MFA no formato de exibição (XXXX-XXXX-XXXX, base32 de Crockford, maiúsculas).
  // Sem hífen colado antes ou depois: trechos internos de UUID (8-4-4-4-12) não são atingidos.
  [/(?<![0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}(?![0-9A-Za-z-])/g, REDACTED],
  // Credenciais embutidas em URL (postgres://usuario:senha@host).
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`],
  // JWT.
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g, REDACTED],
  // Cabeçalhos de autenticação.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
  // pares chave=valor sensíveis em texto livre.
  [
    /\b(password|passwd|senha|secret|token|access_token|refresh_token|accesstoken|refreshtoken|api_?key)\b\s*[=:]\s*("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    `$1=${REDACTED}`,
  ],
  // E-mail.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, REDACTED],
  // CPF e CNPJ formatados.
  [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, REDACTED],
  [/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, REDACTED],
  // Sequências numéricas longas (CPF/CNPJ/telefone/cartão sem formatação).
  [/\d{11,}/g, REDACTED],
  // Tokens opacos longos (chaves, hashes, segredos).
  [/\b[A-Za-z0-9_-]{32,}\b/g, REDACTED],
];

/** Detecta SQL em texto livre e descarta a partir do primeiro comando. */
const SQL_PATTERN =
  /\b(select|insert\s+into|update|delete\s+from|merge\s+into|with\s+\w+\s+as|copy|truncate|alter\s+table|create\s+table|drop\s+table)\b[\s\S]*/i;
const SQL_CONTEXT_PATTERN = /\b(from|into|set|where|values|table|returning)\b/i;

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
}

export function scrubString(value: string, max = MAX_STRING_LENGTH): string {
  let result = value;
  const sql = result.match(SQL_PATTERN);
  if (sql && SQL_CONTEXT_PATTERN.test(sql[0].slice(sql[1]?.length ?? 0))) {
    result = `${result.slice(0, sql.index)}[SQL REDACTED]`;
  }
  for (const [pattern, replacement] of STRING_MASKS) {
    result = result.replace(pattern, replacement);
  }
  return truncate(result, max);
}

const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,64}$/;

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && IDENTIFIER.test(value) ? value : undefined;
}

export interface SerializedError {
  type: string;
  message: string;
  code?: string;
  statusCode?: number;
  stack?: string;
  cause?: SerializedError;
}

function isErrorLike(value: unknown): value is { message?: unknown; name?: unknown; stack?: unknown } {
  return value instanceof Error || (typeof value === "object" && value !== null && "message" in value);
}

/** Só as linhas de frame (`    at ...`): a 1ª linha da stack repete a mensagem crua. */
function framesOnly(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const frames = stack
    .split("\n")
    .filter((line) => /^\s+at\s/.test(line))
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => scrubString(line.trimEnd(), 300));
  return frames.length > 0 ? frames.join("\n") : undefined;
}

/**
 * Serializador de erro com lista fechada de campos. Propriedades extras
 * (`detail`, `query`, `parameters`, `where`, corpos, cabeçalhos...) nunca saem.
 */
export function serializeError(error: unknown, depth = 0): SerializedError {
  if (!isErrorLike(error)) {
    return { type: typeof error, message: "[non-error value thrown]" };
  }
  const record = error as Record<string, unknown>;
  const serialized: SerializedError = {
    type:
      safeIdentifier(record.type) ??
      safeIdentifier(record.name) ??
      safeIdentifier((error as object).constructor?.name) ??
      "Error",
    message: typeof record.message === "string" ? scrubString(record.message, MAX_MESSAGE_LENGTH) : "",
  };
  const code = safeIdentifier(record.code);
  if (code) serialized.code = code;
  if (typeof record.statusCode === "number" && Number.isInteger(record.statusCode)) {
    serialized.statusCode = record.statusCode;
  }
  const stack = framesOnly(record.stack);
  if (stack) serialized.stack = stack;
  if (depth < 2 && record.cause !== undefined) {
    serialized.cause = serializeError(record.cause, depth + 1);
  }
  return serialized;
}

/** Percorre qualquer valor aplicando a política. Nunca lança. */
export function sanitizeValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case "string":
      return scrubString(value);
    case "number":
    case "boolean":
      return value;
    case "bigint":
      return value.toString();
    case "symbol":
    case "function":
      return `[${typeof value}]`;
  }

  const object = value as object;
  if (object instanceof Error) return serializeError(object);
  if (object instanceof Date) return Number.isNaN(object.getTime()) ? "[invalid date]" : object.toISOString();
  if (ArrayBuffer.isView(object) || object instanceof ArrayBuffer) return "[binary]";
  if (seen.has(object)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[depth limit]";
  seen.add(object);

  if (Array.isArray(object)) {
    const items = object.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, depth + 1, seen));
    if (object.length > MAX_ARRAY_ITEMS) items.push(`[+${object.length - MAX_ARRAY_ITEMS} items]`);
    return items;
  }

  const output: Record<string, unknown> = {};
  const keys = Object.keys(object);
  for (const key of keys.slice(0, MAX_KEYS)) {
    output[key] = isSensitiveKey(key)
      ? REDACTED
      : sanitizeValue((object as Record<string, unknown>)[key], depth + 1, seen);
  }
  if (keys.length > MAX_KEYS) output["[truncated]"] = `${keys.length - MAX_KEYS} keys`;
  return output;
}

/**
 * Chaves do objeto de log entregues intactas aos serializadores do pino, que
 * já aplicam lista fechada (`req` → método/caminho, `res` → status).
 */
const SERIALIZER_KEYS = new Set(["req", "res"]);

/** Sanitiza o primeiro argumento (objeto) de uma chamada de log. */
export function sanitizeLogObject(value: unknown): unknown {
  if (value instanceof Error) return { err: serializeError(value) };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return sanitizeValue(value);

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SERIALIZER_KEYS.has(key) && typeof entry === "object" && entry !== null) {
      output[key] = entry;
    } else if (key === "err" || key === "error") {
      output[key] = serializeError(entry);
    } else {
      output[key] = isSensitiveKey(key) ? REDACTED : sanitizeValue(entry, 1);
    }
  }
  return output;
}
