import type { TorresAuthActions } from "@/app/torres/torres-auth-session";
import { describeLoginError, describeLogoutError } from "@/app/torres/torres-forms";
import type { AuthContextValue } from "@/core/auth/auth-context";
import { getPrincipalType, type PrincipalResolution } from "@/core/auth/principal";
import type { PrincipalContextValue } from "@/core/auth/principal-context";
import type { SessionContextValue } from "@/core/auth/session-context";
import type { AuthSession } from "@/core/auth/session-types";
import type { TorresSessionView } from "@/core/auth/torres";
import type { UserContextValue } from "@/core/auth/user-context";
import { createPermissionChecker } from "@/core/rbac/permission-service";
import { PrincipalType } from "@/core/rbac/roles";
import type { TenantContextValue } from "@/core/tenant/tenant-context";
import type { TorresIdentity } from "@/infra/torres-api";

/**
 * Adaptador Torres dos contextos neutros do aplicativo (P1.5.3.2).
 *
 * As telas, os guards e o shell usam `useAuth`, `useUser`, `usePrincipal` e
 * `useTenantContext` sem saber qual é o provedor. Os valores só existem com a
 * sessão E a identidade confirmadas pelo servidor (`TorresApp` não monta esta
 * árvore antes), por isso nada aqui fica em "carregando".
 *
 * O que a API Torres não fornece fica vazio: perfil, foto, plano e
 * configurações da empresa são `null`, nunca valores de exemplo.
 */

export interface TorresAppSession {
  session: Readonly<TorresSessionView>;
  identity: TorresIdentity;
}

/**
 * Ações que não existem neste modo: sempre recusadas. O segundo fator do login acontece
 * ANTES de haver sessão (torres-login-page.tsx), e o cadastro do autenticador fica para depois.
 */
const unavailableAction = (message: string) => async (): Promise<never> => {
  throw new Error(message);
};
const mfaUnavailable = unavailableAction("Esta etapa da verificação em duas etapas não está disponível neste modo.");
const resetUnavailable = unavailableAction("A recuperação de senha ainda não está disponível neste modo.");

export type TorresAppActions = Pick<AuthContextValue, "signIn" | "signOut" | "refreshProfile">;

/** Operações do controlador com a forma e as mensagens que as telas do aplicativo esperam. */
export function createTorresAppActions(
  { login, logout, revalidate }: Pick<TorresAuthActions, "login" | "logout" | "revalidate">,
  notifyError: (message: string) => void,
  /** Pergunta antes de sair (há trabalho que seria apagado); `false`: continuar conectado. */
  confirmSignOut: () => Promise<boolean> = async () => true,
): TorresAppActions {
  return {
    // `captchaToken` não faz parte do contrato de login da API Torres. Conta com MFA: resolve
    // ainda sem sessão, e a tela passa a pedir o código (`mfaChallenge`).
    signIn: async (email, password) => {
      try {
        await login({ email: email.trim(), password });
      } catch (error) {
        const message = describeLoginError(error);
        if (message !== null) throw new Error(message);
      }
    },
    // Falha: a sessão continua ativa (regra do controlador) e o usuário é avisado.
    signOut: async () => {
      if (!(await confirmSignOut())) return;
      try {
        await logout();
      } catch (error) {
        const message = describeLogoutError(error);
        if (message !== null) notifyError(message);
      }
    },
    refreshProfile: async () => {
      await revalidate();
    },
  };
}

export interface TorresAppContexts {
  session: SessionContextValue;
  principal: PrincipalContextValue;
  auth: AuthContextValue;
  user: UserContextValue;
  tenant: TenantContextValue;
}

/** Contextos a partir da sessão confirmada (`null` = sem sessão). Pura. */
export function toAppContexts(current: TorresAppSession | null, actions: TorresAppActions): TorresAppContexts {
  const account = current?.identity.account ?? null;
  const isPlatformAdmin = current?.session.principalType === "PLATFORM_ADMIN";
  // Papel e empresa vêm da SESSÃO (autoridade); a identidade só dá nomes.
  const tenantId = current?.session.activeTenantId ?? null;
  const role = current?.session.role ?? null;
  const checker = createPermissionChecker(role);

  const appSession: AuthSession | null = account ? { user: { id: account.id, email: account.email } } : null;
  const resolution: PrincipalResolution = !current
    ? { status: "anonymous" }
    : isPlatformAdmin
      ? { status: "resolved", principalType: PrincipalType.PLATFORM_ADMIN, platformAdmin: null }
      : { status: "resolved", principalType: PrincipalType.TENANT_MEMBER, profile: null };
  const principalType = getPrincipalType(resolution);
  const tenant = current?.identity.tenant ?? null;

  return {
    session: { session: appSession, user: appSession?.user ?? null, loading: false },
    principal: {
      resolution,
      principalType,
      loading: false,
      isPlatformAdmin,
      isTenantMember: principalType === PrincipalType.TENANT_MEMBER,
      isCustomer: false,
      refreshIdentity: actions.refreshProfile,
    },
    auth: {
      session: appSession,
      user: appSession?.user ?? null,
      profile: null,
      platformAdmin: null,
      isPlatformAdmin,
      loading: false,
      // A exigência de MFA é do backend: sem o segundo fator ele não cria (ou não
      // aceita) a sessão. Com sessão confirmada não há etapa de MFA a concluir aqui.
      mfaPending: false,
      mfaAssuranceUnknown: false,
      mfaEnrollmentRequired: false,
      completeMfa: mfaUnavailable,
      completeMfaEnrollment: mfaUnavailable,
      retryMfaCheck: () => void actions.refreshProfile(),
      resetPassword: resetUnavailable,
      ...actions,
    },
    user: {
      user: appSession?.user ?? null,
      profile: null,
      userId: account?.id ?? null,
      tenantId,
      role,
      fullName: account?.name ?? null,
      email: account?.email ?? null,
      avatarUrl: null,
      loading: false,
      refreshProfile: actions.refreshProfile,
      isSuperAdmin: checker.isSuperAdmin,
      isInspector: checker.isInspector,
    },
    tenant: {
      tenantId,
      company: tenant && tenant.id === tenantId ? { id: tenant.id, trade_name: tenant.displayName ?? "Empresa sem nome" } : null,
      settings: null,
      plan: null,
      loading: false,
      error: null,
      refreshTenant: actions.refreshProfile,
    },
  };
}
