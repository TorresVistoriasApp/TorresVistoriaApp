import { useState } from "react";
import { Link } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { describeMfaLoginError } from "@/app/torres/torres-forms";
import { torresLoginSchema } from "@/app/torres/torres-login-schema";
import { TorresMfaForm } from "@/app/torres/torres-mfa-form";
import { TORRES_FIRST_ACCESS_PATH } from "@/app/torres/torres-routes";
import { TenantAuthPanel } from "@/core/auth/components/tenant-auth-panel";
import { LoginPage } from "@/core/auth/pages/login-page";
import type { TorresMfaChallenge, TorresMfaProof } from "@/core/auth/torres";

/**
 * Login do aplicativo com as regras do contrato Torres, e o segundo fator quando o
 * backend exige (a conta continua sem sessão até ele ser aceito). Sem captcha: a API
 * Torres não recebe nem confere token do Turnstile; a proteção contra tentativas em
 * massa é o limite por IP e por conta do backend.
 */
export function TorresLoginPage() {
  const { mfaChallenge, verifyMfa, cancelMfa } = useTorresAuth();
  /** O erro é do desafio em que ocorreu: não aparece no próximo. */
  const [failure, setFailure] = useState<{ challenge: TorresMfaChallenge; message: string | null } | null>(null);

  if (!mfaChallenge) {
    return (
      <>
        <LoginPage schema={torresLoginSchema} captcha={false} notice={failure?.message ?? null} />
        <p className="mt-5 text-center text-sm text-muted-foreground">
          Recebeu um código de autorização de administrador?{" "}
          <Link to={TORRES_FIRST_ACCESS_PATH} className="font-semibold text-foreground underline underline-offset-2">
            Fazer o primeiro acesso
          </Link>
        </p>
      </>
    );
  }

  const submit = async (proof: TorresMfaProof) => {
    setFailure(null);
    try {
      await verifyMfa(proof);
    } catch (error) {
      setFailure({ challenge: mfaChallenge, message: describeMfaLoginError(error) });
    }
  };

  return (
    <TenantAuthPanel
      title="Confirme o acesso"
      meta="Verificação em duas etapas"
      description="E-mail e senha já foram aceitos. Para entrar, informe também o código da verificação em duas etapas."
    >
      <TorresMfaForm
        error={failure?.challenge === mfaChallenge ? failure.message : null}
        cancelLabel="Voltar ao login"
        onSubmit={submit}
        onCancel={() => {
          setFailure(null);
          cancelMfa();
        }}
      />
    </TenantAuthPanel>
  );
}
