/**
 * Porta da autenticação Torres usada pelo controlador (P1.4.3.4b).
 *
 * `core` não importa `src/infra`. Esta porta descreve, de forma ESTRUTURAL e
 * mínima, só o que o controlador consome do cliente real
 * (`createTorresAuthApi()` em `src/infra/torres-api/auth-api.ts`). Um teste de
 * compatibilidade (tests/unit/core/auth/torres/torres-auth-isolation.test.ts)
 * garante que o cliente real satisfaz esta porta: se o contrato mudar lá, o
 * typecheck dos testes acusa aqui.
 *
 * Campos e semântica são os do backend (P1.4.1/P1.4.3.x). Nada é inventado.
 */

import type { UserRole } from "@/core/rbac/roles";

/** `GET /session` autenticado (mesmo formato do `sessionViewSchema` do backend). */
export interface TorresSessionView {
  authenticated: true;
  principalType: "PLATFORM_ADMIN" | "TENANT_MEMBER";
  activeTenantId: string | null;
  role: UserRole | null;
  tenantSelectionRequired: boolean;
  mfaVerified: boolean;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
}

export type TorresSessionResponse = TorresSessionView | { authenticated: false };

/** Resposta de `PUT /session/active-tenant`: não traz o papel. */
export interface TorresTenantSwitchResult {
  activeTenantId: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
}

export interface TorresRequestOptions {
  signal?: AbortSignal;
}

/** Credenciais de `POST /auth/login` (exatamente os dois campos do contrato). */
export interface TorresLoginInput {
  email: string;
  password: string;
}

/** Senha aceita, falta o segundo fator: NENHUMA sessão foi criada. O desafio vai num cookie `HttpOnly`. */
export interface TorresMfaRequired {
  authenticated: false;
  mfaRequired: true;
  mfaExpiresAt: string;
}

/** Segundo fator: código do autenticador ou código de recuperação (exatamente um por requisição). */
export interface TorresMfaProof {
  type: "totp" | "recovery_code";
  code: string;
}

/** O que o controlador precisa do cliente da Torres API. */
export interface TorresAuthPort {
  /**
   * Cria a sessão (o backend emite o cookie). Resolve com a visão da sessão;
   * o controlador a trata só como confirmação e publica o estado a partir de
   * `getSession()`. Conta com MFA: `TorresMfaRequired`, sem sessão.
   */
  login(input: TorresLoginInput, options?: TorresRequestOptions): Promise<TorresSessionView | TorresMfaRequired>;
  /** Conclui o login de conta com MFA (a conta vem do desafio no cookie). Cria a sessão. */
  verifyMfa(proof: TorresMfaProof, options?: TorresRequestOptions): Promise<TorresSessionView>;
  getSession(options?: TorresRequestOptions): Promise<TorresSessionResponse>;
  switchTenant(tenantId: string, options?: TorresRequestOptions): Promise<TorresTenantSwitchResult>;
  /** Resolve SOMENTE com a confirmação do servidor (204). */
  logout(options?: TorresRequestOptions): Promise<void>;
}

/** Tipos de erro do cliente (`TorresApiError.kind`), lidos de forma estrutural. */
export const TORRES_ERROR_KINDS = [
  "validation",
  "unauthorized",
  "forbidden",
  "not_found",
  "rate_limited",
  "unavailable",
  "session_changed",
  "server",
  "http",
  "network",
  "aborted",
  "invalid_response",
] as const;
export type TorresErrorKind = (typeof TORRES_ERROR_KINDS)[number];

/** `kind` de um erro lançado pela porta; `"unknown"` para qualquer outra coisa. */
export function torresErrorKind(error: unknown): TorresErrorKind | "unknown" {
  if (error === null || typeof error !== "object" || !("kind" in error)) return "unknown";
  const kind = (error as { kind: unknown }).kind;
  return typeof kind === "string" && (TORRES_ERROR_KINDS as readonly string[]).includes(kind) ? (kind as TorresErrorKind) : "unknown";
}
