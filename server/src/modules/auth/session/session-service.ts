import type { Secret } from "../../../config/secret.ts";
import type { RuntimeEnv, SessionConfig } from "../../../config/env.ts";
import { principalPolicyFor } from "../principal/load-principal.ts";
import { isPrincipalAllowedForProduct, type AuthProduct, type PrincipalType } from "../products.ts";
import {
  listSelectableTenants as listSelectableTenantRows,
  switchActiveTenant as switchActiveTenantRow,
  type SelectableTenant,
} from "./active-tenant-repository.ts";
import {
  createSession as insertSession,
  findSessionByTokenHash,
  revokeAccountSessions,
  revokeSession as revokeSessionRow,
  rotateSession as rotateSessionRow,
  touchSession,
  type SessionDb,
  type SessionRecord,
  type SessionRevokedReason,
} from "./session-repository.ts";
import { generateSessionToken, hashSessionToken, isWellFormedSessionToken, type RandomSource } from "./session-token.ts";

/**
 * Ciclo de vida das sessões opacas (P1.3.3B).
 *
 * Uma sessão só é aceita se: o token for bem formado, existir no banco, não
 * estiver revogada, estiver dentro da inatividade e da expiração absoluta, a
 * conta estiver `status = 'active'` e o `principal_type` pertencer ao produto
 * da rota. `locked_until` NÃO derruba sessões existentes (só afeta o login).
 *
 * Empresa ativa: a sessão só preserva `active_tenant_id` (`null` ao ser
 * criada). Ela muda apenas por `switchActiveTenant` (P1.3.6.1), que rotaciona
 * o token: a sessão anterior é revogada com `tenant_changed` e tratada, como a
 * rotacionada, por recusa simples sem apagar o cookie. A FK
 * `sessions_active_membership_fkey` garante que, quando preenchida, ela é um
 * vínculo DA MESMA conta, mas não diz nada sobre status. Vínculo, empresa,
 * papel e administração da plataforma são validados a cada requisição por
 * `loadPrincipal` (principal/load-principal.ts, P1.3.4D), nunca aqui.
 *
 * MFA: `mfa_verified_at` é preservado na rotação e exposto no principal; a
 * verificação em si (e step-up) é de uma fase futura.
 *
 * Token rotacionado (P1.3.3B.2): o cookie vai em TODA requisição, então um
 * token anterior à rotação pode chegar legitimamente (requisições paralelas,
 * outra aba, retentativa, resposta perdida). Isso não é evidência suficiente
 * de comprometimento: a requisição recebe 401 genérico e NADA é revogado nem
 * gravado. O token antigo continua revogado (não é aceito nem prolongado).
 *
 * Ordem da validação: o produto (principal_type) é verificado logo após
 * localizar a sessão e antes de qualquer tratamento que possa afetar uma
 * sessão; a única escrita da validação (renovação de atividade) só ocorre com
 * todas as verificações aprovadas.
 */

