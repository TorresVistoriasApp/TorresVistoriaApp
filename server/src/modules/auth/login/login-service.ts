import { randomBytes } from "node:crypto";
import type { Secret } from "../../../config/secret.ts";
import type { LoginConfig, RuntimeEnv, SessionConfig } from "../../../config/env.ts";
import { PasswordHashOverloadedError } from "../password/operation-limiter.ts";
import type { PasswordHasher, PasswordHasherLogger, PasswordVerifyResult } from "../password/password-hasher.ts";
import { rehashPasswordIfNeeded } from "../password/password-rehash.ts";
import { TENANT_ROLES, principalPolicyFor, roleRequiresMfa, type PrincipalPolicy, type TenantRole } from "../principal/load-principal.ts";
import { PRODUCT_PRINCIPAL_TYPES, type AuthProduct } from "../products.ts";
import type { IssuedSession, SessionPrincipal } from "../session/session-service.ts";
import { generateSessionToken, hashSessionToken, isWellFormedSessionToken, type RandomSource } from "../session/session-token.ts";
import type { AttemptKeys } from "./attempt-keys.ts";
import {
  countLoginAttempts,
  createLoginSession,
  findLoginAccount,
  logoutSession,
  recordLoginFailed,
  type LoginAccountFacts,
  type LoginDb,
} from "./login-repository.ts";

/**
 * Login por senha e logout (P1.4.1), só para o produto Torres Vistoria.
 *
 * Ordem do login (nenhuma etapa usa dado do cliente além de e-mail e senha):
 * 1. Limites por e-mail e por IP (`iam.auth_attempts`), ANTES de qualquer
 *    verificação de senha. Excedido → `rate_limited` (sem verificar, sem auditoria).
 * 2. Fatos da conta pelo e-mail normalizado.
 * 3. EXATAMENTE UMA verificação Argon2id: a do hash da conta quando ele é
 *    Argon2id utilizável; senão a de um hash fictício (conta inexistente, sem
 *    senha, bcrypt, hash malformado). O tempo não revela se a conta existe.
 * 4. Status da conta (depois da verificação, pelo mesmo motivo).
 * 5. Identidade decidida pelos fatos do banco (`decideLoginIdentity`), nunca
 *    pelo cliente; administrador em production sem MFA é recusado (D2).
 * 6. Sessão criada numa instrução que reconfere tudo, revoga a sessão anterior
 *    do cookie (só se for da mesma conta) e grava `login_succeeded`.
 * 7. Rehash quando indicado (falha não derruba o login).
 *
 * Toda recusa de credencial vira o MESMO `invalid_credentials` para o
 * cliente; o motivo (`reason`) é só para o log sanitizado. `login_failed` é
 * gravado com a conta quando ela existe, sem motivo (decisão C3).
 */

export type LoginFailureReason =
  | "account_not_found"
  | "no_password"
  /** bcrypt (sem verificador nesta etapa), algoritmo desconhecido ou hash malformado. */
  | "unusable_password_hash"
  | "password_mismatch"
  /** Senha recusada pelo hasher (bytes acima do limite, UTF-16 inválido). */
  | "invalid_password"
  /** Erro criptográfico na verificação. */
  | "password_verification_error"
  | "account_inactive"
  | "account_locked"
  /** Administrador ativo da plataforma E vínculo ativo: nenhuma precedência. */
  | "identity_conflict"
  /** PLATFORM_ADMIN em production: MFA ainda não existe (D2). */
  | "platform_admin_mfa_required"
  /**
   * Production (B2): os únicos vínculos elegíveis são SUPER_ADMIN, que exigem
   * MFA (inexistente até a P1.4.6). Para o cliente: o mesmo 401 genérico.
   */
  | "super_admin_mfa_required"
  /** Nenhum vínculo ativo em empresa trial/active (e não é administrador). */
  | "no_eligible_membership"
  /** O estado mudou entre a leitura e a criação da sessão (reconferência no banco recusou). */
  | "session_not_created";

export type LoginIdentity =
  | { principalType: "PLATFORM_ADMIN"; activeTenantId: null; role: null; tenantSelectionRequired: false }
  | { principalType: "TENANT_MEMBER"; activeTenantId: string; role: TenantRole; tenantSelectionRequired: false }
  | { principalType: "TENANT_MEMBER"; activeTenantId: null; role: null; tenantSelectionRequired: true };

export type LoginIdentityDecision = { ok: true; identity: LoginIdentity } | { ok: false; reason: LoginFailureReason };

