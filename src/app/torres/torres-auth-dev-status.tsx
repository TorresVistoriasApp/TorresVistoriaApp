import { useTorresAuth } from "@/app/torres/torres-auth-context";

/**
 * Indicador de desenvolvimento do modo Torres (P1.4.3.4c.3): mostra só o estado
 * do controlador vindo do provider. NÃO é tela de login, de seleção de empresa
 * nem área autenticada (essas vêm nas próximas etapas).
 */
export function TorresAuthDevStatus() {
  const { state, pendingOperation } = useTorresAuth();
  const detail =
    state.status === "authenticated"
      ? state.stale
        ? `sessão possivelmente desatualizada (${state.stale})`
        : null
      : state.status === "unauthenticated"
        ? state.lastError
        : state.status === "error"
          ? state.error
          : state.status === "transitioning"
            ? state.reason
            : null;

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", maxWidth: 560, margin: "64px auto", padding: "0 24px", lineHeight: 1.5 }}>
      <h1 style={{ fontSize: 20 }}>Modo de autenticação Torres (desenvolvimento)</h1>
      <p>
        Estado da autenticação: <code>{state.status}</code>
        {detail ? (
          <>
            {" "}
            (<code>{detail}</code>)
          </>
        ) : null}
      </p>
      {pendingOperation ? (
        <p>
          Operação em andamento: <code>{pendingOperation}</code>
        </p>
      ) : null}
      <p style={{ color: "#555", fontSize: 14 }}>
        As funcionalidades de vistoria ainda não foram implementadas no modo Torres.
      </p>
    </main>
  );
}
