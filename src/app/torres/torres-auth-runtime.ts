import { QueryClient } from "@tanstack/react-query";
import { createTorresAuthController, type TorresAuthController, type TorresAuthPort } from "@/core/auth/torres";
import { createTorresAuthApi } from "@/infra/torres-api";

/**
 * Composição da autenticação Torres (P1.4.3.4c.1).
 *
 * Junta o controlador puro (`src/core/auth/torres`) ao cliente HTTP real
 * (`src/infra/torres-api`) e a um React Query PRÓPRIO do modo Torres. Não importa
 * Supabase, os providers atuais nem o `queryClient` compartilhado
 * (`src/infra/query/query-client.ts`).
 *
 * Ciclo de vida: o ponto de entrada do modo Torres (P1.4.3.4c.2) chama
 * `createTorresAuthRuntime()` UMA vez por carregamento da página, fora do React,
 * e a árvore React recebe a instância pronta. Montagens e remontagens (inclusive
 * as duplas do StrictMode) reutilizam o mesmo controlador; `dispose()` é
 * definitivo e só cabe no descarte da página. Esta fábrica não guarda instância
 * em variável de módulo: cada chamada cria uma instância independente.
 *
 * Fronteira de identidade/empresa (`onBoundary`, os quatro motivos do
 * controlador): cancela as consultas em andamento e limpa TODO o cache do React
 * Query do modo Torres, antes de o controlador publicar o estado novo. Se a
 * limpeza falhar, o erro chega ao controlador, que publica `cleanup_failed`
 * (sem principal) e tenta de novo na próxima transição.
 *
 * NÃO chama `runSessionCleanup()` (src/core/auth/session-cleanup.ts): o registro
 * é global do módulo, executa tarefas de outros subsistemas (hoje só o apagamento
 * de TODOS os rascunhos offline, registrado pela árvore Supabase) e engole as
 * falhas, o que quebraria o contrato de `cleanup_failed`. Ver
 * docs/frontend-torres-api.md.
 *
 * Nada aqui guarda credenciais, token ou cookie: a sessão é só o cookie
 * `HttpOnly` do backend, e o estado exposto é o do controlador.
 */

export interface TorresAuthRuntime {
  /** Controlador da sessão Torres desta página. */
  readonly controller: TorresAuthController;
  /** React Query exclusivo do modo Torres (limpo a cada fronteira). */
  readonly queryClient: QueryClient;
  /** Descarte definitivo (fim da página/testes): cancela requisições e limpa o cache. Idempotente. */
  dispose(): void;
}

export interface TorresAuthRuntimeOptions {
  /** Implementação da porta. Padrão: cliente real `createTorresAuthApi()`. */
  api?: TorresAuthPort;
}

/** Instância NOVA de React Query para o modo Torres (mesmos padrões do produto atual). */
export function createTorresQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        retry: 1,
        refetchOnWindowFocus: false,
      },
    },
  });
}

/**
 * Limpeza de fronteira: cancela consultas em andamento (para que uma resposta da
 * sessão/empresa anterior não volte ao cache) e esvazia consultas e mutações.
 */
export async function clearTorresQueryCache(queryClient: QueryClient): Promise<void> {
  await queryClient.cancelQueries();
  queryClient.clear();
}

export function createTorresAuthRuntime(options: TorresAuthRuntimeOptions = {}): TorresAuthRuntime {
  const api = options.api ?? createTorresAuthApi();
  const queryClient = createTorresQueryClient();
  let disposed = false;

  const controller = createTorresAuthController({
    api,
    // Os quatro motivos (tenant_changed, signed_in, signed_out, session_ended)
    // invalidam todos os dados da sessão/empresa anterior: a limpeza é a mesma.
    onBoundary: () => clearTorresQueryCache(queryClient),
  });

  return Object.freeze({
    controller,
    queryClient,
    dispose() {
      if (disposed) return;
      disposed = true;
      controller.dispose();
      queryClient.clear();
    },
  });
}
