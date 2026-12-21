import { createContext, useContext } from "react";
import { torresErrorKind, type TorresMfaProof } from "@/core/auth/torres";
import { describeLoginError } from "@/app/torres/torres-forms";
import { isMfaElevationRequired, TorresApiError, type TorresMfaElevation, type TorresRequestSession } from "@/infra/torres-api";

/**
 * Segundo fator no modo Torres (P1.5.3.6), sem renderização.
 *
 * O frontend nunca guarda "esta sessão está elevada": quem sabe é o servidor, a cada
 * operação. Por isso não há elevação a invalidar aqui no logout, na troca de empresa
 * ou de conta: a nova sessão nasce sem nenhuma no banco, e a operação é recusada.
 */

/** Código digitado → prova, ou `null` se não pode ser um código válido (nem chega ao servidor). */
export function toMfaProof(type: TorresMfaProof["type"], text: string): TorresMfaProof | null {
  const code = text.replace(type === "totp" ? /\s/g : /[\s-]/g, "");
  return (type === "totp" ? /^\d{6}$/ : /^[0-9a-z]{12}$/i).test(code) ? { type, code } : null;
}

/** O usuário desistiu da confirmação (ou a sessão acabou com ela aberta): a operação não foi feita. */
export class TorresElevationCancelledError extends Error {
  constructor() {
    super("Operação não realizada: a verificação em duas etapas não foi concluída.");
    this.name = "TorresElevationCancelledError";
  }
}

export interface TorresElevationDeps {
  currentSession: () => TorresRequestSession | null;
  /** Pede o segundo fator; `true` só com a confirmação do servidor. */
  ask: () => Promise<boolean>;
}

export type WithElevation = <T>(operation: () => Promise<T>) => Promise<T>;

/**
 * Executa uma operação privilegiada. Se o servidor exigir segundo fator recente (a
 * operação não foi feita), pede o código e a repete UMA vez, na mesma sessão. Uma
 * segunda exigência, ou qualquer outra recusa (papel, regra), segue para o chamador.
 */
export function createWithElevation({ currentSession, ask }: TorresElevationDeps): WithElevation {
  let asking: Promise<boolean> | null = null;
  return async (operation) => {
    const session = currentSession();
    const assertSameSession = () => {
      if (!session?.isCurrent()) throw new TorresApiError({ kind: "session_changed", status: null, code: "SESSION_MISMATCH", path: "/" });
    };
    try {
      return await operation();
    } catch (error) {
      if (!isMfaElevationRequired(error)) throw error;
    }
    assertSameSession();
    // Operações simultâneas: uma pergunta só.
    asking ??= ask().finally(() => {
      asking = null;
    });
    const confirmed = await asking;
    assertSameSession();
    if (!confirmed) throw new TorresElevationCancelledError();
    return operation();
  };
}

export type ElevationAttempt =
  | { status: "elevated"; recoveryCodesRemaining: number | null }
  /** Pode tentar de novo. */
  | { status: "refused"; message: string | null }
  /** A sessão acabou ou mudou: não há o que confirmar. */
  | { status: "session_lost" };

export async function attemptElevation(elevate: (proof: TorresMfaProof) => Promise<TorresMfaElevation>, proof: TorresMfaProof): Promise<ElevationAttempt> {
  try {
    return { status: "elevated", recoveryCodesRemaining: (await elevate(proof)).recoveryCodesRemaining };
  } catch (error) {
    const kind = torresErrorKind(error);
    if (kind === "unauthorized" || kind === "session_changed") return { status: "session_lost" };
    if (error instanceof TorresApiError && error.code === "MFA_INVALID") {
      return { status: "refused", message: "Código inválido ou já usado. Aguarde um novo código e tente novamente." };
    }
    return { status: "refused", message: kind === "validation" ? "Verifique o código informado." : describeLoginError(error) };
  }
}

export const TorresElevationContext = createContext<WithElevation | null>(null);

/**
 * Para as telas com operações privilegiadas: `withElevation(() => api.excluir(id))`.
 * Com React Query, chame dentro de `mutationFn`. Não substitui as permissões da tela.
 */
export function useTorresElevation(): WithElevation {
  const value = useContext(TorresElevationContext);
  if (!value) throw new Error("useTorresElevation deve ser usado dentro de TorresElevationProvider.");
  return value;
}
