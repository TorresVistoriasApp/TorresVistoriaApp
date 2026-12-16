import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, type ReactNode } from "react";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { createTorresAppRoutes } from "@/app/torres/torres-app-routes";
import type { TorresAppSession } from "@/app/torres/torres-app-contexts";
import { TorresAppSessionProviders } from "@/app/torres/torres-app-session";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { describeAuthStateError } from "@/app/torres/torres-forms";
import { resolveTorresIdentityView, TorresIdentityCleanupError, torresIdentityQueryKey } from "@/app/torres/torres-identity";
import { resolveTorresAccess, torresAreaKey } from "@/app/torres/torres-routes";
import { torresErrorKind, type TorresSessionView } from "@/core/auth/torres";
import { Button } from "@/shared/ui/button";
import { LoadingSpinner } from "@/shared/components/loading-spinner";

/**
 * Aplicativo completo no modo Torres (P1.5.3.3).
 *
 * O roteador só é montado com um estado conclusivo da sessão e, se houver
 * sessão, com a identidade carregada. Trocar de empresa ou de conta desmonta a
 * árvore inteira (estado `transitioning` e `key`).
 */

let router: ReturnType<typeof createBrowserRouter> | null = null;
/** Um roteador por página, criado só no navegador: o endereço sobrevive às remontagens da árvore. */
const torresRouter = () => (router ??= createBrowserRouter(createTorresAppRoutes()));

export function TorresApp() {
  const { state, revalidate } = useTorresAuth();
  const access = resolveTorresAccess(state);

  switch (access.screen) {
    case "loading":
      return <Loading label={access.reason === "initializing" ? "Verificando a sessão…" : "Atualizando a sessão…"} />;
    case "error":
      return <Problem title="Não foi possível verificar a sessão" message={describeAuthStateError(access.error)} onRetry={() => void revalidate()} />;
    case "blocked":
      return <Blocked onRetry={() => void revalidate()} />;
    case "app":
      return access.session ? <AuthenticatedApp session={access.session} /> : <AppTree key="anonymous" current={null} />;
  }
}

function AppTree({ current }: { current: TorresAppSession | null }) {
  return (
    <TorresAppSessionProviders current={current}>
      <RouterProvider router={torresRouter()} />
    </TorresAppSessionProviders>
  );
}

function AuthenticatedApp({ session }: { session: Readonly<TorresSessionView> }) {
  const { getIdentity, revalidate } = useTorresAuth();
  const query = useQuery({
    queryKey: torresIdentityQueryKey(session),
    queryFn: ({ signal }) => getIdentity(session, { signal }),
    retry: false,
    staleTime: 0,
  });
  const { refetch } = query;
  const view = resolveTorresIdentityView(query);

  // Cada confirmação da sessão (foco, rede de volta) confirma também a conta.
  const confirmed = useRef(session);
  useEffect(() => {
    if (confirmed.current === session) return;
    confirmed.current = session;
    void refetch();
  }, [session, refetch]);

  // Sessão recusada ou de outra empresa: o servidor decide. Uma vez por falha, sem laço.
  const recheck = view.status === "error" && view.recheck;
  const rechecked = useRef(false);
  useEffect(() => {
    if (!recheck) {
      if (view.status === "ready") rechecked.current = false;
      return;
    }
    if (rechecked.current) return;
    rechecked.current = true;
    void revalidate();
  }, [recheck, view.status, revalidate]);

  if (view.status === "loading") return <Loading label="Carregando sua conta…" />;
  if (view.status === "error") {
    const retry = () => void revalidate().then(() => refetch());
    if (view.error instanceof TorresIdentityCleanupError) return <Blocked onRetry={retry} />;
    return <Problem title="Não foi possível carregar sua conta" message={describeAuthStateError(torresErrorKind(view.error))} onRetry={retry} />;
  }
  return <AppTree key={torresAreaKey(session, { accountId: view.identity.account.id, sessionId: view.identity.session.id })} current={{ session, identity: view.identity }} />;
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="flex min-h-dvh items-center justify-center bg-canvas p-6">{children}</div>;
}

function Loading({ label }: { label: string }) {
  return (
    <Centered>
      <LoadingSpinner label={label} />
    </Centered>
  );
}

function Blocked({ onRetry }: { onRetry: () => void }) {
  return (
    <Problem
      title="Sessão bloqueada"
      message="Não foi possível encerrar a sessão anterior neste aparelho. Nenhum conteúdo protegido é exibido até o encerramento ser concluído."
      onRetry={onRetry}
    />
  );
}

function Problem({ title, message, onRetry }: { title: string; message: string; onRetry: () => void }) {
  return (
    <Centered>
      <div className="surface w-full max-w-md space-y-4 p-8 text-center">
        <h1 className="text-lg font-semibold text-foreground">{title}</h1>
        <p role="alert" className="text-sm text-muted-foreground">
          {message}
        </p>
        <Button type="button" className="w-full" onClick={onRetry}>
          Tentar novamente
        </Button>
      </div>
    </Centered>
  );
}
