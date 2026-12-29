import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { Link, Navigate, useLocation } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { EmailField } from "@/core/auth/components/email-field";
import { FormError } from "@/core/auth/components/form-error";
import { PasswordField } from "@/core/auth/components/password-field";
import { useSession } from "@/core/auth/session-context";
import { useAuth } from "@/core/auth/use-auth";
import { consumerAuthService } from "@/core/auth/services/consumer-auth-service";
import { checkRateLimit, tooManyAttemptsMessage } from "@/core/auth/rate-limit";
import { consumerLoginSchema, type ConsumerLoginInput } from "@/core/auth/schemas/consumer-auth";
import { Button } from "@/shared/ui/button";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { usePrincipal } from "@/core/auth/use-principal";
import { AuthProductLink, AuthRegisterCta } from "@/core/auth/components/auth-panel";
import { ConsumerAuthPanel } from "@/modules/torres-consulta/components/consumer-app/consumer-auth-panel";
import { MfaChallengeForm } from "@/core/auth/components/mfa-challenge-form";
import { useTurnstile } from "@/core/security/use-turnstile";
import { resolvePostAuthPath } from "@/routes/panel";

export function ClienteLoginPage() {
  const location = useLocation();
  const { session, loading: sessionLoading } = useSession();
  const { mfaPending, completeMfa, signOut, loading: authLoading } = useAuth();
  const { principalType, loading: principalLoading } = usePrincipal();
  const [error, setError] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const turnstile = useTurnstile("login-consumer");

  const from = (location.state as { from?: { pathname: string; search?: string } } | null)?.from;

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ConsumerLoginInput>({
    resolver: zodResolver(consumerLoginSchema),
    defaultValues: { acceptTerms: false },
  });

  if (sessionLoading || isSigningIn || authLoading) {
    return (
      <div className="flex flex-1 justify-center py-12">
        <LoadingSpinner label={isSigningIn ? "Entrando..." : "Carregando..."} />
      </div>
    );
  }

  if (session && mfaPending) {
    return (
      <ConsumerAuthPanel
        title="Confirme o acesso"
        meta="Verificação em duas etapas"
        description="E-mail e senha já foram aceitos. Informe agora o código de 6 dígitos do aplicativo autenticador."
      >
        <MfaChallengeForm onVerify={completeMfa} onCancel={signOut} />
      </ConsumerAuthPanel>
    );
  }

  if (!principalLoading && session && principalType) {
    return <Navigate to={resolvePostAuthPath(principalType, from)} replace />;
  }

  const onSubmit = handleSubmit(async (values) => {
    setError(null);
    const limit = checkRateLimit("consulta-login", 5, 15 * 60 * 1000);
    if (!limit.allowed) {
      setError(tooManyAttemptsMessage(limit.retryAfterMs));
      return;
    }
    setIsSigningIn(true);
    try {
      await consumerAuthService.signIn(values, turnstile.ensureToken());
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível entrar. Verifique os dados e tente novamente.",
      );
    } finally {
      setIsSigningIn(false);
    }
  });

  return (
    <ConsumerAuthPanel
      title="Boas vindas de volta"
      description="Entre para consultar veículos, baixar relatórios e comprar com mais segurança."
      cta={
        <AuthRegisterCta
          to={ROUTES.consultaRegister}
          question="Novo por aqui?"
          label="Criar conta grátis"
          description="Cadastro em um minuto. Você só paga ao gerar o relatório."
        />
      }
      footer={
        <AuthProductLink
          to={ROUTES.vistoriaLogin}
          question="É vistoriador?"
          label="Acesse a Torres Vistoria"
        />
      }
    >
      <form onSubmit={onSubmit} className="space-y-4" noValidate data-testid="consulta-login-form">
        <EmailField
          id="email"
          placeholder="seu@email.com"
          autoFocus
          error={errors.email?.message}
          {...register("email")}
        />

        <PasswordField
          id="password"
          error={errors.password?.message}
          labelAction={
            <Link
              to={ROUTES.consultaForgotPassword}
              className="text-sm font-medium text-primary underline-offset-4 hover:underline"
            >
              Esqueci minha senha
            </Link>
          }
          {...register("password")}
        />

        <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-transparent px-0.5 py-1 text-[13px] leading-relaxed text-muted-foreground transition-colors hover:text-foreground">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-border accent-primary"
            {...register("acceptTerms")}
          />
          <span>
            Concordo com os{" "}
            <Link
              to={ROUTES.termos}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-primary hover:underline"
            >
              Termos
            </Link>{" "}
            e a{" "}
            <Link
              to={ROUTES.privacy}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-primary hover:underline"
            >
              Privacidade
            </Link>
          </span>
        </label>
        {errors.acceptTerms && (
          <p className="text-sm text-destructive">{errors.acceptTerms.message}</p>
        )}

        {error && <FormError message={error} />}

        {turnstile.field}

        <Button type="submit" className="h-12 w-full" size="lg" disabled={isSubmitting}>
          {isSubmitting ? (
            <>
              <span
                className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
                aria-hidden
              />
              Entrando...
            </>
          ) : (
            <>
              Entrar na conta
              <ArrowRight className="h-4 w-4" aria-hidden />
            </>
          )}
        </Button>
      </form>
    </ConsumerAuthPanel>
  );
}
