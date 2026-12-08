import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { TorresAuthDevStatus } from "@/app/torres/torres-auth-dev-status";
import { describeAuthStateError } from "@/app/torres/torres-forms";
import {
  createTorresLocationStore,
  resolveTorresNavigation,
  torresAreaKey,
  type TorresAccess,
  type TorresLocationStore,
} from "@/app/torres/torres-routes";
import {
  TorresLoginScreen,
  TorresPanel,
  TorresPlatformHomeScreen,
  TorresTenantHomeScreen,
  TorresTenantSelectionScreen,
} from "@/app/torres/torres-screens";

/**
 * Aplicação do modo Torres (P1.4.3.4c.4; telas mínimas na P1.4.3.4c.5): guards e
 * destinos, sem roteador externo. A tela vem SÓ de
 * `resolveTorresNavigation(state, ...)`; o endereço é apenas sincronizado depois
 * (efeito com `replaceState`), então um endereço digitado nunca escolhe o
 * conteúdo. As áreas protegidas usam `key` = identidade + empresa: outra empresa
 * monta uma árvore nova.
 */

/** Sem `window` (renderização no servidor/testes): endereço vazio e imutável. */
const NO_LOCATION: TorresLocationStore = Object.freeze({
  subscribe: () => () => undefined,
  getSnapshot: () => "",
  replace: () => undefined,
});

export function TorresApp() {
  const { state } = useTorresAuth();
  const store = useMemo(() => (typeof window === "undefined" ? NO_LOCATION : createTorresLocationStore(window)), []);
  const address = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { access, redirectTo } = resolveTorresNavigation(state, address);

  useEffect(() => {
    if (redirectTo !== null) store.replace(redirectTo);
  }, [redirectTo, store]);

  return (
    <>
      <TorresScreen access={access} />
      <TorresAuthDevStatus />
    </>
  );
}

function TorresScreen({ access }: { access: TorresAccess }) {
  switch (access.screen) {
    case "loading":
      return (
        <TorresPanel title="Carregando">
          <p role="status">{access.reason === "initializing" ? "Verificando a sessão…" : "Atualizando a sessão…"}</p>
        </TorresPanel>
      );
    case "error":
      return (
        <TorresPanel title="Não foi possível verificar a sessão">
          <p role="alert">{describeAuthStateError(access.error)}</p>
          <p>Nenhum dado protegido é exibido.</p>
          <RetryButton />
        </TorresPanel>
      );
    case "blocked":
      return (
        <TorresPanel title="Sessão bloqueada">
          <p role="alert">
            A limpeza dos dados da sessão anterior falhou. Nenhum conteúdo protegido é exibido até ela ser concluída.
          </p>
          <RetryButton />
        </TorresPanel>
      );
    case "route":
      switch (access.route) {
        case "login":
          return <TorresLoginScreen lastError={access.lastError} />;
        case "tenant-selection":
          return <TorresTenantSelectionScreen key={torresAreaKey(access.session)} stale={access.stale} />;
        case "tenant-home":
          return <TorresTenantHomeScreen key={torresAreaKey(access.session)} session={access.session} stale={access.stale} />;
        case "platform-home":
          return <TorresPlatformHomeScreen key={torresAreaKey(access.session)} stale={access.stale} />;
      }
  }
}

function RetryButton() {
  const { revalidate } = useTorresAuth();
  return (
    <button type="button" onClick={() => void revalidate()}>
      Tentar novamente
    </button>
  );
}
