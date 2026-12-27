import { z } from "zod";
import { describeLoginError } from "@/app/torres/torres-forms";
import { torresLoginSchema } from "@/app/torres/torres-login-schema";
import { torresErrorKind } from "@/core/auth/torres";
import type { TorresMfaEnrollment } from "@/infra/torres-api";

/**
 * Primeiro acesso administrativo no modo Torres, sem renderização: etapas e transições.
 *
 * O segredo do autenticador e os códigos de recuperação vivem só neste estado, em memória, e somem na transição
 * seguinte. Nada vai para o armazenamento do navegador, para o endereço, para o React Query ou para logs.
 */

/** Mesmo formato do token emitido pelo servidor (32 bytes em base64url). */
const BOOTSTRAP_CODE = /^[A-Za-z0-9_-]{43}$/;

export const firstAccessSchema = z.object({
  email: torresLoginSchema.shape.email,
  password: torresLoginSchema.shape.password,
  bootstrapCode: z.string().trim().regex(BOOTSTRAP_CODE, "O código de autorização tem 43 caracteres. Copie-o por inteiro."),
});
export type FirstAccessInput = z.infer<typeof firstAccessSchema>;

/** Prazo máximo do cadastro no servidor (`MFA_CHALLENGE_TTL_MS`). */
export const ENROLLMENT_MAX_MS = 5 * 60_000;

export type FirstAccessState =
  | { readonly step: "credentials" }
  | {
      readonly step: "enroll";
      readonly enrollment: TorresMfaEnrollment;
      /** Quando a tela deixa de aceitar códigos, no relógio deste aparelho. */
      readonly deadline: number;
      readonly attempts: number;
      /** Uma confirmação ficou sem resposta: pode ter sido aplicada. */
      readonly uncertain: boolean;
      readonly error: string | null;
    }
  | { readonly step: "ended"; readonly reason: "expired" | "too_many_attempts"; readonly uncertain: boolean }
  | { readonly step: "codes"; readonly codes: readonly string[] };

export const FIRST_ACCESS_INITIAL: FirstAccessState = Object.freeze({ step: "credentials" });

/** Relógio do aparelho errado não pode encerrar um cadastro válido: prazo fora do possível vira o prazo máximo. */
export function beginEnrollment(enrollment: TorresMfaEnrollment, now: number): FirstAccessState {
  const remaining = Date.parse(enrollment.expiresAt) - now;
  const usable = remaining > 0 && remaining <= ENROLLMENT_MAX_MS ? remaining : ENROLLMENT_MAX_MS;
  return { step: "enroll", enrollment, deadline: now + usable, attempts: 0, uncertain: false, error: null };
}

export function expireEnrollment(state: FirstAccessState, now: number): FirstAccessState {
  return state.step === "enroll" && now >= state.deadline ? { step: "ended", reason: "expired", uncertain: state.uncertain } : state;
}

export const clearEnrollmentError = (state: FirstAccessState): FirstAccessState => (state.step === "enroll" ? { ...state, error: null } : state);

/** Falhas em que o servidor não aplicou nada; em qualquer outra, a confirmação pode ter valido. */
const NOT_APPLIED: ReadonlySet<string> = new Set(["unauthorized", "validation", "rate_limited", "forbidden", "unavailable"]);

export function failConfirmation(state: FirstAccessState, error: unknown): FirstAccessState {
  const kind = torresErrorKind(error);
  // O prazo da tela acabou com a resposta a caminho.
  if (state.step === "ended") return { ...state, uncertain: state.uncertain || !NOT_APPLIED.has(kind) };
  if (state.step !== "enroll") return state;
  if (kind === "unauthorized") {
    const attempts = state.attempts + 1;
    // Mesma conta do servidor: depois da última, nem o código certo é aceito.
    if (attempts >= state.enrollment.maxAttempts) return { step: "ended", reason: "too_many_attempts", uncertain: state.uncertain };
    return { ...state, attempts, error: "Código inválido ou cadastro expirado. Confira o código exibido agora no autenticador." };
  }
  return {
    ...state,
    uncertain: state.uncertain || !NOT_APPLIED.has(kind),
    error: kind === "validation" ? "Verifique o código informado." : describeLoginError(error),
  };
}

/** Os códigos chegaram: aceitos mesmo que o prazo da tela tenha acabado com a resposta a caminho. */
export const completeEnrollment = (codes: readonly string[]): FirstAccessState => ({ step: "codes", codes });

/** `JBSWY3DP…` → grupos de 4, para digitar sem se perder. */
export const groupKey = (key: string): string => key.replace(/(.{4})(?=.)/g, "$1 ");
