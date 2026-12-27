import { z } from "zod";
import { createTorresApiClient, type TorresApiClient } from "@/infra/torres-api/http-client";

/**
 * Serviço de autenticação da API própria — produto Torres Vistoria (P1.4.2).
 *
 * Contratos (confirmados em server/src/modules/auth/login/auth.routes.ts, P1.4.1):
 * - POST /api/v1/vistoria/auth/login   corpo `{ email, password }` (nenhum outro
 *   campo) → 200 estado da sessão + cookie; 401 `INVALID_CREDENTIALS` para
 *   QUALQUER falha de credencial; 400; 403 (CSRF); 429 com `Retry-After`; 503.
 *   Conta com MFA: 200 `{ authenticated: false, mfaRequired: true, mfaExpiresAt }`,
 *   sem sessão, e o desafio num cookie `HttpOnly`.
 * - POST /api/v1/vistoria/auth/mfa/verify (P1.5.2.4) corpo `{ code }` OU
 *   `{ recoveryCode }` → 200 estado da sessão + cookie; 401 `MFA_INVALID` igual para
 *   código errado, desafio expirado, ausente ou esgotado; 429; 503.
 * - POST /api/v1/vistoria/auth/mfa/bootstrap corpo `{ email, password, bootstrapCode }` →
 *   200 `{ enrollment }` com o segredo do autenticador, exibido uma única vez; 401
 *   `MFA_BOOTSTRAP_INVALID` para QUALQUER recusa; 429; 503. O desafio vem num cookie `HttpOnly`.
 * - POST /api/v1/vistoria/auth/mfa/bootstrap/confirm corpo `{ code }` → 200
 *   `{ recoveryCodes }`, uma única vez e SEM sessão; 401 `MFA_INVALID` para qualquer recusa; 429; 503.
 * - POST /api/v1/vistoria/session/mfa/elevation (P1.5.2.5.3), mesmo corpo → 200
 *   `{ elevation: { expiresAt, recoveryCodesRemaining } }`; 403 `MFA_INVALID`; 401; 429; 503.
 * - POST /api/v1/vistoria/auth/logout  corpo `{}` → 204 SEMPRE (idempotente).
 * - GET  /api/v1/vistoria/session      → 200 `{ authenticated: false }` ou o estado.
 * - GET  /api/v1/vistoria/session/tenants (P1.4.3.1/P1.4.3.2) → 200
 *   `{ tenants: [{ tenantId, role, displayName }] }`; 401 sem sessão válida.
 * - PUT  /api/v1/vistoria/session/active-tenant (P1.4.3.3) corpo `{ tenantId }` →
 *   200 `{ session: { activeTenantId, idleExpiresAt, absoluteExpiresAt } }` + novo
 *   cookie; 404 `TENANT_NOT_SELECTABLE` para qualquer empresa não selecionável.
 * - GET  /api/v1/vistoria/session/identity (P1.5.3.1) → 200
 *   `{ session: { id }, account: { id, email, name }, tenant: { id, displayName, role } | null }`;
 *   401 sem sessão ou sem identidade válida. `name` é `null` (o banco não guarda nome).
 *
 * Não há refresh no frontend: a renovação por inatividade é feita pelo backend
 * a cada requisição autenticada. Ainda não substitui o Supabase nas telas:
 * nada aqui é chamado pelo fluxo atual (P1.4.3).
 */

export const VISTORIA_LOGIN_PATH = "/vistoria/auth/login";
export const VISTORIA_LOGOUT_PATH = "/vistoria/auth/logout";
/** P1.5.2.4: segundo fator do login. */
export const VISTORIA_MFA_VERIFY_PATH = "/vistoria/auth/mfa/verify";
/** P1.5.2.5.3: segundo fator recente da sessão atual. */
export const VISTORIA_MFA_ELEVATION_PATH = "/vistoria/session/mfa/elevation";
/** Primeiro acesso administrativo: cadastro do segundo fator com senha e código de autorização. */
export const VISTORIA_MFA_BOOTSTRAP_PATH = "/vistoria/auth/mfa/bootstrap";
export const VISTORIA_MFA_BOOTSTRAP_CONFIRM_PATH = "/vistoria/auth/mfa/bootstrap/confirm";
export const VISTORIA_SESSION_PATH = "/vistoria/session";
/** P1.4.3.2: empresas que a sessão pode selecionar (lista decidida só pelo backend, a partir da sessão). */
export const VISTORIA_SESSION_TENANTS_PATH = "/vistoria/session/tenants";
/** P1.4.3.3: troca da empresa ativa (gira o token da sessão; o backend emite o novo cookie). */
export const VISTORIA_SESSION_ACTIVE_TENANT_PATH = "/vistoria/session/active-tenant";
/** P1.5.3.1: conta autenticada e empresa ativa (dados de exibição). */
export const VISTORIA_SESSION_IDENTITY_PATH = "/vistoria/session/identity";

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

