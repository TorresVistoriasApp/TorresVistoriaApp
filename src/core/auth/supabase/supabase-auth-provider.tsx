import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Session } from "@supabase/supabase-js";
import { AuthContext } from "@/core/auth/auth-context";
import { useSession } from "@/core/auth/session-context";
import { authService } from "@/core/auth/auth-service";
import { platformAdminService } from "@/core/auth/platform-admin-service";
import {
  lookupMfaAssurance,
  hasVerifiedTotpFactor,
  isPrivilegedAccount,
  resolvePrivilegedMfaUi,
  verifyMfaTotpCode,
} from "@/core/auth/mfa";
import { currentStorageContext } from "@/shared/lib/session-storage";
import { checkPendingWork } from "@/core/auth/session-cleanup";
import { SessionCleanupError, SessionExitNotRecordedError } from "@/core/auth/supabase/supabase-session-gate";
import { ConfirmDialog } from "@/shared/components/confirm-dialog";
import { useToast } from "@/shared/hooks/use-toast";
import { useAuthStore } from "@/core/auth/auth-store";
import { logger } from "@/core/observability/logger";
import { ROUTES } from "@/config/routes";
import type { PlatformAdmin, Profile } from "@/core/auth/types";

type FetchResult<T> = { status: "ok"; data: T | null } | { status: "error" };

async function fetchProfile(userId: string): Promise<FetchResult<Profile>> {
  try {
    return { status: "ok", data: await authService.getProfile(userId) };
  } catch (error) {
    logger.error("Erro ao carregar perfil", error instanceof Error ? error.message : error);
    return { status: "error" };
  }
}

async function fetchPlatformAdmin(userId: string): Promise<FetchResult<PlatformAdmin>> {
  try {
    return { status: "ok", data: await platformAdminService.getSelf(userId) };
  } catch (error) {
    logger.error(
      "Erro ao carregar operador da plataforma",
      error instanceof Error ? error.message : error,
    );
    return { status: "error" };
  }
}

const SIGN_OUT_PROMPTS = {
  discard: {
    title: "Sair e apagar alterações não enviadas?",
    description:
      "Há vistorias ou fotos guardadas neste aparelho que ainda não foram enviadas. Sair apaga esses dados e não é possível recuperá-los. Para mantê-los, continue conectado e aguarde o envio.",
    confirmLabel: "Sair e apagar",
    destructive: true,
  },
  unverified: {
    title: "Não foi possível verificar os dados deste aparelho",
    description:
      "Não deu para confirmar se há vistorias ou fotos ainda não enviadas, então a saída não foi concluída e nada foi apagado. Feche outras abas do sistema e tente novamente.",
    confirmLabel: "Tentar novamente",
    destructive: false,
  },
} as const;

function applyResult<T>(result: FetchResult<T>, apply: (data: T | null) => void) {
  if (result.status === "ok") {
    apply(result.data);
  }
}

