import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useForm } from "react-hook-form";
import { Link, useNavigate } from "react-router-dom";
import { useDiscardGuard } from "@/app/torres/torres-discard-guard";
import {
  beginEnrollment,
  clearEnrollmentError,
  completeEnrollment,
  expireEnrollment,
  failConfirmation,
  FIRST_ACCESS_INITIAL,
  firstAccessSchema,
  groupKey,
  type FirstAccessInput,
  type FirstAccessState,
} from "@/app/torres/torres-first-access";
import { describeMfaBootstrapStartError } from "@/app/torres/torres-forms";
import { toMfaProof } from "@/app/torres/torres-mfa";
import { ROUTES } from "@/config/routes";
import { EmailField } from "@/core/auth/components/email-field";
import { FormError } from "@/core/auth/components/form-error";
import { PasswordField } from "@/core/auth/components/password-field";
import { TenantAuthPanel } from "@/core/auth/components/tenant-auth-panel";
import { createTorresMfaBootstrapApi, type TorresMfaBootstrapApi } from "@/infra/torres-api";
import { BrandLogo } from "@/shared/components/brand-logo";
import { FormField } from "@/shared/components/forms/form-field";
import { MAIN_CONTENT_ID, SkipLink } from "@/shared/components/skip-link";
import { createQrCode, qrCodePath } from "@/shared/lib/qr-code";
import { Button } from "@/shared/ui/button";
import { Input } from "@/shared/ui/input";

/**
 * Primeiro acesso administrativo no modo Torres: senha + código de autorização → autenticador → códigos de
 * recuperação → login. Nenhuma sessão nasce aqui. Uma instância só (fora do `TenantAuthLayout`, que duplica o conteúdo).
 */