const isTenantRole = (role: string): role is TenantRole => (TENANT_ROLES as readonly string[]).includes(role);

/**
 * Identidade do login a partir dos fatos do banco (função pura). Mesmas regras
 * de `decidePrincipal`: administrador e vínculo ativo ao mesmo tempo é
 * conflito, sem precedência; MFA de administrador conforme o ambiente.
 *
 * Empresas UTILIZÁVEIS (B2, P1.4.3.0.1): a sessão criada pelo login nunca tem
 * MFA verificado. Com a política de production, vínculo SUPER_ADMIN não é
 * utilizável: ele não conta para a seleção automática nem para a seleção
 * exigida, e nada sobre ele chega ao cliente. Decisão D1 (P1.4.3.0.1): uma
 * única empresa utilizável (por exemplo, o único INSPECTOR de uma conta
 * mista) é selecionada automaticamente.
 * Dupla verificação: a marca `usable` calculada pelo SQL com a mesma política
 * E a regra da política aqui; basta uma das duas recusar.
 */
export function decideLoginIdentity(
  facts: Pick<LoginAccountFacts, "platformAdminStatus" | "hasActiveMembership" | "eligibleTenants">,
  options: Pick<PrincipalPolicy, "platformAdminRequiresMfa" | "superAdminRequiresMfa">,
): LoginIdentityDecision {
  const isPlatformAdmin = facts.platformAdminStatus === "active";
  if (isPlatformAdmin && facts.hasActiveMembership) return { ok: false, reason: "identity_conflict" };
  if (isPlatformAdmin) {
    // O login nunca verifica MFA nesta etapa: em production o administrador é sempre recusado.
    if (options.platformAdminRequiresMfa) return { ok: false, reason: "platform_admin_mfa_required" };
    return { ok: true, identity: { principalType: "PLATFORM_ADMIN", activeTenantId: null, role: null, tenantSelectionRequired: false } };
  }
  const known = facts.eligibleTenants.filter((tenant) => isTenantRole(tenant.role));
  const eligible = known.filter((tenant) => tenant.usable === true && !roleRequiresMfa(tenant.role, options));
  if (eligible.length === 0) {
    // Só o log distingue; o cliente recebe o mesmo 401 genérico de qualquer falha.
    return { ok: false, reason: known.length > 0 ? "super_admin_mfa_required" : "no_eligible_membership" };
  }
  if (eligible.length === 1) {
    const only = eligible[0]!;
    return {
      ok: true,
      identity: {
        principalType: "TENANT_MEMBER",
        activeTenantId: only.tenantId,
        role: only.role as TenantRole,
        tenantSelectionRequired: false,
      },
    };
  }
  return { ok: true, identity: { principalType: "TENANT_MEMBER", activeTenantId: null, role: null, tenantSelectionRequired: true } };
}

export interface LoginInput {
  product: AuthProduct;
  /** E-mail já normalizado (`normalizeLoginEmail`). */
  email: string;
  password: string;
  /** IP do cliente (`request.ip`, resolvido pelo trustProxy). */
  ip: string | undefined;
  /** Token do cookie de sessão recebido, se bem formado (para revogar a sessão anterior da MESMA conta). */
  previousToken: string | null;
  /** User-Agent (P1.5.2.4, D10): só o hash vai para o desafio de MFA, para auditoria. */
  userAgent?: string | undefined;
}

/** Desafio de MFA emitido no login (P1.5.2.4): o token vai num cookie HttpOnly, uma vez. */
export interface IssuedMfaChallenge {
  token: Secret<string>;
  expiresAt: Date;
}

/** Emissor de desafios de MFA (implementado em mfa/mfa-login-service.ts). */
export interface LoginMfaChallenges {
  /** Chaves do MFA configuradas. Sem elas, conta com MFA ativo não entra (falha fechada). */
  readonly available: boolean;
  issueChallenge(input: { accountId: string; ip: string | undefined; userAgent: string | undefined }): Promise<IssuedMfaChallenge>;
}

export type LoginResult =
  | { ok: true; issued: IssuedSession; identity: LoginIdentity; previousRevoked: boolean; rehash: string }
  /** P1.5.2.4: senha certa e MFA ativo → nenhuma sessão ainda; segue para o desafio (D1). */
  | { ok: false; kind: "mfa_required"; challenge: IssuedMfaChallenge; rehash: string }
  | { ok: false; kind: "invalid_credentials"; reason: LoginFailureReason }
  | { ok: false; kind: "rate_limited"; scope: "login_email" | "login_ip"; retryAfterMs: number }
  /** Fila do hasher cheia, ou MFA ativo sem chaves configuradas: 503, não conta como credencial errada. */
  | { ok: false; kind: "unavailable"; reason: "password_hash_overloaded" | "mfa_unavailable" };