/**
 * Empresa selecionável (P1.4.3.2), mesmo formato do `selectableTenantSchema`
 * do backend (P1.4.3.1). `displayName` é OBRIGATÓRIO e anulável: `null` quando
 * a empresa ainda não tem nome; se o campo faltar, a resposta está fora do
 * contrato. Os limites espelham a restrição do banco (1 a 200 caracteres).
 */
const selectableTenantSchema = z.object({
  // Mesmo critério do format "uuid" do backend (já usado em activeTenantId).
  tenantId: z.guid(),
  role: z.enum(TENANT_ROLES),
  displayName: z.string().min(1).max(200).nullable(),
});

/** Lista de empresas da sessão; a mesma empresa nunca aparece duas vezes. */
export const torresTenantListSchema = z
  .object({ tenants: z.array(selectableTenantSchema) })
  .refine(({ tenants }) => new Set(tenants.map((tenant) => tenant.tenantId)).size === tenants.length, {
    message: "Empresa repetida na lista.",
  });

export type TorresSelectableTenant = z.infer<typeof selectableTenantSchema>;
export type TorresTenantList = z.infer<typeof torresTenantListSchema>;

/**
 * Resposta da troca de empresa (P1.4.3.3), mesmo formato do `switchResponseSchema`
 * do backend: só a nova sessão, sem token, papel ou identificadores internos.
 */
const activeTenantSwitchResponseSchema = z.object({
  session: z.object({
    activeTenantId: z.guid(),
    idleExpiresAt: z.iso.datetime({ offset: true }),
    absoluteExpiresAt: z.iso.datetime({ offset: true }),
  }),
});

/** P1.5.3.1: mesmo formato do `identityResponseSchema` do backend. */
export const torresIdentitySchema = z.object({
  /** Id público da sessão: novo a cada login e a cada troca de empresa. Não é o token. */
  session: z.object({ id: z.guid() }),
  account: z.object({
    id: z.guid(),
    email: z.string().min(1).max(320),
    name: z.string().min(1).max(200).nullable(),
  }),
  tenant: z
    .object({ id: z.guid(), displayName: z.string().min(1).max(200).nullable(), role: z.enum(TENANT_ROLES) })
    .nullable(),
});
export type TorresIdentity = z.infer<typeof torresIdentitySchema>;

/** Validação do `tenantId` antes da requisição: mesmo critério do format "uuid" do backend. */
const tenantIdSchema = z.guid();

export interface TorresActiveTenantSwitch {
  activeTenantId: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
}

export type TorresAuthenticatedSession = z.infer<typeof authenticatedSessionSchema>;
export type TorresSession = z.infer<typeof torresSessionSchema>;
export type TorresTenantRole = (typeof TENANT_ROLES)[number];

export interface TorresLoginInput {
  email: string;
  password: string;
}

/** Segundo fator: exatamente um código por requisição. */
export interface TorresMfaProof {
  type: "totp" | "recovery_code";
  code: string;
}

/** Senha aceita, falta o segundo fator: nenhuma sessão foi criada. */
export type TorresMfaRequired = z.infer<typeof mfaRequiredSchema>;

export interface TorresMfaElevation {
  expiresAt: string;
  /** `null` quando a prova foi o autenticador. */
  recoveryCodesRemaining: number | null;
}

export interface TorresMfaBootstrapInput {
  email: string;
  password: string;
  /** Código de autorização entregue por outro administrador ou pelo responsável pela instalação. */
  bootstrapCode: string;
}

/** Segredo do autenticador: só em memória, enquanto a tela do cadastro estiver aberta. */
export type TorresMfaEnrollment = z.infer<typeof enrollmentSchema>;

/** Primeiro acesso administrativo. Nenhuma das operações cria sessão. */
export interface TorresMfaBootstrapApi {
  /** `unauthorized` não distingue conta, senha, MFA já ativo ou qualquer problema do código. */
  startMfaBootstrap(input: TorresMfaBootstrapInput, options?: { signal?: AbortSignal }): Promise<TorresMfaEnrollment>;
  /** Ativa o autenticador e devolve os códigos de recuperação, uma única vez. */
  confirmMfaBootstrap(code: string, options?: { signal?: AbortSignal }): Promise<readonly string[]>;
}