export function TorresFirstAccessPage({ api: injected }: { api?: TorresMfaBootstrapApi } = {}) {
  const [api] = useState(() => injected ?? createTorresMfaBootstrapApi());
  const [state, setState] = useState<FirstAccessState>(FIRST_ACCESS_INITIAL);
  const navigate = useNavigate();
  const content = useRef<HTMLDivElement>(null);
  const shown = useRef(state.step);

  // Etapa nova: o leitor de tela e o teclado vão para o começo dela.
  useEffect(() => {
    if (shown.current === state.step) return;
    shown.current = state.step;
    content.current?.focus();
  }, [state.step]);

  const deadline = state.step === "enroll" ? state.deadline : null;
  useEffect(() => {
    if (deadline === null) return;
    const check = () => setState((current) => expireEnrollment(current, Date.now()));
    // O temporizador atrasa com a aba em segundo plano: a volta à tela confere de novo.
    const timer = setInterval(check, 1_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [deadline]);

  const { dialog, release } = useDiscardGuard(
    state.step === "enroll" || state.step === "codes",
    state.step === "codes"
      ? "Os códigos de recuperação não serão exibidos de novo. Sem eles, perder o autenticador significa perder o acesso."
      : "O autenticador ainda não foi confirmado. Para recomeçar será preciso esperar até 5 minutos.",
    { title: "Sair do primeiro acesso?", cancelLabel: "Continuar aqui" },
  );

  return (
    <div className="min-h-dvh bg-[#f6f4f1]">
      <SkipLink />
      <main id={MAIN_CONTENT_ID} tabIndex={-1} className="mx-auto flex w-full max-w-lg flex-col px-5 py-8 sm:px-6 sm:py-12">
        <Link to={ROUTES.login} aria-label="Torres Vistoria, voltar ao login" className="mb-8 w-fit">
          <BrandLogo size="md" />
        </Link>
        <div ref={content} tabIndex={-1} className="focus-visible:outline-none" data-testid="first-access" data-step={state.step}>
          {state.step === "credentials" ? (
            <CredentialsStep
              onStart={async (input) => {
                try {
                  const enrollment = await api.startMfaBootstrap(input);
                  setState(beginEnrollment(enrollment, Date.now()));
                  return null;
                } catch (error) {
                  return describeMfaBootstrapStartError(error);
                }
              }}
            />
          ) : null}
          {state.step === "enroll" ? (
            <EnrollStep
              state={state}
              onConfirm={async (code) => {
                setState(clearEnrollmentError);
                try {
                  const codes = await api.confirmMfaBootstrap(code);
                  setState(completeEnrollment(codes));
                } catch (error) {
                  setState((current) => failConfirmation(current, error));
                }
              }}
            />
          ) : null}
          {state.step === "ended" ? <EndedStep state={state} onRestart={() => setState(FIRST_ACCESS_INITIAL)} /> : null}
          {state.step === "codes" ? (
            <CodesStep
              codes={state.codes}
              onDone={() => {
                release();
                void navigate(ROUTES.login, { replace: true });
              }}
            />
          ) : null}
        </div>
      </main>
      {dialog}
    </div>
  );
}

function Panel({ title, meta, description, children }: { title: string; meta: string; description: ReactNode; children: ReactNode }) {
  return (
    <TenantAuthPanel title={title} meta={meta} description={description} trust={[]}>
      {children}
    </TenantAuthPanel>
  );
}

const BackToLogin = () => (
  <Button asChild variant="outline" className="w-full">
    <Link to={ROUTES.login}>Voltar ao login</Link>
  </Button>
);

export function CredentialsStep({ onStart }: { onStart: (input: FirstAccessInput) => Promise<string | null> }) {
  const id = useId();
  const [error, setError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<FirstAccessInput>({ resolver: zodResolver(firstAccessSchema), defaultValues: { email: "", password: "", bootstrapCode: "" } });

  const submit = handleSubmit(async (input) => {
    setError(null);
    setError(await onStart(input));
  });

  return (
    <Panel
      title="Primeiro acesso de administrador"
      meta="Etapa 1 de 3"
      description="Informe os dados da sua conta e o código de autorização que você recebeu. Tenha em mãos um aplicativo autenticador no celular."
    >
      <form
        className="space-y-4"
        noValidate
        aria-busy={isSubmitting}
        onSubmit={(event) => {
          event.preventDefault();
          // Um envio por vez: repetir gastaria tentativas.
          if (!isSubmitting) void submit();
        }}
      >
        <EmailField id={`${id}-email`} error={errors.email?.message} {...register("email")} autoComplete="username" />
        <PasswordField id={`${id}-password`} error={errors.password?.message} {...register("password")} />
        <FormField
          label="Código de autorização"
          htmlFor={`${id}-code`}
          error={errors.bootstrapCode?.message}
          hint="Vale uma única vez, só para a sua conta e por tempo limitado."
        >
          <Input
            id={`${id}-code`}
            className="touch-target font-mono"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            {...register("bootstrapCode")}
          />
        </FormField>
        {error && !isSubmitting ? <FormError message={error} /> : null}
        <Button type="submit" className="h-12 w-full" size="lg" disabled={isSubmitting}>
          {isSubmitting ? "Verificando..." : "Continuar"}
        </Button>
        <BackToLogin />
      </form>
    </Panel>
  );
}

/** Desenhado aqui, no navegador: o conteúdo é o segredo do autenticador e não vai para serviço nenhum. */
export function LocalQrCode({ text, label }: { text: string; label: string }) {
  const { path, size } = qrCodePath(createQrCode(text));
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="h-auto w-full max-w-64 rounded-lg">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

const UNCERTAIN_HINT =
  "Uma confirmação ficou sem resposta e pode ter sido aceita. Se os próximos códigos forem recusados, tente entrar pelo login: se ele pedir o autenticador, o cadastro foi concluído. Nesse caso os códigos de recuperação não podem ser exibidos de novo; avise o responsável pela plataforma.";

export function EnrollStep({ state, onConfirm }: { state: Extract<FirstAccessState, { step: "enroll" }>; onConfirm: (code: string) => Promise<void> }) {
  const id = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const proof = toMfaProof("totp", text);
  const { enrollment } = state;

  const submit = async () => {
    // Enviar o mesmo código duas vezes gastaria uma tentativa.
    if (!proof || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setText("");
    try {
      await onConfirm(proof.code);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Cadastre o autenticador"
      meta="Etapa 2 de 3"
      description="No aplicativo autenticador, adicione uma conta lendo o QR Code. Depois informe o código de 6 dígitos que ele exibir."
    >
      <div className="space-y-5">
        <div className="flex justify-center">
          <LocalQrCode text={enrollment.otpauthUri} label="QR Code para cadastrar a conta no aplicativo autenticador" />
        </div>
        <div className="space-y-1.5">
          <p id={`${id}-key`} className="text-sm font-medium text-foreground">
            Não consegue ler o QR Code? Digite esta chave no aplicativo:
          </p>
          <code aria-labelledby={`${id}-key`} className="block select-all break-words rounded-lg border border-border bg-white px-3 py-2 font-mono text-sm">
            {groupKey(enrollment.manualEntryKey)}
          </code>
        </div>
        <p className="text-sm text-muted-foreground">
          Conclua até {new Date(state.deadline).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}. Não feche nem recarregue esta página: o QR
          Code não será exibido de novo.
        </p>
        <form
          className="space-y-4"
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <FormField label="Código do autenticador" htmlFor={`${id}-code`} hint="Os 6 dígitos exibidos agora no aplicativo.">
            <Input
              id={`${id}-code`}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={16}
              placeholder="000000"
              value={text}
              onChange={(event) => setText(event.target.value)}
              readOnly={busy}
            />
          </FormField>
          {state.error && !busy ? <FormError message={state.error} /> : null}
          {state.uncertain ? (
            <p role="status" className="text-sm text-foreground">
              {UNCERTAIN_HINT}
            </p>
          ) : null}
          <Button type="submit" className="h-12 w-full" size="lg" disabled={busy || !proof}>
            {busy ? "Verificando..." : "Confirmar e ativar"}
          </Button>
        </form>
      </div>
    </Panel>
  );
}

export function EndedStep({ state, onRestart }: { state: Extract<FirstAccessState, { step: "ended" }>; onRestart: () => void }) {
  return (
    <Panel
      title={state.reason === "expired" ? "O prazo do cadastro terminou" : "Limite de tentativas atingido"}
      meta="Cadastro não concluído"
      description={
        state.reason === "expired"
          ? "O autenticador não foi ativado. Apague do aplicativo a conta que você acabou de adicionar e recomece: um novo QR Code será gerado."
          : "O autenticador não foi ativado. Apague do aplicativo a conta que você acabou de adicionar, aguarde pelo menos 15 minutos e recomece: um novo QR Code será gerado."
      }
    >
      <div className="space-y-3">
        {state.uncertain ? (
          <p role="status" className="text-sm text-foreground">
            {UNCERTAIN_HINT}
          </p>
        ) : null}
        <p className="text-sm text-muted-foreground">Se o código de autorização também tiver vencido, peça outro a quem o emitiu.</p>
        <Button type="button" className="h-12 w-full" size="lg" onClick={onRestart}>
          Recomeçar
        </Button>
        <BackToLogin />
      </div>
    </Panel>
  );
}

export function CodesStep({ codes, onDone }: { codes: readonly string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <Panel
      title="Guarde os códigos de recuperação"
      meta="Etapa 3 de 3"
      description="O autenticador está ativo. Se você perder o celular, cada código abaixo permite entrar uma única vez. Eles não serão exibidos de novo."
    >
      <div className="space-y-5">
        <ol aria-label="Códigos de recuperação" className="grid select-text grid-cols-1 gap-2 rounded-lg border border-border bg-white p-4 font-mono text-sm sm:grid-cols-2">
          {codes.map((code) => (
            <li key={code}>{code}</li>
          ))}
        </ol>
        <p className="text-sm text-muted-foreground">Anote-os em papel ou num gerenciador de senhas, longe do celular. Não os envie por mensagem ou e-mail.</p>
        <label className="flex cursor-pointer items-start gap-3 text-sm font-medium text-foreground">
          <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-primary" checked={saved} onChange={(event) => setSaved(event.target.checked)} />
          Guardei os códigos de recuperação em local seguro.
        </label>
        <Button type="button" className="h-12 w-full" size="lg" disabled={!saved} onClick={onDone}>
          Concluir e ir para o login
        </Button>
        <p className="text-xs text-muted-foreground">No login, espere o autenticador mostrar um código novo: o que você acabou de usar não vale outra vez.</p>
      </div>
    </Panel>
  );
}
