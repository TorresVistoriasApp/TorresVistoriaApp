import { QueryClient } from "@tanstack/react-query";
import { clearTorresLocalData, endTorresLocalSession, recordTorresExit, settleTorresExits } from "@/app/torres/torres-local-data";
import { isTorresIdentityQueryKey } from "@/app/torres/torres-identity";
import { createTorresAuthController, type TorresAuthController, type TorresAuthPort } from "@/core/auth/torres";
import { createTorresAuthApi, onTorresSessionMismatch } from "@/infra/torres-api";
import { clearSessionMemory } from "@/shared/lib/session-memory";
import { suspendTorresStorage } from "@/shared/lib/session-storage";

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
 * controlador): cancela as consultas em andamento, limpa TODO o cache do React
 * Query do modo Torres e fecha o espaço local, antes de o controlador publicar o
 * estado novo. Rascunhos e filas só são APAGADOS na saída pedida (`signed_out`);
 * nos outros motivos ficam guardados para a mesma conta e empresa (P1.5.3.4). Se a limpeza falhar, o erro chega ao controlador, que publica `cleanup_failed`
 * (sem principal) e tenta de novo na próxima transição.
 *
 * NÃO chama `runSessionCleanup()` (src/core/auth/session-cleanup.ts): o registro
 * é do fluxo Supabase, global do módulo e com tarefas de outros subsistemas. Ver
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
  /**
   * Outra sessão detectada pela identidade (outra conta, ou login novo em outra aba):
   * limpa as memórias, menos a própria consulta de identidade, e fecha o espaço local
   * da anterior, preservando o que ela guardou.
   */
  endPreviousSession(): Promise<void>;
  /** Descarte definitivo (fim da página/testes): cancela requisições e limpa o cache. Idempotente. */
  dispose(): void;
}

export interface TorresAuthRuntimeOptions {
  /** Implementação da porta. Padrão: cliente real `createTorresAuthApi()`. */
  api?: TorresAuthPort;
  /** Saída pedida: apaga os dados locais da conta. Padrão: `clearTorresLocalData`. */
  clearLocalData?: () => Promise<void>;
  /** Demais fins de sessão: fecha o espaço e preserva. Padrão: `endTorresLocalSession`. */
  endLocalSession?: () => Promise<void>;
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
  clearSessionMemory();
  await queryClient.cancelQueries();
  queryClient.clear();
}

/** Como `clearTorresQueryCache`, preservando a consulta de identidade em andamento. */
export async function clearTorresAccountCache(queryClient: QueryClient): Promise<void> {
  clearSessionMemory();
  const predicate = ({ queryKey }: { queryKey: readonly unknown[] }) => !isTorresIdentityQueryKey(queryKey);
  await queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });
  queryClient.getMutationCache().clear();
}

export function createTorresAuthRuntime(options: TorresAuthRuntimeOptions = {}): TorresAuthRuntime {
  const port = options.api ?? createTorresAuthApi();
  // "Sair" fica registrado no aparelho antes de falar com o servidor: se a limpeza for interrompida, ela é retomada.
  const api: TorresAuthPort = {
    getSession: (request) => port.getSession(request),
    login: (input, request) => port.login(input, request),
    verifyMfa: (proof, request) => port.verifyMfa(proof, request),
    switchTenant: (tenantId, request) => port.switchTenant(tenantId, request),
    logout: (request) => recordTorresExit(() => port.logout(request)),
  };
  const clearLocalData = options.clearLocalData ?? clearTorresLocalData;
  const endLocalSession = options.endLocalSession ?? endTorresLocalSession;
  const queryClient = createTorresQueryClient();
  let disposed = false;

  const controller = createTorresAuthController({
    api,
    // Os quatro motivos encerram a sessão anterior e esvaziam as memórias. Só a saída pedida apaga o trabalho local.
    onBoundary: async ({ reason }) => {
      await clearTorresQueryCache(queryClient);
      await (reason === "signed_out" ? clearLocalData() : endLocalSession());
    },
    beforePublish: async ({ authenticated }) => {
      try {
        await settleTorresExits({ kind: authenticated ? "signed_in" : "signed_out" });
      } catch (error) {
        suspendTorresStorage();
        throw error;
      }
    },
  });

  // Outra aba trocou a sessão do navegador: perguntar ao servidor em vez de esperar o próximo foco.
  const stopListening = onTorresSessionMismatch(() => {
    // O cookie já é de outra sessão: o espaço desta fica bloqueado até a identidade ser confirmada de novo.
    suspendTorresStorage();
    void controller.revalidate();
  });

  return Object.freeze({
    controller,
    queryClient,
    async endPreviousSession() {
      await clearTorresAccountCache(queryClient);
      await endLocalSession();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopListening();
      controller.dispose();
      queryClient.clear();
    },
  });
}