export interface LoginService {
  login(input: LoginInput): Promise<LoginResult>;
  /** Revoga a sessão do token (se ativa e do produto) e grava `logout`. Nunca revoga outras sessões. */
  logout(product: AuthProduct, token: string): Promise<boolean>;
}

export interface LoginServiceOptions {
  db: LoginDb;
  hasher: PasswordHasher;
  keys: AttemptKeys;
  sessionConfig: SessionConfig;
  limits: Pick<LoginConfig, "emailMax" | "ipMax" | "windowMs">;
  environment: RuntimeEnv;
  logger?: PasswordHasherLogger;
  random?: RandomSource;
  /** P1.5.2.4: desafios de MFA. Ausente → conta com MFA ativo recebe `unavailable` (falha fechada). */
  mfa?: LoginMfaChallenges | null;
}

/** Tamanho máximo do e-mail (mesmo do CHECK `accounts_email_format_check`). */
export const MAX_EMAIL_LENGTH = 320;

/**
 * Normaliza como o banco exige (`email = lower(btrim(email))`) e aplica o
 * mesmo formato mínimo do CHECK (3 a 320 caracteres, `@` depois do 1º).
 * `null` se não for um e-mail aceitável pelo banco.
 */
export function normalizeLoginEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > MAX_EMAIL_LENGTH) return null;
  if (email.indexOf("@") < 1) return null;
  return email;
}

