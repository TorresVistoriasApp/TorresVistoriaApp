import { torresErrorKind, type TorresRequestOptions, type TorresSessionView } from "@/core/auth/torres";
import type { TorresIdentity } from "@/infra/torres-api";
import { StaleOperationError, type TorresStorageIdentity } from "@/shared/lib/session-storage";

/**
 * Identidade exibida pela interface (conta e empresa), de
 * `GET /session/identity` (P1.5.3.1), sem React.
 *
 * O controlador continua sendo a autoridade sobre sessão, papel e empresa
 * ativa; a identidade só acrescenta e-mail e nomes, e é descartada quando não
 * corresponde à sessão publicada.
 */

/** A identidade recebida não combina com a sessão publicada: outra empresa ou outro papel (mudança em outra aba). */
export class TorresIdentityMismatchError extends Error {
  constructor() {
    super("Identidade de outra sessão.");
    this.name = "TorresIdentityMismatchError";
  }
}

/** A sessão mudou (login em outra aba) e a anterior não pôde ser encerrada neste aparelho. */
export class TorresIdentityCleanupError extends Error {
  constructor() {
    super("Falha ao encerrar a sessão anterior neste aparelho.");
    this.name = "TorresIdentityCleanupError";
  }
}

export type TorresIdentityLoader = (
  session: Pick<TorresSessionView, "activeTenantId" | "role">,
  options?: TorresRequestOptions,
) => Promise<TorresIdentity>;

/**
 * `GET /session` não traz a conta nem a sessão: outra conta na MESMA empresa, ou a
 * mesma conta num login novo, vindas de outra aba, passariam despercebidas pelo
 * controlador. Aqui são detectadas pelo id da sessão: `onSessionChanged` encerra a
 * anterior antes de a nova ser entregue, e `onSession` abre o espaço dela.
 *
 * Recusa do servidor (401) ou identidade que não combina com a sessão: `onRefused`
 * bloqueia o espaço aberto na hora. Falha de rede não é recusa: com o aplicativo
 * aberto, o trabalho sem conexão continua.
 *
 * O papel também é conferido: as permissões vêm de `GET /session` e a conta vem
 * daqui. Sem isso, uma conta poderia aparecer com as permissões de outra.
 */
export function createTorresIdentityLoader(options: {
  getIdentity: (options?: TorresRequestOptions) => Promise<TorresIdentity>;
  onSessionChanged: () => Promise<void>;
  onRefused: () => void;
  /** Conclui as saídas interrompidas, agora que se sabe quem entrou. Falha: nada abre. */
  settleExits: (identity: TorresStorageIdentity, askedAt: number) => Promise<void>;
  onSession: (identity: TorresStorageIdentity) => void;
}): TorresIdentityLoader {
  let lastSessionId: string | null = null;
  let calls = 0;
  return async (session, requestOptions) => {
    const call = ++calls;
    const askedAt = Date.now();
    const identity = await options.getIdentity(requestOptions).catch((error: unknown) => {
      if (call === calls && torresErrorKind(error) === "unauthorized") options.onRefused();
      throw error;
    });
    // Só a consulta mais recente decide: uma resposta atrasada reabriria a sessão anterior.
    const assertLatest = () => {
      if (call !== calls || requestOptions?.signal?.aborted) throw new StaleOperationError();
    };
    assertLatest();
    if ((identity.tenant?.id ?? null) !== session.activeTenantId || (identity.tenant?.role ?? null) !== session.role) {
      options.onRefused();
      throw new TorresIdentityMismatchError();
    }
    const { account, tenant } = identity;
    if (lastSessionId !== null && lastSessionId !== identity.session.id) {
      try {
        await options.onSessionChanged();
      } catch {
        throw new TorresIdentityCleanupError();
      }
      assertLatest();
    }
    const opening = { accountId: account.id, tenantId: tenant?.id ?? null, sessionId: identity.session.id };
    try {
      await options.settleExits(opening, askedAt);
    } catch {
      options.onRefused();
      throw new TorresIdentityCleanupError();
    }
    assertLatest();
    lastSessionId = identity.session.id;
    options.onSession(opening);
    return identity;
  };
}

/** Primeiro segmento comum: a limpeza por troca de conta preserva só esta consulta. */
export const TORRES_IDENTITY_QUERY_KEY = ["torres", "session", "identity"] as const;

export const torresIdentityQueryKey = (session: Pick<TorresSessionView, "principalType" | "activeTenantId">) =>
  [...TORRES_IDENTITY_QUERY_KEY, session.principalType, session.activeTenantId] as const;

export const isTorresIdentityQueryKey = (key: readonly unknown[]) =>
  TORRES_IDENTITY_QUERY_KEY.every((segment, index) => key[index] === segment);

export type TorresIdentityView =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly identity: TorresIdentity }
  /** `recheck`: a sessão publicada pode estar desatualizada; consultar o servidor antes de desistir. */
  | { readonly status: "error"; readonly error: unknown; readonly recheck: boolean };

/**
 * O que fazer com o resultado da consulta. Com dados já carregados, uma falha
 * transitória (rede, 503) mantém a identidade; sessão recusada, empresa
 * divergente e limpeza pendente nunca mantêm.
 */
export function resolveTorresIdentityView(query: { data: TorresIdentity | undefined; error: unknown }): TorresIdentityView {
  const { data, error } = query;
  if (error) {
    const recheck = error instanceof TorresIdentityMismatchError || torresErrorKind(error) === "unauthorized";
    if (recheck || error instanceof TorresIdentityCleanupError || !data) return { status: "error", error, recheck };
  }
  return data ? { status: "ready", identity: data } : { status: "loading" };
}
