/**
 * Conexões do papel da API nas homologações (P1.7.4d). SÓ PARA TESTES.
 *
 * `torres_homolog_api` foi provisionado com `CONNECTION LIMIT 5` (docs/backend-database-roles.md). O limite é do
 * PAPEL, no servidor inteiro: vale para a soma de todas as conexões abertas com ele ao mesmo tempo, de qualquer suíte.
 * Acima dele, o PostgreSQL recusa a conexão (`FATAL 53300 too many connections for role`), a API responde 503 e o teste
 * falha por um motivo que não é do produto (P1.7.4c).
 *
 * Estratégia:
 * 1. Execução SERIAL: uma suíte por vez (o runner aprovado chama o vitest com `--no-file-parallelism`, que fixa
 *    `maxWorkers = 1`). Toda suíte que usa o papel da API chama `assertSerialHomologation()` no início do `beforeAll`,
 *    antes de criar qualquer banco: execução paralela é recusada (falha fechada), nunca tolerada.
 * 2. Orçamento por suíte: pool da API (`HOMOLOG_API_POOL_MAX`) + clientes diretos com o papel da API ≤ limite.
 * Os dois juntos garantem no máximo 5 conexões do papel ao mesmo tempo. Cobrado por
 * tests/server/homologation-api-architecture.test.ts.
 */

/** `CONNECTION LIMIT` de `torres_homolog_api` (provisionamento manual; conferido em 2026-12-23: rolconnlimit = 5). */
export const HOMOLOG_API_ROLE_CONNECTION_LIMIT = 5;

/** Pool da API em toda homologação (`DATABASE_POOL_MAX`): deixa folga para um cliente direto dentro do limite. */
export const HOMOLOG_API_POOL_MAX = "4";

export class HomologationConcurrencyError extends Error {
  constructor(detail: string) {
    super(
      `Homologação com o papel da API exige execução serial (uma suíte por vez: vitest --no-file-parallelism ou ` +
        `--maxWorkers=1), porque o papel aceita só ${HOMOLOG_API_ROLE_CONNECTION_LIMIT} conexões no total. ${detail} ` +
        "Nada foi criado.",
    );
    this.name = "HomologationConcurrencyError";
  }
}

/** Configuração do worker do vitest (interna, mas é a única fonte do paralelismo efetivo dentro da suíte). */
function currentWorkerConfig(): unknown {
  return (globalThis as { __vitest_worker__?: { config?: unknown } }).__vitest_worker__?.config;
}

/**
 * Recusa a suíte se o vitest puder executar outra suíte ao mesmo tempo (`maxWorkers` diferente de 1, ou desconhecido).
 * Chamar como PRIMEIRA instrução do `beforeAll`, antes de criar banco ou conexão.
 */
export function assertSerialHomologation(workerConfig: unknown = currentWorkerConfig()): void {
  const maxWorkers = (workerConfig as { maxWorkers?: unknown } | null | undefined)?.maxWorkers;
  if (maxWorkers === 1) return;
  throw new HomologationConcurrencyError(
    maxWorkers === undefined ? "Não foi possível confirmar a execução serial (maxWorkers ausente)." : `maxWorkers = ${JSON.stringify(maxWorkers)}.`,
  );
}
