import { useQuery } from "@tanstack/react-query";
import { Building2 } from "lucide-react";
import { useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import {
  createSingleFlight,
  describeSwitchError,
  describeTenantsError,
  tenantLabel,
  tenantsQueryOptions,
  tenantsRetryAction,
  torresRoleLabel,
} from "@/app/torres/torres-forms";
import { TORRES_TENANT_SELECTION_PATH } from "@/app/torres/torres-routes";
import { PANEL_HOME, resolvePostAuthPath } from "@/routes/panel";
import { useAuth } from "@/core/auth/use-auth";
import { useUser } from "@/core/auth/user-context";
import { PrincipalType } from "@/core/rbac/roles";
import { TenantGuard } from "@/core/tenant/tenant-guard";
import { useTenantContext } from "@/core/tenant/tenant-context";
import { Button } from "@/shared/ui/button";

type FromState = { from?: { pathname: string; search?: string } } | null;

/** Empresa ainda não escolhida → seleção; o resto é o `TenantGuard` do aplicativo. */
export function TorresTenantGuard() {
  const { state } = useTorresAuth();
  const location = useLocation();
  if (state.status === "authenticated" && state.session.tenantSelectionRequired) {
    return <Navigate to={TORRES_TENANT_SELECTION_PATH} state={{ from: location }} replace />;
  }
  return <TenantGuard />;
}

/** Seleção obrigatória (sem empresa ativa) e troca de empresa. */
export function TorresTenantSelectionPage() {
  const { tenantId } = useUser();
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const destination = resolvePostAuthPath(PrincipalType.TENANT_MEMBER, (location.state as FromState)?.from);

  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas p-6">
      <div className="surface w-full max-w-md space-y-4 p-6 sm:p-8">
        <h1 className="text-xl font-bold text-foreground">{tenantId ? "Trocar de empresa" : "Seleção de empresa"}</h1>
        <p className="text-sm text-muted-foreground">Selecione a empresa com que deseja trabalhar.</p>
        <TorresTenantPicker activeTenantId={tenantId} onSelected={() => void navigate(destination, { replace: true })} />
        <div className="flex gap-2">
          {tenantId ? (
            <Button asChild variant="outline" className="flex-1">
              <Link to={PANEL_HOME.tenant}>Voltar</Link>
            </Button>
          ) : null}
          <Button type="button" variant="outline" className="flex-1" onClick={() => void signOut()}>
            Sair
          </Button>
        </div>
      </div>
    </main>
  );
}

/** Lista de empresas da sessão (`listTenants`) e troca (`switchTenant`). */
export function TorresTenantPicker({ activeTenantId, onSelected }: { activeTenantId: string | null; onSelected?: () => void }) {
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
    // Sucesso: o controlador já passou por `transitioning` (esta tela foi
    // desmontada) antes de navegar. O trabalho local da empresa anterior fica guardado.
    run.then(
      () => onSelected?.(),
      (caught: unknown) => {
        setSelecting(null);
        setError(describeSwitchError(caught));
        void query.refetch();
      },
    );
  }

  if (query.isPending) return <p role="status">Carregando empresas…</p>;
  if (query.isError) {
    const action = tenantsRetryAction(query.error);
    return (
      <div className="space-y-3">
        <Alert>{describeTenantsError(query.error)}</Alert>
        <Button type="button" variant="outline" disabled={query.isFetching} onClick={() => void (action === "revalidate" ? revalidate() : query.refetch())}>
          Tentar novamente
        </Button>
      </div>
    );
  }
  if (query.data.length === 0) return <p role="status">Nenhuma empresa disponível para esta conta.</p>;

  return (
    <div className="space-y-3">
      {error ? <Alert>{error}</Alert> : null}
      <ul className="space-y-2" aria-busy={busy}>
        {query.data.map((tenant) => {
          const current = tenant.tenantId === activeTenantId;
          return (
            <li key={tenant.tenantId}>
              <button
                type="button"
                className="w-full rounded-lg border border-border bg-card px-4 py-3 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-60"
                disabled={busy || current}
                onClick={() => select(tenant.tenantId)}
                aria-current={current ? "true" : undefined}
              >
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

function Alert({ children }: { children: string }) {
  return (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  );
}

/** Empresa ativa no cabeçalho, com acesso à troca. */
export function TorresTenantSwitchLink() {
  const { company } = useTenantContext();
  return (
    <Link
      to={TORRES_TENANT_SELECTION_PATH}
      aria-label={`Trocar de empresa (atual: ${company?.trade_name ?? "nenhuma"})`}
      className="inline-flex max-w-[11rem] items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-semibold text-foreground hover:bg-muted"
    >
      <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate max-sm:sr-only">{company?.trade_name}</span>
    </Link>
  );
}
