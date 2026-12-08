import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import {
  createSingleFlight,
  describeAuthStateError,
  describeLogoutError,
  describeSwitchError,
  describeTenantsError,
  submitLogin,
  tenantLabel,
  tenantsQueryOptions,
  tenantsRetryAction,
  torresRoleLabel,
  type LoginFieldErrors,
} from "@/app/torres/torres-forms";
import { TorresInspectionTypesCatalog } from "@/app/torres/torres-inspection-types";
import type { TorresAuthErrorKind, TorresSessionView } from "@/core/auth/torres";

/**
 * Telas mínimas do modo Torres (P1.4.3.4c.5). Cada tela só é montada por
 * `TorresApp` no destino que o estado do controlador permite. A lógica (validação,
 * mensagens, envio único, consulta de empresas) está em `torres-forms.ts`.
 *
 * - Credenciais só no estado local do formulário, até a resposta; a senha é
 *   apagada depois de cada envio ao servidor. Nada em log, endereço ou cache.
 * - Botões desabilitados durante operações; mensagens com `role="alert"`.
 */

export function TorresPanel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ fontFamily: "system-ui, sans-serif", maxWidth: 560, margin: "48px auto 0", padding: "0 24px", lineHeight: 1.5 }}>
      <h2 style={{ fontSize: 22 }}>{title}</h2>
      {children}
    </section>
  );
}

function Alert({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} role="alert" style={{ color: "#b91c1c" }}>
      {children}
    </p>
  );
}

const fieldStyle = { display: "block", width: "100%", padding: 8, marginTop: 4, boxSizing: "border-box" } as const;

export function TorresLoginScreen({ lastError }: { lastError: TorresAuthErrorKind | null }) {
  const { login, pendingOperation } = useTorresAuth();
  const ids = { email: useId(), password: useId(), emailError: useId(), passwordError: useId(), formError: useId() };
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<LoginFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [flight] = useState(() => createSingleFlight(submitLogin));

  const busy = submitting || pendingOperation !== null;

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const run = flight.run({ email, password }, login);
    if (!run) return; // já existe um envio em andamento
    setSubmitting(true);
    setFormError(null);
    setFieldErrors({});
    void run.then((outcome) => {
      setSubmitting(false);
      if (outcome.status === "invalid") {
        setFieldErrors(outcome.fieldErrors);
        (outcome.fieldErrors.email ? emailRef : passwordRef).current?.focus();
        return;
      }
      // Enviada ao servidor (sucesso, falha ou cancelamento): a senha sai do estado local.
      setPassword("");
      if (outcome.status === "failed") {
        setFormError(outcome.message);
        passwordRef.current?.focus();
      }
      // signed_in: o guard troca a tela a partir do novo estado do controlador.
    });
  }

  return (
    <TorresPanel title="Entrar">
      {lastError && !formError ? <p role="status">{describeAuthStateError(lastError)}</p> : null}
      <form noValidate onSubmit={onSubmit} aria-describedby={formError ? ids.formError : undefined}>
        <div style={{ marginBottom: 12 }}>
          <label htmlFor={ids.email}>E-mail</label>
          <input
            ref={emailRef}
            id={ids.email}
            name="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={busy}
            aria-invalid={fieldErrors.email ? true : undefined}
            aria-describedby={fieldErrors.email ? ids.emailError : undefined}
            style={fieldStyle}
          />
          {fieldErrors.email ? <Alert id={ids.emailError}>{fieldErrors.email}</Alert> : null}
        </div>
        <div style={{ marginBottom: 12 }}>
          <label htmlFor={ids.password}>Senha</label>
          <input
            ref={passwordRef}
            id={ids.password}
            name="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={busy}
            aria-invalid={fieldErrors.password ? true : undefined}
            aria-describedby={fieldErrors.password ? ids.passwordError : undefined}
            style={fieldStyle}
          />
          {fieldErrors.password ? <Alert id={ids.passwordError}>{fieldErrors.password}</Alert> : null}
        </div>
        {formError ? <Alert id={ids.formError}>{formError}</Alert> : null}
        <button type="submit" disabled={busy} aria-busy={submitting}>
          {submitting ? "Entrando…" : "Entrar"}
        </button>
      </form>
    </TorresPanel>
  );
}

