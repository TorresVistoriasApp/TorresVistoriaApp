import { z } from "zod";
import { createTorresApiClient, type TorresApiClient } from "@/infra/torres-api/http-client";

/**
 * Serviço de autenticação da API própria — produto Torres Vistoria (P1.4.2).
 *
 * Contratos (confirmados em server/src/modules/auth/login/auth.routes.ts, P1.4.1):
 * - POST /api/v1/vistoria/auth/login   corpo `{ email, password }` (nenhum outro
 *   campo) → 200 estado da sessão + cookie; 401 `INVALID_CREDENTIALS` para
 *   QUALQUER falha de credencial; 400; 403 (CSRF); 429 com `Retry-After`; 503.
 * - POST /api/v1/vistoria/auth/logout  corpo `{}` → 204 SEMPRE (idempotente).
 * - GET  /api/v1/vistoria/session      → 200 `{ authenticated: false }` ou o estado.
 *
 * Não há refresh no frontend: a renovação por inatividade é feita pelo backend
 * a cada requisição autenticada. Ainda não substitui o Supabase nas telas:
 * nada aqui é chamado pelo fluxo atual (P1.4.3).
 */

export const VISTORIA_LOGIN_PATH = "/vistoria/auth/login";
export const VISTORIA_LOGOUT_PATH = "/vistoria/auth/logout";
export const VISTORIA_SESSION_PATH = "/vistoria/session";

const TENANT_ROLES = ["SUPER_ADMIN", "INSPECTOR"] as const;

/** Mesmo formato do `sessionViewSchema` do backend; campos desconhecidos são descartados. */
const authenticatedSessionSchema = z.object({
  authenticated: z.literal(true),
  principalType: z.enum(["PLATFORM_ADMIN", "TENANT_MEMBER"]),
  // Mesmo critério do format "uuid" do backend (8-4-4-4-12 hexadecimal, sem exigir versão).
  activeTenantId: z.guid().nullable(),
  role: z.enum(TENANT_ROLES).nullable(),
  tenantSelectionRequired: z.boolean(),
  mfaVerified: z.boolean(),
  idleExpiresAt: z.iso.datetime({ offset: true }),
  absoluteExpiresAt: z.iso.datetime({ offset: true }),
});

const unauthenticatedSessionSchema = z.object({ authenticated: z.literal(false) });

export const torresSessionSchema = z.discriminatedUnion("authenticated", [authenticatedSessionSchema, unauthenticatedSessionSchema]);

export type TorresAuthenticatedSession = z.infer<typeof authenticatedSessionSchema>;
export type TorresSession = z.infer<typeof torresSessionSchema>;
export type TorresTenantRole = (typeof TENANT_ROLES)[number];

export interface TorresLoginInput {
  email: string;
  password: string;
}

export interface TorresAuthApi {
  /**
   * Cria a sessão (cookie definido pelo backend). Lança `TorresApiError`:
   * `unauthorized` (credenciais inválidas, sem distinguir o motivo),
   * `rate_limited` (com `retryAfterSeconds`), `unavailable`, `forbidden`, `network`...
   */
  login(input: TorresLoginInput, options?: { signal?: AbortSignal }): Promise<TorresAuthenticatedSession>;
  /**
   * Encerra a sessão atual. Resolve SOMENTE com a confirmação do backend (204).
   * Falha de rede ou erro HTTP → lança: o chamador não deve considerar a
   * sessão encerrada nesses casos.
   */
  logout(options?: { signal?: AbortSignal }): Promise<void>;
  /** Estado da sessão atual (`authenticated: false` não é erro). */
  getSession(options?: { signal?: AbortSignal }): Promise<TorresSession>;
}

const parseSession = (body: unknown): TorresSession => torresSessionSchema.parse(body);
const parseAuthenticated = (body: unknown): TorresAuthenticatedSession => authenticatedSessionSchema.parse(body);

export function createTorresAuthApi(client: TorresApiClient = createTorresApiClient()): TorresAuthApi {
  return {
    async login(input, options = {}) {
      if (typeof input?.email !== "string" || typeof input.password !== "string") {
        throw new TypeError("login exige email e password como texto.");
      }
      // Exatamente os dois campos do contrato (o backend recusa qualquer outro).
      return client.request("POST", VISTORIA_LOGIN_PATH, {
        body: { email: input.email, password: input.password },
        parse: parseAuthenticated,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async logout(options = {}) {
      await client.request("POST", VISTORIA_LOGOUT_PATH, {
        body: {},
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async getSession(options = {}) {
      return client.request("GET", VISTORIA_SESSION_PATH, {
        parse: parseSession,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },
  };
}