export function createLoginService(options: LoginServiceOptions): LoginService {
  const { db, hasher, keys, sessionConfig, limits } = options;
  // Política do ambiente (D2 + B2): a mesma usada por loadPrincipal e pela troca de empresa.
  const policy = principalPolicyFor(options.environment);

  // Hash fictício com a política ATUAL (mesmo custo de uma verificação real),
  // gerado uma vez por processo a partir de uma senha aleatória descartada.
  let dummyHash: Promise<string> | null = null;
  const dummy = () => {
    dummyHash ??= hasher.hash(randomBytes(32).toString("base64url")).catch((error: unknown) => {
      dummyHash = null;
      throw error;
    });
    return dummyHash;
  };
  // Pré-aquecimento: a primeira tentativa não paga a geração (que revelaria "primeiro acesso").
  void dummy().catch(() => undefined);

  async function verify(facts: LoginAccountFacts | null, password: string): Promise<{ verification: PasswordVerifyResult; usable: boolean }> {
    const usable =
      facts !== null &&
      facts.passwordAlgorithm === "argon2id" &&
      facts.passwordHash !== null &&
      hasher.identifyAlgorithm(facts.passwordHash) === "argon2id";
    let hash: string;
    try {
      hash = usable ? facts.passwordHash! : await dummy();
    } catch (error) {
      // Geração do hash fictício sem vaga no hasher: mesma resposta de sobrecarga (503).
      if (error instanceof PasswordHashOverloadedError) return { verification: { ok: false, needsRehash: false, reason: "overloaded" }, usable };
      throw error;
    }
    return { verification: await hasher.verify(password, { hash, algorithm: "argon2id" }), usable };
  }

  function credentialFailure(facts: LoginAccountFacts | null, usable: boolean, verification: PasswordVerifyResult): LoginFailureReason | null {
    if (!facts) return "account_not_found";
    if (!usable) return facts.passwordHash === null ? "no_password" : "unusable_password_hash";
    if (verification.ok) return null;
    if (verification.reason === "mismatch") return "password_mismatch";
    if (verification.reason === "invalid_password") return "invalid_password";
    return "password_verification_error";
  }

  return {
    async login(input) {
      if (input.product !== "vistoria") throw new RangeError("Login por senha só existe no produto vistoria nesta etapa.");
      const email = normalizeLoginEmail(input.email);
      if (email === null) throw new RangeError("E-mail não normalizado.");
      const ipHash = keys.auditIp(input.ip);

      // 1. Limites (antes de qualquer verificação de senha).
      const counts = await countLoginAttempts(db, {
        emailKey: keys.loginEmail(email),
        ipKey: keys.loginIp(input.ip),
        windowMs: limits.windowMs,
      });
      const exceeded = counts.filter((count) => count.attemptCount > (count.scope === "login_email" ? limits.emailMax : limits.ipMax));
      if (exceeded.length > 0) {
        const worst = exceeded.reduce((a, b) => (b.retryAfterMs > a.retryAfterMs ? b : a));
        return { ok: false, kind: "rate_limited", scope: worst.scope, retryAfterMs: worst.retryAfterMs };
      }

      // 2–3. Fatos e UMA verificação Argon2id (real ou fictícia).
      const facts = await findLoginAccount(db, email, { superAdminRequiresMfa: policy.superAdminRequiresMfa });
      const { verification, usable } = await verify(facts, input.password);
      if (!verification.ok && verification.reason === "overloaded") {
        return { ok: false, kind: "unavailable", reason: "password_hash_overloaded" };
      }

      const fail = async (reason: LoginFailureReason): Promise<LoginResult> => {
        await recordLoginFailed(db, { accountId: facts?.accountId ?? null, ipHash });
        return { ok: false, kind: "invalid_credentials", reason };
      };

      const credentialReason = credentialFailure(facts, usable, verification);
      if (credentialReason !== null || !facts) return fail(credentialReason ?? "account_not_found");

      // 4. Status da conta (só depois da verificação).
      if (facts.accountStatus !== "active") return fail("account_inactive");
      if (facts.locked) return fail("account_locked");

      // 4b. P1.5.2.4: MFA ativo → nenhuma sessão agora (D1); a identidade é decidida com o MFA como se
      // satisfeito (ele será exigido antes da sessão) e refeita no banco depois do segundo fator.
      if (facts.mfaActive) {
        const withMfa = { ...facts, eligibleTenants: facts.eligibleTenants.map((tenant) => ({ ...tenant, usable: true })) };
        const decided = decideLoginIdentity(withMfa, { platformAdminRequiresMfa: false, superAdminRequiresMfa: false });
        if (!decided.ok) return fail(decided.reason);
        if (!options.mfa?.available) return { ok: false, kind: "unavailable", reason: "mfa_unavailable" };
        const challenge = await options.mfa.issueChallenge({ accountId: facts.accountId, ip: input.ip, userAgent: input.userAgent });
        const challengeRehash = await rehashPasswordIfNeeded(
          { hasher, db, ...(options.logger ? { logger: options.logger } : {}) },
          { accountId: facts.accountId, storedHash: facts.passwordHash!, password: input.password, verification },
        );
        return { ok: false, kind: "mfa_required", challenge, rehash: challengeRehash };
      }

      // 5. Identidade pelos fatos do banco.
      const decision = decideLoginIdentity(facts, policy);
      if (!decision.ok) return fail(decision.reason);
      const { identity } = decision;

      // 6. Sessão + revogação da anterior (mesma conta) + auditoria, atômicas.
      const token = generateSessionToken(options.random);
      const profile = sessionConfig.products[input.product];
      const created = await createLoginSession(db, {
        accountId: facts.accountId,
        tokenHash: hashSessionToken(token.reveal()),
        principalType: identity.principalType,
        activeTenantId: identity.activeTenantId,
        idleTimeoutMs: profile.idleTimeoutMs,
        absoluteTimeoutMs: profile.absoluteTimeoutMs,
        previousTokenHash:
          input.previousToken !== null && isWellFormedSessionToken(input.previousToken) ? hashSessionToken(input.previousToken) : null,
        ipHash,
        superAdminRequiresMfa: policy.superAdminRequiresMfa,
        platformAdminRequiresMfa: policy.platformAdminRequiresMfa,
      });
      if (!created) return fail("session_not_created");

      // 7. Rehash (nunca lança; o resultado só vai para o log).
      const rehash = await rehashPasswordIfNeeded(
        { hasher, db, ...(options.logger ? { logger: options.logger } : {}) },
        { accountId: facts.accountId, storedHash: facts.passwordHash!, password: input.password, verification },
      );

      const record = created.record;
      const principal: SessionPrincipal = {
        sessionId: record.id,
        accountId: record.accountId,
        familyId: record.familyId,
        product: input.product,
        principalType: record.principalType,
        activeTenantId: record.activeTenantId,
        tenantMembershipVerified: false,
        mfaVerifiedAt: record.mfaVerifiedAt,
        idleExpiresAt: record.idleExpiresAt,
        absoluteExpiresAt: record.absoluteExpiresAt,
      };
      return { ok: true, issued: { token, principal }, identity, previousRevoked: created.previousRevoked, rehash };
    },

    async logout(product, token) {
      if (!isWellFormedSessionToken(token)) return false;
      return logoutSession(db, { tokenHash: hashSessionToken(token), principalTypes: PRODUCT_PRINCIPAL_TYPES[product] });
    },
  };
}