export interface TorresAuthApi {
  /**
   * Cria a sessão (cookie definido pelo backend). Lança `TorresApiError`:
   * `unauthorized` (credenciais inválidas, sem distinguir o motivo),
   * `rate_limited` (com `retryAfterSeconds`), `unavailable`, `forbidden`, `network`...
   */
  login(input: TorresLoginInput, options?: { signal?: AbortSignal }): Promise<TorresAuthenticatedSession | TorresMfaRequired>;
  /** Conclui o login com o segundo fator e cria a sessão. `unauthorized` não distingue código errado de desafio encerrado. */
  verifyMfa(proof: TorresMfaProof, options?: { signal?: AbortSignal }): Promise<TorresAuthenticatedSession>;
  /**
   * Segundo fator recente da sessão DESTA aba, que precisa estar aberta: resposta de
   * sessão anterior é descartada (`session_changed`). Código recusado: `forbidden` (`MFA_INVALID`).
   */
  elevateMfa(proof: TorresMfaProof, options?: { signal?: AbortSignal }): Promise<TorresMfaElevation>;
  /**
   * Encerra a sessão atual. Resolve SOMENTE com a confirmação do backend (204).
   * Falha de rede ou erro HTTP → lança: o chamador não deve considerar a
   * sessão encerrada nesses casos.
   */
  logout(options?: { signal?: AbortSignal }): Promise<void>;
  /** Estado da sessão atual (`authenticated: false` não é erro). */
  getSession(options?: { signal?: AbortSignal }): Promise<TorresSession>;
  /**
   * Empresas que a sessão atual pode selecionar (P1.4.3.2), na ordem do
   * backend. Nada é enviado além do cookie: a lista é decidida só pela sessão.
   * Lista vazia é resposta válida. Sem sessão válida → `unauthorized` (401),
   * diferente de `getSession`. Falha de rede (`network`) não significa
   * deslogado. Sem cache nem persistência.
   */
  listTenants(options?: { signal?: AbortSignal }): Promise<TorresSelectableTenant[]>;
  /**
   * Troca a empresa ativa (P1.4.3.3). `tenantId` deve vir de `listTenants()`;
   * o backend decide se a empresa é selecionável. A troca GIRA o token: o
   * navegador recebe o novo cookie e o anterior deixa de valer.
   *
   * O retorno não traz o papel: depois de uma troca bem-sucedida, o consumidor
   * chama `getSession()` e limpa os caches da empresa anterior. Uma troca por
   * vez. Em `network`, consultar `getSession()` antes de tentar de novo (a
   * resposta pode ter se perdido depois da rotação; se não estiver
   * autenticado, levar ao login). `tenantId` fora do formato UUID → TypeError
   * sem requisição. Erros: `not_found` (`TENANT_NOT_SELECTABLE`),
   * `unauthorized`, `forbidden`, `validation`, `rate_limited`, `unavailable`,
   * `server`, `network`, `invalid_response`.
   */
  switchTenant(tenantId: string, options?: { signal?: AbortSignal }): Promise<TorresActiveTenantSwitch>;
  /**
   * Conta autenticada e empresa ativa (P1.5.3.1). Só para exibição: permissões
   * continuam vindo de `getSession()`. Sem sessão válida → `unauthorized`.
   */
  getIdentity(options?: { signal?: AbortSignal }): Promise<TorresIdentity>;
}

const parseSession = (body: unknown): TorresSession => torresSessionSchema.parse(body);
const parseTenantList = (body: unknown): TorresTenantList => torresTenantListSchema.parse(body);
const parseIdentity = (body: unknown): TorresIdentity => torresIdentitySchema.parse(body);
const mfaRequiredSchema = z.object({
  authenticated: z.literal(false),
  mfaRequired: z.literal(true),
  mfaExpiresAt: z.iso.datetime({ offset: true }),
});
const loginResponseSchema = z.union([authenticatedSessionSchema, mfaRequiredSchema]);
const parseLogin = (body: unknown): TorresAuthenticatedSession | TorresMfaRequired => loginResponseSchema.parse(body);
const parseAuthenticated = (body: unknown): TorresAuthenticatedSession => authenticatedSessionSchema.parse(body);

const elevationResponseSchema = z.object({
  elevation: z.object({
    expiresAt: z.iso.datetime({ offset: true }),
    recoveryCodesRemaining: z.number().int().min(0).nullable(),
  }),
});
const parseElevation = (body: unknown): TorresMfaElevation => elevationResponseSchema.parse(body).elevation;

