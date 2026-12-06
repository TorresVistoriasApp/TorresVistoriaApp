import type { FastifyReply } from "fastify";
import type { SessionConfig, SessionSameSite } from "../../../config/env.ts";
import type { Secret } from "../../../config/secret.ts";
import type { AuthProduct } from "../products.ts";
import { isWellFormedSessionToken } from "../session/session-token.ts";

/**
 * Cookie de sessão, com código próprio (sem biblioteca e sem assinatura: o
 * token de 256 bits é validado pelo hash no servidor).
 *
 * Escrita: `<nome>=<token>; Path=/; HttpOnly; SameSite=<…>[; Secure]`.
 * Sem `Domain` (cookie só do host) e sem `Max-Age`/`Expires` (cookie de
 * sessão do navegador). Em production o nome tem `__Host-`, que o navegador
 * só aceita com `Secure`, `Path=/` e sem `Domain`.
 *
 * Leitura: só o nome configurado do produto, comparação exata; o mesmo nome
 * repetido é recusado (possível injeção por outro caminho/subdomínio); valor
 * fora do formato do token é recusado.
 */

export interface SessionCookieProfile {
  name: string;
  secure: boolean;
  sameSite: SessionSameSite;
}

export type SessionCookieRead =
  | { status: "absent" }
  | { status: "duplicate" }
  | { status: "malformed" }
  | { status: "present"; token: string };

const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const SAME_SITE_ATTRIBUTE: Record<SessionSameSite, string> = { lax: "Lax", strict: "Strict", none: "None" };

export function isValidCookieName(name: string): boolean {
  return COOKIE_NAME_PATTERN.test(name);
}

export function sessionCookieProfile(config: SessionConfig, product: AuthProduct): SessionCookieProfile {
  return {
    name: config.products[product].cookieName,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
  };
}

function assertProfile(profile: SessionCookieProfile): void {
  if (!isValidCookieName(profile.name)) throw new TypeError("Nome de cookie inválido.");
  if (/^__(Host|Secure)-/i.test(profile.name) && !profile.secure) {
    throw new TypeError("Cookie com prefixo __Host-/__Secure- exige Secure.");
  }
  if (profile.sameSite === "none" && !profile.secure) throw new TypeError("SameSite=None exige Secure.");
}

function attributes(profile: SessionCookieProfile): string {
  return `Path=/; HttpOnly; SameSite=${SAME_SITE_ATTRIBUTE[profile.sameSite]}${profile.secure ? "; Secure" : ""}`;
}

/**
 * Procura UM cookie pelo nome exato no cabeçalho `Cookie` (o Node já junta
 * cabeçalhos repetidos com "; "). Pares sem `=` são ignorados; nomes são
 * comparados com distinção de caixa, como no navegador.
 */
export function readSessionCookie(header: string | string[] | undefined, name: string): SessionCookieRead {
  const text = Array.isArray(header) ? header.join("; ") : header;
  if (!text) return { status: "absent" };

  let found: string | undefined;
  let count = 0;
  for (const pair of text.split(";")) {
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() !== name) continue;
    count += 1;
    found = pair.slice(separator + 1).trim();
  }
  if (count === 0) return { status: "absent" };
  if (count > 1) return { status: "duplicate" };
  return isWellFormedSessionToken(found) ? { status: "present", token: found } : { status: "malformed" };
}

export function serializeSessionCookie(profile: SessionCookieProfile, token: Secret<string>): string {
  assertProfile(profile);
  const value = token.reveal();
  if (!isWellFormedSessionToken(value)) throw new TypeError("Token de sessão malformado.");
  return `${profile.name}=${value}; ${attributes(profile)}`;
}

/** Mesmos atributos do cookie original, valor vazio e expiração imediata. */
export function serializeExpiredSessionCookie(profile: SessionCookieProfile): string {
  assertProfile(profile);
  return `${profile.name}=; ${attributes(profile)}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/** O Fastify acumula `set-cookie` repetidos em lista; cookies de outros produtos são preservados. */
export function setSessionCookie(reply: FastifyReply, profile: SessionCookieProfile, token: Secret<string>): void {
  reply.header("set-cookie", serializeSessionCookie(profile, token));
}

export function clearSessionCookie(reply: FastifyReply, profile: SessionCookieProfile): void {
  reply.header("set-cookie", serializeExpiredSessionCookie(profile));
}