export interface SessionPrincipal {
  sessionId: string;
  accountId: string;
  familyId: string;
  product: AuthProduct;
  principalType: PrincipalType;
  /**
   * Empresa ativa gravada na sessão. NÃO representa vínculo validado (status do
   * vínculo e da empresa). Não use para autorização: use o `AuthenticatedPrincipal`
   * de `loadPrincipal`.
   */
  activeTenantId: string | null;
  /** Sempre `false`: a sessão nunca valida vínculo; isso é de `loadPrincipal`. */
  tenantMembershipVerified: false;
  mfaVerifiedAt: Date | null;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type SessionFailureReason =
  /** Token fora do formato (recusado sem consultar o banco). */
  | "malformed"
  | "not_found"
  | "expired"
  | "revoked"
  /**
   * Token substituído por uma sucessora: rotação (`rotated`) ou troca de
   * empresa (`tenant_changed`, P1.3.6.1). Só recusado: nenhuma sessão é
   * revogada, nada é gravado e o cookie NÃO é apagado (o navegador pode já ter
   * o token sucessor no mesmo cookie). Ver comentário do módulo.
   */
  | "rotated"
  | "account_inactive"
  /** Sessão válida, mas de um tipo de principal que não pertence ao produto da rota. */
  | "wrong_product";

export type SessionResolution =
  | { ok: true; principal: SessionPrincipal }
  | { ok: false; reason: SessionFailureReason };

export interface IssuedSession {
  /** Token puro: só para o `Set-Cookie`. Nunca gravado nem logado. */
  token: Secret<string>;
  principal: SessionPrincipal;
}

export interface SessionServiceOptions {
  db: SessionDb;
  config: SessionConfig;
  /**
   * Ambiente (P1.4.3.0.1): define a política de MFA de SUPER_ADMIN aplicada na
   * listagem e na troca de empresa (B2). Obrigatório, sem padrão.
   */
  environment: RuntimeEnv;
  /** Fonte aleatória substituível (testes). */
  random?: RandomSource;
}

export interface SessionService {
  /** Cria sessão para uma conta ativa já autenticada. `null` se a conta não existe ou não está ativa. */
  createSession(input: { product: AuthProduct; accountId: string; principalType: PrincipalType }): Promise<IssuedSession | null>;
  /** Valida o token do cookie e renova a atividade quando devido. */
  resolveSession(product: AuthProduct, token: string): Promise<SessionResolution>;
  /** Novo token para a mesma sessão lógica (mesma família). `null` se já rotacionada/revogada/expirada. */
  rotateSession(principal: SessionPrincipal): Promise<IssuedSession | null>;
  revokeSession(sessionId: string, reason: SessionRevokedReason): Promise<boolean>;
  revokeAllSessions(accountId: string, reason: SessionRevokedReason, options?: { exceptSessionId?: string }): Promise<number>;
  /**
   * Empresas que a conta da sessão pode selecionar (P1.3.6.1): vínculos ativos
   * em empresas `trial`/`active`. Lista vazia para sessão que não seja
   * TENANT_MEMBER (nenhuma consulta ao banco).
   */
  listSelectableTenants(session: SessionPrincipal): Promise<SelectableTenant[]>;
  /**
   * Troca a empresa ativa (P1.3.6.1): revoga a sessão atual (`tenant_changed`),
   * cria a sucessora com NOVO token e grava `tenant_switched`, tudo atômico.
   * `null` se nada mudou (sessão inelegível, empresa não selecionável, ou outra
   * troca/rotação concorrente venceu). `tenantId` fora do formato UUID ou
   * sessão que não seja TENANT_MEMBER → `null` sem consultar o banco.
   */
  switchActiveTenant(session: SessionPrincipal, tenantId: string): Promise<IssuedSession | null>;
}

/** Motivos de revogação que significam "substituída por uma sucessora" (token antigo só é recusado). */
const SUPERSEDED_REASONS: ReadonlySet<SessionRevokedReason> = new Set<SessionRevokedReason>(["rotated", "tenant_changed"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toPrincipal(product: AuthProduct, record: SessionRecord): SessionPrincipal {
  return {
    sessionId: record.id,
    accountId: record.accountId,
    familyId: record.familyId,
    product,
    principalType: record.principalType,
    activeTenantId: record.activeTenantId,
    tenantMembershipVerified: false,
    mfaVerifiedAt: record.mfaVerifiedAt,
    idleExpiresAt: record.idleExpiresAt,
    absoluteExpiresAt: record.absoluteExpiresAt,
  };
}

export function createSessionService(options: SessionServiceOptions): SessionService {
  const { db, config } = options;
  const profile = (product: AuthProduct) => config.products[product];
  // Falha fechada também para chamadas sem tipagem: ambiente desconhecido não gera política.
  if (options.environment !== "development" && options.environment !== "test" && options.environment !== "production") {
    throw new TypeError("createSessionService exige environment (development, test ou production).");
  }
  const { superAdminRequiresMfa } = principalPolicyFor(options.environment);

  return {
    async createSession({ product, accountId, principalType }) {
      if (!isPrincipalAllowedForProduct(product, principalType)) {
        throw new RangeError(`principal_type ${principalType} não pertence ao produto ${product}.`);
      }
      const token = generateSessionToken(options.random);
      const record = await insertSession(db, {
        accountId,
        tokenHash: hashSessionToken(token.reveal()),
        principalType,
        idleTimeoutMs: profile(product).idleTimeoutMs,
        absoluteTimeoutMs: profile(product).absoluteTimeoutMs,
      });
      return record ? { token, principal: toPrincipal(product, record) } : null;
    },

    async resolveSession(product, token) {
      // Formato inválido nunca chega ao banco.
      if (!isWellFormedSessionToken(token)) return { ok: false, reason: "malformed" };
      const tokenHash = hashSessionToken(token);

      // Leitura apenas; nenhuma das recusas abaixo escreve no banco.
      const found = await findSessionByTokenHash(db, tokenHash, config.touchIntervalMs);
      if (!found) return { ok: false, reason: "not_found" };

      // Produto primeiro: token de um produto no outro é recusado sem tocar em sessão alguma.
      if (!isPrincipalAllowedForProduct(product, found.principalType)) return { ok: false, reason: "wrong_product" };
      if (found.revokedAt !== null) {
        // Rotacionado: só recusa. Sem revogar a família, sem auditoria, sem aceitar nem prolongar.
        // Substituída (rotação ou troca de empresa): o mesmo tratamento do token rotacionado.
        const superseded = found.revokedReason !== null && SUPERSEDED_REASONS.has(found.revokedReason);
        return { ok: false, reason: superseded ? "rotated" : "revoked" };
      }
      if (found.idleExpired || found.absoluteExpired) return { ok: false, reason: "expired" };
      if (found.accountStatus !== "active") return { ok: false, reason: "account_inactive" };

      const principal = toPrincipal(product, found);
      if (found.touchDue) {
        const touched = await touchSession(db, found.id, profile(product).idleTimeoutMs, config.touchIntervalMs);
        // `null`: outra requisição já atualizou (ou revogou) no intervalo; a validação acima continua valendo.
        if (touched) principal.idleExpiresAt = touched.idleExpiresAt;
      }
      return { ok: true, principal };
    },

    async rotateSession(principal) {
      const token = generateSessionToken(options.random);
      const record = await rotateSessionRow(
        db,
        principal.sessionId,
        hashSessionToken(token.reveal()),
        profile(principal.product).idleTimeoutMs,
      );
      return record ? { token, principal: toPrincipal(principal.product, record) } : null;
    },

    revokeSession: (sessionId, reason) => revokeSessionRow(db, sessionId, reason),

    revokeAllSessions: (accountId, reason, revokeOptions = {}) =>
      revokeAccountSessions(db, accountId, reason, revokeOptions.exceptSessionId ?? null),

    async listSelectableTenants(session) {
      if (session.principalType !== "TENANT_MEMBER") return [];
      return listSelectableTenantRows(db, { sessionId: session.sessionId, accountId: session.accountId, superAdminRequiresMfa });
    },

    async switchActiveTenant(session, tenantId) {
      // Recusas sem banco: tipo que nunca tem empresa ativa (CHECK
      // sessions_tenant_principal_check) e identificador fora do formato.
      if (session.principalType !== "TENANT_MEMBER" || typeof tenantId !== "string" || !UUID.test(tenantId)) return null;
      const token = generateSessionToken(options.random);
      const record = await switchActiveTenantRow(db, {
        sessionId: session.sessionId,
        tenantId: tenantId.toLowerCase(),
        newTokenHash: hashSessionToken(token.reveal()),
        idleTimeoutMs: profile(session.product).idleTimeoutMs,
        superAdminRequiresMfa,
      });
      return record ? { token, principal: toPrincipal(session.product, record) } : null;
    },
  };
}
