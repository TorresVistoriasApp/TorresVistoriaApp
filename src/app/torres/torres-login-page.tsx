import { torresLoginSchema } from "@/app/torres/torres-login-schema";
import { LoginPage } from "@/core/auth/pages/login-page";

/**
 * Login do aplicativo com as regras do contrato Torres. Sem captcha: a API Torres
 * não recebe nem confere token do Turnstile; a proteção contra tentativas em
 * massa é o limite por IP e por conta do backend.
 */
export function TorresLoginPage() {
  return <LoginPage schema={torresLoginSchema} captcha={false} />;
}