export function SupabaseAuthProvider({ children }: { children: ReactNode }) {
  const { session, user, loading: sessionLoading } = useSession();
  // O contexto neutro não expõe token; aqui a sessão é a do Supabase, e a troca
  // do JWT (renovação, novo AAL) precisa refazer a verificação de MFA.
  const accessToken = (session as Session | null)?.access_token;
  const [profile, setProfile] = useState<Profile | null>(null);
  const [platformAdmin, setPlatformAdmin] = useState<PlatformAdmin | null>(null);
  const [identityResolved, setIdentityResolved] = useState(false);
  const [mfaPending, setMfaPending] = useState(false);
  const [mfaAssuranceUnknown, setMfaAssuranceUnknown] = useState(false);
  const [mfaEnrollmentRequired, setMfaEnrollmentRequired] = useState(false);
  const [mfaResolved, setMfaResolved] = useState(false);
  const [mfaRetryNonce, setMfaRetryNonce] = useState(0);
  const loading =
    sessionLoading ||
    (!!session?.user.id && !identityResolved) ||
    (!!session?.user.id && !mfaResolved);

  const refreshProfile = useCallback(async () => {
    if (!session?.user.id) {
      setProfile(null);
      setPlatformAdmin(null);
      return;
    }
    const [profileResult, platformAdminResult] = await Promise.all([
      fetchProfile(session.user.id),
      fetchPlatformAdmin(session.user.id),
    ]);
    applyResult(profileResult, setProfile);
    applyResult(platformAdminResult, setPlatformAdmin);
  }, [session?.user.id]);

  useEffect(() => {
    if (session?.user.id) {
      let isActive = true;
      setIdentityResolved(false);
      void Promise.all([fetchProfile(session.user.id), fetchPlatformAdmin(session.user.id)])
        .then(([profileResult, platformAdminResult]) => {
          if (!isActive) return;
          applyResult(profileResult, setProfile);
          applyResult(platformAdminResult, setPlatformAdmin);
        })
        .finally(() => {
          if (isActive) setIdentityResolved(true);
        });

      return () => {
        isActive = false;
      };
    }

    setProfile(null);
    setPlatformAdmin(null);
    setIdentityResolved(true);
  }, [session?.user.id]);

  useEffect(() => {
    if (!session?.user.id) {
      setMfaPending(false);
      setMfaAssuranceUnknown(false);
      setMfaEnrollmentRequired(false);
      setMfaResolved(true);
      return;
    }

    if (!identityResolved) {
      setMfaResolved(false);
      return;
    }

    let isActive = true;
    setMfaResolved(false);
    void (async () => {
      const assurance = await lookupMfaAssurance();
      if (!isActive) return;

      const privileged = isPrivilegedAccount(profile, !!platformAdmin);
      const hasFactor = privileged ? await hasVerifiedTotpFactor() : false;
      if (!isActive) return;

      const decision = resolvePrivilegedMfaUi({
        privileged,
        assurance,
        hasVerifiedFactor: hasFactor,
      });

      setMfaPending(decision === "challenge");
      setMfaEnrollmentRequired(decision === "enroll");
      setMfaAssuranceUnknown(decision === "unknown");
      setMfaResolved(true);
    })();

    return () => {
      isActive = false;
    };
  }, [session?.user.id, accessToken, identityResolved, profile, platformAdmin, mfaRetryNonce]);

  useEffect(() => {
    if (!loading) {
      useAuthStore.getState().setInitialized(true);
    }
  }, [loading]);

  const signIn = useCallback(async (email: string, password: string, captchaToken?: string) => {
    await authService.signIn(email, password, captchaToken);
  }, []);

  const completeMfa = useCallback(async (code: string) => {
    await verifyMfaTotpCode(code);
    setMfaPending(false);
  }, []);

  const completeMfaEnrollment = useCallback(async () => {
    setMfaEnrollmentRequired(false);
    setMfaPending(false);
    setMfaAssuranceUnknown(false);
  }, []);

  const retryMfaCheck = useCallback(() => {
    setMfaResolved(false);
    setMfaRetryNonce((n) => n + 1);
  }, []);

  const { toast } = useToast();
  const signOutInFlight = useRef<Promise<void> | null>(null);
  /** Pergunta aberta antes de sair: há trabalho não enviado, ou não deu para verificar. */
  const [signOutPrompt, setSignOutPrompt] = useState<{
    kind: "discard" | "unverified";
    answer: (proceed: boolean) => void;
  } | null>(null);
  const answerPrompt = useCallback(
    (proceed: boolean) => {
      signOutPrompt?.answer(proceed);
      setSignOutPrompt(null);
    },
    [signOutPrompt],
  );
  // A sessão acabou com a pergunta aberta (expirou, outra aba): não há mais o que confirmar.
  useEffect(() => {
    if (!session && signOutPrompt) answerPrompt(false);
  }, [session, signOutPrompt, answerPrompt]);

  const performSignOut = useCallback(async () => {
    const ask = (kind: "discard" | "unverified") =>
      new Promise<boolean>((answer) => setSignOutPrompt({ kind, answer }));
    const context = currentStorageContext();
    for (;;) {
      const work = await checkPendingWork();
      // A conta que pediu para sair já não é a da sessão: não encerrar a de outra.
      if (!context.isCurrent()) return;
      if (work === "none") break;
      const proceed = await ask(work === "pending" ? "discard" : "unverified");
      if (!proceed || !context.isCurrent()) return;
      // Sem verificação, "prosseguir" é verificar de novo; nunca sair às cegas.
      if (work === "pending") break;
    }
    try {
      const outcome = await authService.signOut();
      if (outcome === "already_ended") {
        toast({
          title: "Sua sessão já havia sido encerrada",
          description: "Ela expirou ou foi revogada. Os dados da sua conta neste aparelho foram apagados.",
        });
      }
    } catch (error) {
      if (error instanceof SessionExitNotRecordedError) {
        toast({
          title: "A saída não foi iniciada",
          description: "O navegador não permitiu registrar a saída neste aparelho (sem espaço ou armazenamento bloqueado). Você continua conectado e nada foi apagado. Libere espaço e tente novamente.",
          type: "error",
        });
      } else if (!(error instanceof SessionCleanupError)) {
        // Limpeza com falha não chega aqui: a tela de bloqueio já informa.
        toast({
          title: "Não foi possível confirmar a saída",
          description: "O servidor não respondeu como esperado. Você continua conectado e nada foi apagado. Tente novamente.",
          type: "error",
        });
      }
    }
    // Perfil e MFA são zerados pelos efeitos acima quando a sessão some; zerar aqui
    // atingiria outra conta que já tivesse entrado.
  }, [toast]);

  /** Cliques repetidos compartilham a mesma saída (uma pergunta, uma chamada). */
  const signOut = useCallback(() => {
    signOutInFlight.current ??= performSignOut().finally(() => {
      signOutInFlight.current = null;
    });
    return signOutInFlight.current;
  }, [performSignOut]);

  const resetPassword = useCallback(async (email: string, captchaToken?: string) => {
    await authService.resetPassword(
      email,
      `${window.location.origin}${ROUTES.resetPassword}`,
      captchaToken,
    );
  }, []);

  const value = useMemo(
    () => ({
      session,
      user,
      profile,
      platformAdmin,
      isPlatformAdmin: !!platformAdmin,
      loading,
      mfaPending,
      mfaAssuranceUnknown,
      mfaEnrollmentRequired,
      signIn,
      completeMfa,
      completeMfaEnrollment,
      retryMfaCheck,
      signOut,
      resetPassword,
      refreshProfile,
    }),
    [
      session,
      user,
      profile,
      platformAdmin,
      loading,
      mfaPending,
      mfaAssuranceUnknown,
      mfaEnrollmentRequired,
      signIn,
      completeMfa,
      completeMfaEnrollment,
      retryMfaCheck,
      signOut,
      resetPassword,
      refreshProfile,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
      <ConfirmDialog
        open={signOutPrompt !== null}
        onOpenChange={(open) => {
          if (!open) answerPrompt(false);
        }}
        {...SIGN_OUT_PROMPTS[signOutPrompt?.kind ?? "discard"]}
        cancelLabel="Continuar conectado"
        onConfirm={() => answerPrompt(true)}
      />
    </AuthContext.Provider>
  );
}
