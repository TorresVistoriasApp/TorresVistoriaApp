import { type ComponentType, type ReactNode } from "react";
import { Outlet } from "react-router-dom";
import { useAuth } from "@/core/auth/use-auth";
import { MfaAssuranceUnknownScreen } from "@/core/auth/components/mfa-challenge-form";
import { LoadingSpinner } from "@/shared/components/loading-spinner";

export interface MfaEnrollScreenProps {
  onEnrolled: () => void | Promise<void>;
  onCancel: () => Promise<void> | void;
}

/**
 * SUPER_ADMIN e operador da plataforma não entram no painel sem TOTP.
 *
 * A tela de cadastro do autenticador vem da composição: cada provedor de
 * autenticação tem a sua, e o guard não pode importar nenhuma delas.
 */
export function RequirePrivilegedMfa({
  enrollScreen: MfaEnrollScreen,
  children,
}: {
  enrollScreen: ComponentType<MfaEnrollScreenProps>;
  children?: ReactNode;
}) {
  const { mfaEnrollmentRequired, mfaAssuranceUnknown, completeMfaEnrollment, retryMfaCheck, signOut, loading } =
    useAuth();

  if (loading) {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <LoadingSpinner />
      </div>
    );
  }

  if (mfaAssuranceUnknown) {
    return <MfaAssuranceUnknownScreen onRetry={retryMfaCheck} onCancel={signOut} />;
  }

  if (mfaEnrollmentRequired) {
    return <MfaEnrollScreen onEnrolled={completeMfaEnrollment} onCancel={signOut} />;
  }

  return children ?? <Outlet />;
}
