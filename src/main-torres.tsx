import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { TorresAuthRuntime } from "@/app/torres";
import { getAuthProvider } from "@/config/auth-mode";
import { clearChunkReloadFlag, installChunkRecovery } from "@/shared/lib/chunk-load-recovery";
import "@/styles/globals.css";

/**
 * Entrada do aplicativo no modo de autenticação Torres (P1.4.3.4c.2; aplicativo
 * completo na P1.5.3.3, regra B1 revisada).
 *
 * Carregada SÓ com `VITE_AUTH_PROVIDER=torres`, no servidor de desenvolvimento ou no build
 * de produção próprio (`npm run build:torres`). O plugin `torres:auth-entry` de vite.config.ts
 * troca a entrada no HTML.
 * Usa o roteador, os layouts e os guards do aplicativo, mas NUNCA alcança o
 * Supabase, nem por import dinâmico (tests/unit/config/main-torres-entry.test.ts).
 *
 * O runtime é criado UMA vez por carregamento deste módulo, fora do React: as
 * montagens e remontagens (inclusive as duplas do StrictMode) recebem a mesma
 * instância. `dispose()` é definitivo e NÃO é chamado em desmontagem.
 *
 * O aplicativo é importado só DEPOIS de conferir o modo: com outro provedor, a entrada
 * recusa sem carregar nada dele.
 *
 * `TorresAuthProvider` (P1.4.3.4c.3) recebe a instância, inicia o controlador
 * e revalida a sessão. `TorresApp` monta o aplicativo.
 */

if (getAuthProvider() !== "torres") {
  throw new Error("src/main-torres.tsx só pode ser carregada com VITE_AUTH_PROVIDER=torres (desenvolvimento ou npm run build:torres).");
}

if (import.meta.env.PROD) {
  installChunkRecovery();
  clearChunkReloadFlag();
  // Sem service worker o aplicativo funciona igual: a falha não impede a abertura.
  void import("@/app/torres/torres-pwa").then((pwa) => pwa.registerTorresServiceWorker()).catch(() => undefined);
}

const { createTorresAuthRuntime, TorresApp, TorresAuthProvider } = await import("@/app/torres");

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
