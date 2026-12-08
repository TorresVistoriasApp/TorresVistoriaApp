import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createTorresAuthRuntime, TorresApp, TorresAuthProvider, type TorresAuthRuntime } from "@/app/torres";
import { getAuthProvider } from "@/config/auth-mode";

/**
 * Entrada isolada do modo de autenticação Torres (P1.4.3.4c.2, regra B1).
 *
 * Carregada SÓ pelo servidor de desenvolvimento com `VITE_AUTH_PROVIDER=torres`
 * (plugin `torres:auth-entry` em vite.config.ts, que troca a entrada no HTML).
 * Não importa `main.tsx`, `bootstrap`, o roteador, nada do Supabase nem o
 * `queryClient` compartilhado. Não usa armazenamento do navegador.
 *
 * O runtime é criado UMA vez por carregamento deste módulo, fora do React: as
 * montagens e remontagens (inclusive as duplas do StrictMode) recebem a mesma
 * instância. `dispose()` é definitivo e NÃO é chamado em desmontagem.
 *
 * `TorresAuthProvider` (P1.4.3.4c.3) recebe a instância, inicia o controlador
 * e revalida a sessão. `TorresApp` (P1.4.3.4c.4) aplica os guards e os destinos;
 * login, seleção de empresa e áreas autenticadas ainda são marcadores.
 */

if (getAuthProvider() !== "torres") {
  throw new Error("src/main-torres.tsx só pode ser carregada com VITE_AUTH_PROVIDER=torres no servidor de desenvolvimento.");
}

const runtime: TorresAuthRuntime = createTorresAuthRuntime();

const container = document.getElementById("root");
if (!container) throw new Error("Elemento #root não encontrado.");

createRoot(container).render(
  <StrictMode>
    <TorresAuthProvider runtime={runtime}>
      <TorresApp />
    </TorresAuthProvider>
  </StrictMode>,
);
