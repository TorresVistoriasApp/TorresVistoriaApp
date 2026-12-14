import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { Secret } from "../../../config/secret.ts";

/**
 * Identificadores de e-mail e IP para limites de tentativa e auditoria (P1.4.1).
 *
 * Nunca se grava e-mail ou IP em claro, nem hash simples (um SHA-256 de e-mail
 * se reverte por dicionário): sempre HMAC-SHA-256 com a chave
 * `AUTH_RATE_LIMIT_HMAC_KEY`.
 *
 * Separação de finalidade: a chave mestra nunca é usada diretamente. Cada
 * finalidade usa uma subchave própria derivada por HKDF-SHA-256 (rótulo
 * distinto em `info`). Assim o mesmo valor produz identificadores diferentes
 * e não correlacionáveis entre finalidades: o identificador de um e-mail
 * nunca coincide com o de um IP, e o `ip_hash` da auditoria não coincide com
 * a chave do contador por IP.
 */

export const ATTEMPT_KEY_PURPOSES = ["login_email", "login_ip", "audit_ip", "mfa_account", "mfa_ip", "audit_user_agent"] as const;
export type AttemptKeyPurpose = (typeof ATTEMPT_KEY_PURPOSES)[number];

const HKDF_INFO_PREFIX = "torres-api/auth-rate-limit/v1/";

export interface AttemptKeys {
  /** `key_hash` do escopo `login_email` (e-mail JÁ normalizado). */
  loginEmail(normalizedEmail: string): Buffer;
  /** `key_hash` do escopo `login_ip` (IP normalizado; IPv6 agrupado em /64). */
  loginIp(ip: string | undefined): Buffer;
  /** `ip_hash` de `iam.auth_events`. */
  auditIp(ip: string | undefined): Buffer;
  /** `key_hash` do escopo `mfa_account` (P1.5.2.3): id da conta (UUID, em minúsculas). */
  mfaAccount(accountId: string): Buffer;
  /** `key_hash` do escopo `mfa_ip` (P1.5.2.3): mesmo critério de IP do login, subchave própria. */
  mfaIp(ip: string | undefined): Buffer;
  /** `user_agent_hash` do desafio de MFA (P1.5.2.4, D10: só auditoria). Ausente ou vazio → `null`. */
  auditUserAgent(userAgent: string | undefined): Buffer | null;
}

function deriveSubkey(master: Buffer, purpose: AttemptKeyPurpose): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), `${HKDF_INFO_PREFIX}${purpose}`, 32));
}

export function createAttemptKeys(masterKey: Secret<Buffer>): AttemptKeys {
  const master = masterKey.reveal();
  if (!Buffer.isBuffer(master) || master.length < 32) throw new RangeError("Chave HMAC de tentativas precisa de ao menos 32 bytes.");
  const subkeys = Object.fromEntries(ATTEMPT_KEY_PURPOSES.map((purpose) => [purpose, deriveSubkey(master, purpose)])) as Record<
    AttemptKeyPurpose,
    Buffer
  >;
  const mac = (purpose: AttemptKeyPurpose, value: string) => createHmac("sha256", subkeys[purpose]).update(value, "utf8").digest();

  return {
    loginEmail: (normalizedEmail) => mac("login_email", normalizedEmail),
    loginIp: (ip) => mac("login_ip", normalizeClientIp(ip)),
    auditIp: (ip) => mac("audit_ip", normalizeClientIp(ip)),
    mfaAccount: (accountId) => mac("mfa_account", String(accountId).toLowerCase()),
    mfaIp: (ip) => mac("mfa_ip", normalizeClientIp(ip)),
    auditUserAgent: (userAgent) =>
      typeof userAgent === "string" && userAgent.trim() !== "" ? mac("audit_user_agent", userAgent.trim().slice(0, 512)) : null,
  };
}

/** Chave aleatória de processo: só fora de production, quando a variável não foi informada. */
export function ephemeralAttemptKey(): Secret<Buffer> {
  return new Secret(randomBytes(32));
}

/** Expande um IPv6 (sem zona) em 8 grupos de 16 bits; `null` se inválido. */
function ipv6Groups(address: string): number[] | null {
  let text = address;
  // IPv4 embutido no final (ex.: ::ffff:192.0.2.1) vira dois grupos.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (isIPv4(tail)) {
    const [a, b, c, d] = tail.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16)));
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...rest];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

/**
 * IP do cliente como chave de contagem (mesmo critério do limite geral):
 * IPv4 como está; IPv4 mapeado em IPv6 vira IPv4; IPv6 agrupado no prefixo
 * /64 (um cliente controla, em geral, uma /64 inteira). Valor ausente ou
 * inválido cai num balde único (`unknown`), nunca num identificador vazio.
 */
export function normalizeClientIp(ip: string | undefined): string {
  if (!ip) return "unknown";
  const address = ip.trim().split("%")[0] ?? "";
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return "unknown";
  const groups = ipv6Groups(address.toLowerCase());
  if (!groups) return "unknown";
  const isMappedV4 = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isMappedV4) {
    const [high, low] = [groups[6] ?? 0, groups[7] ?? 0];
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}