/** Lista de empresas da sessão (`listTenants`) e troca (`switchTenant`). */
export function TorresTenantPicker({ activeTenantId }: { activeTenantId: string | null }) {
  const { listTenants, switchTenant, revalidate, pendingOperation } = useTorresAuth();
  const query = useQuery(tenantsQueryOptions(listTenants));
  const [flight] = useState(() => createSingleFlight((tenantId: string) => switchTenant(tenantId)));
  const [selecting, setSelecting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = selecting !== null || pendingOperation !== null;

  function select(tenantId: string) {
    const run = flight.run(tenantId);
    if (!run) return;
    setSelecting(tenantId);
    setError(null);
    // Sucesso: o controlador passa por `transitioning` e o guard troca a tela
    // (nada da empresa anterior aparece). Falha: mensagem e lista recarregada.
    run.catch((caught: unknown) => {
      setSelecting(null);
      setError(describeSwitchError(caught));
      void query.refetch();
    });
  }

  if (query.isPending) return <p role="status">Carregando empresas…</p>;
  if (query.isError) {
    const action = tenantsRetryAction(query.error);
    return (
      <div>
        <Alert>{describeTenantsError(query.error)}</Alert>
        <button type="button" disabled={query.isFetching} onClick={() => void (action === "revalidate" ? revalidate() : query.refetch())}>
          Tentar novamente
        </button>
      </div>
    );
  }
  if (query.data.length === 0) return <p role="status">Nenhuma empresa disponível para esta conta.</p>;

  return (
    <div>
      {error ? <Alert>{error}</Alert> : null}
      <ul style={{ listStyle: "none", padding: 0 }} aria-busy={busy}>
        {query.data.map((tenant) => {
          const current = tenant.tenantId === activeTenantId;
          return (
            <li key={tenant.tenantId} style={{ marginBottom: 8 }}>
              <button type="button" disabled={busy || current} onClick={() => select(tenant.tenantId)} aria-current={current ? "true" : undefined}>
                {tenantLabel(tenant)} · {torresRoleLabel(tenant.role)}
                {current ? " (atual)" : ""}
                {selecting === tenant.tenantId ? " — selecionando…" : ""}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function TorresLogoutButton() {
  const { logout, pendingOperation } = useTorresAuth();
  const [flight] = useState(() => createSingleFlight(() => logout()));
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function onClick() {
    const run = flight.run();
    if (!run) return;
    setLeaving(true);
    setError(null);
    // Sucesso: o guard leva ao login. Falha: a sessão continua (regra do controlador).
    run.catch((caught: unknown) => {
      setLeaving(false);
      setError(describeLogoutError(caught));
    });
  }

  return (
    <div style={{ marginTop: 16 }}>
      <button type="button" onClick={onClick} disabled={leaving || pendingOperation !== null} aria-busy={leaving}>
        {leaving ? "Saindo…" : "Sair"}
      </button>
      {error ? <Alert>{error}</Alert> : null}
    </div>
  );
}

export function TorresStaleNotice({ stale }: { stale: TorresAuthErrorKind | null }) {
  const { revalidate } = useTorresAuth();
  if (!stale) return null;
  return (
    <div role="status" style={{ padding: 8, border: "1px solid #d97706", marginBottom: 12 }}>
      <p style={{ margin: 0 }}>Sessão possivelmente desatualizada: {describeAuthStateError(stale)}</p>
      <button type="button" onClick={() => void revalidate()}>
        Verificar novamente
      </button>
    </div>
  );
}

export function TorresTenantSelectionScreen({ stale }: { stale: TorresAuthErrorKind | null }) {
  return (
    <TorresPanel title="Seleção de empresa">
      <TorresStaleNotice stale={stale} />
      <p>Selecione a empresa com que deseja trabalhar.</p>
      <TorresTenantPicker activeTenantId={null} />
      <TorresLogoutButton />
    </TorresPanel>
  );
}

export function TorresTenantHomeScreen({ session, stale }: { session: Readonly<TorresSessionView>; stale: TorresAuthErrorKind | null }) {
  const [switching, setSwitching] = useState(false);
  return (
    <TorresPanel title="Área da empresa">
      <TorresStaleNotice stale={stale} />
      <p>
        Seu papel nesta empresa: <strong>{torresRoleLabel(session.role)}</strong>
      </p>
      <TorresInspectionTypesCatalog />
      {switching ? (
        <>
          <h3 style={{ fontSize: 18 }}>Trocar de empresa</h3>
          <TorresTenantPicker activeTenantId={session.activeTenantId} />
          <button type="button" onClick={() => setSwitching(false)}>
            Cancelar troca
          </button>
        </>
      ) : (
        <button type="button" onClick={() => setSwitching(true)}>
          Trocar de empresa
        </button>
      )}
      <TorresLogoutButton />
    </TorresPanel>
  );
}

export function TorresPlatformHomeScreen({ stale }: { stale: TorresAuthErrorKind | null }) {
  return (
    <TorresPanel title="Área da plataforma (PLATFORM_ADMIN)">
      <TorresStaleNotice stale={stale} />
      <p>
        Tipo de acesso: <strong>Administrador da plataforma</strong> (<code>PLATFORM_ADMIN</code>), sem empresa ativa.
      </p>
      <p>Nenhuma ferramenta administrativa está disponível nesta etapa.</p>
      <TorresLogoutButton />
    </TorresPanel>
  );
}