const enrollmentSchema = z.object({
  otpauthUri: z.string().startsWith("otpauth://totp/").max(600),
  manualEntryKey: z.string().regex(/^[A-Z2-7]{16,128}$/),
  expiresAt: z.iso.datetime({ offset: true }),
  maxAttempts: z.number().int().min(1),
});
const bootstrapStartSchema = z.object({ enrollment: enrollmentSchema });
const bootstrapConfirmSchema = z.object({ recoveryCodes: z.array(z.string().min(1).max(64)).min(1) });

/** Corpo com exatamente o campo da prova (o backend recusa os dois juntos ou qualquer outro). */
function proofBody(proof: TorresMfaProof): { code: string } | { recoveryCode: string } {
  if (typeof proof?.code !== "string") throw new TypeError("O segundo fator exige o código como texto.");
  if (proof.type === "totp") return { code: proof.code };
  if (proof.type === "recovery_code") return { recoveryCode: proof.code };
  throw new TypeError("Tipo de segundo fator desconhecido.");
}

export function createTorresAuthApi(client: TorresApiClient = createTorresApiClient()): TorresAuthApi {
  return {
    async login(input, options = {}) {
      if (typeof input?.email !== "string" || typeof input.password !== "string") {
        throw new TypeError("login exige email e password como texto.");
      }
      // Exatamente os dois campos do contrato (o backend recusa qualquer outro).
      return client.request("POST", VISTORIA_LOGIN_PATH, {
        body: { email: input.email, password: input.password },
        parse: parseLogin,
        session: "none",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async verifyMfa(proof, options = {}) {
      return client.request("POST", VISTORIA_MFA_VERIFY_PATH, {
        body: proofBody(proof),
        parse: parseAuthenticated,
        session: "none",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async elevateMfa(proof, options = {}) {
      return client.request("POST", VISTORIA_MFA_ELEVATION_PATH, {
        body: proofBody(proof),
        parse: parseElevation,
        session: "required",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async logout(options = {}) {
      await client.request("POST", VISTORIA_LOGOUT_PATH, {
        body: {},
        session: "declared",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async getSession(options = {}) {
      return client.request("GET", VISTORIA_SESSION_PATH, {
        parse: parseSession,
        session: "none",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async listTenants(options = {}) {
      // Sem corpo, query ou identificador de empresa: GET puro, só com o cookie da sessão.
      const list = await client.request("GET", VISTORIA_SESSION_TENANTS_PATH, {
        parse: parseTenantList,
        session: "declared",
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return list.tenants;
    },

    async getIdentity(options = {}) {
      return client.request("GET", VISTORIA_SESSION_IDENTITY_PATH, {
        parse: parseIdentity,
        session: "none",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async switchTenant(tenantId, options = {}) {
      if (typeof tenantId !== "string" || !tenantIdSchema.safeParse(tenantId).success) {
        throw new TypeError("switchTenant exige o tenantId (UUID) de uma empresa de listTenants().");
      }
      // Resposta conferida contra a empresa PEDIDA: divergência = resposta fora do contrato.
      const parseSwitch = (body: unknown) => {
        const { session } = activeTenantSwitchResponseSchema.parse(body);
        if (session.activeTenantId.toLowerCase() !== tenantId.toLowerCase()) {
          throw new Error("Empresa ativa diferente da pedida.");
        }
        return session;
      };
      // Corpo montado aqui, com EXATAMENTE o campo do contrato (o backend recusa qualquer outro).
      const session = await client.request("PUT", VISTORIA_SESSION_ACTIVE_TENANT_PATH, {
        body: { tenantId },
        parse: parseSwitch,
        session: "declared",
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return {
        activeTenantId: session.activeTenantId,
        idleExpiresAt: session.idleExpiresAt,
        absoluteExpiresAt: session.absoluteExpiresAt,
      };
    },
  };
}

export function createTorresMfaBootstrapApi(client: TorresApiClient = createTorresApiClient()): TorresMfaBootstrapApi {
  return {
    async startMfaBootstrap(input, options = {}) {
      const { enrollment } = await client.request("POST", VISTORIA_MFA_BOOTSTRAP_PATH, {
        // Exatamente os três campos do contrato (o backend recusa qualquer outro).
        body: { email: input.email, password: input.password, bootstrapCode: input.bootstrapCode },
        parse: (body) => bootstrapStartSchema.parse(body),
        session: "none",
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return enrollment;
    },

    async confirmMfaBootstrap(code, options = {}) {
      const { recoveryCodes } = await client.request("POST", VISTORIA_MFA_BOOTSTRAP_CONFIRM_PATH, {
        body: { code },
        parse: (body) => bootstrapConfirmSchema.parse(body),
        session: "none",
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return recoveryCodes;
    },
  };
}
