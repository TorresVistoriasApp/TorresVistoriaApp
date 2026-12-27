import type { FastifyReply } from "fastify";
import type { SessionConfig } from "../../../config/env.ts";
import type { Secret } from "../../../config/secret.ts";
import type { AuthProduct } from "../products.ts";
import { isWellFormedSessionToken } from "../session/session-token.ts";
import { readSessionCookie, type SessionCookieRead } from "./session-cookie.ts";

/**
 * Cookie do desafio de MFA do login (P1.5.2.4).
 *
 * O token do desafio (opaco, 256 bits; no banco só o SHA-256) vai SÓ neste cookie, nunca no corpo: o
 * JavaScript da página não o lê (HttpOnly) e ele só é enviado à rota de verificação (Path restrito).
 * `SameSite=Strict` sempre (a verificação é sempre na mesma origem); `Secure` conforme a configuração das
 * sessões; `Max-Age` = prazo do desafio. Não é cookie de sessão: não autentica nada sozinho.
 */

export const MFA_CHALLENGE_COOKIE_PATH = "/api/v1/vistoria/auth/mfa";
/** Desafio de CADASTRO por autorização de bootstrap: cookie próprio, enviado só às rotas do primeiro acesso. */
export const MFA_BOOTSTRAP_COOKIE_PATH = "/api/v1/vistoria/auth/mfa/bootstrap";

export interface MfaChallengeCookieProfile {
  name: string;
  path: string;
  secure: boolean;
}

export function mfaChallengeCookieProfile(config: SessionConfig, product: AuthProduct): MfaChallengeCookieProfile {
  return { name: `torres_${product}_mfa`, path: MFA_CHALLENGE_COOKIE_PATH, secure: config.cookieSecure };
}

export function mfaBootstrapCookieProfile(config: SessionConfig, product: AuthProduct): MfaChallengeCookieProfile {
  return { name: `torres_${product}_mfa_bootstrap`, path: MFA_BOOTSTRAP_COOKIE_PATH, secure: config.cookieSecure };
}

const attributes = (profile: MfaChallengeCookieProfile) => `Path=${profile.path}; HttpOnly; SameSite=Strict${profile.secure ? "; Secure" : ""}`;

export function serializeMfaChallengeCookie(profile: MfaChallengeCookieProfile, token: Secret<string>, maxAgeSeconds: number): string {
  const value = token.reveal();
  if (!isWellFormedSessionToken(value)) throw new TypeError("Token de desafio malformado.");
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > 300) throw new RangeError("Prazo do cookie de desafio inválido.");
  return `${profile.name}=${value}; ${attributes(profile)}; Max-Age=${maxAgeSeconds}`;
}

export function serializeExpiredMfaChallengeCookie(profile: MfaChallengeCookieProfile): string {
  return `${profile.name}=; ${attributes(profile)}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export function readMfaChallengeCookie(header: string | string[] | undefined, profile: MfaChallengeCookieProfile): SessionCookieRead {
  return readSessionCookie(header, profile.name);
}

export function setMfaChallengeCookie(reply: FastifyReply, profile: MfaChallengeCookieProfile, token: Secret<string>, expiresAt: Date): void {
  const seconds = Math.min(300, Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000)));
  reply.header("set-cookie", serializeMfaChallengeCookie(profile, token, seconds));
}

export function clearMfaChallengeCookie(reply: FastifyReply, profile: MfaChallengeCookieProfile): void {
  reply.header("set-cookie", serializeExpiredMfaChallengeCookie(profile));
}
