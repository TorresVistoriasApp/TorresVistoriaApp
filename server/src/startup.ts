import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.ts";
import type { ApiConfig } from "./config/env.ts";
import type { Database } from "./infra/database/postgres.ts";
import {
  RuntimeRoleRejectedError,
  verifyRuntimeDatabaseRole,
  type RuntimeRoleVerdict,
} from "./infra/database/runtime-role-guard.ts";

/**
 * Preparação da API antes de aceitar requisições (P1.5.1).
 *
 * Ordem: monta a aplicação → `ready()` (plugins e hooks de inicialização) → verifica UMA vez o papel de
 * banco da conexão da API (runtime-role-guard.ts) → só então main.ts chama `listen`.
 *
 * Falha fechada:
 * - papel incompatível OU verificação inconclusiva (banco fora do ar, erro, resultado inesperado) → a
 *   aplicação é fechada e `RuntimeRoleRejectedError` é lançado; nada escuta na porta. Diferente do
 *   comportamento anterior, banco indisponível na subida agora IMPEDE a subida (o orquestrador reinicia);
 * - banco configurado mas sem `app.db` → recusado (não há como provar nada).
 * Sem DATABASE_URL (só development/test; production a exige) não há conexão a proteger.
 *
 * Os logs registram só o código e as categorias, nunca papel, URL ou valores.
 */

export interface PrepareApiDependencies {
  buildApp(options: { config: ApiConfig }): Promise<FastifyInstance>;
  verifyDatabaseRole(db: Pick<Database, "query">): Promise<RuntimeRoleVerdict>;
}

const DEFAULT_DEPENDENCIES: PrepareApiDependencies = {
  buildApp: (options) => buildApp(options),
  verifyDatabaseRole: verifyRuntimeDatabaseRole,
};

export async function prepareApi(config: ApiConfig, dependencies: PrepareApiDependencies = DEFAULT_DEPENDENCIES): Promise<FastifyInstance> {
  const app = await dependencies.buildApp({ config });
  try {
    await app.ready();
    if (config.database !== null || app.db !== null) {
      const verdict: RuntimeRoleVerdict = app.db
        ? await dependencies.verifyDatabaseRole(app.db)
        : { ok: false, reasons: ["verification_failed"] };
      if (!verdict.ok) {
        app.log.error({ code: "DATABASE_ROLE_REJECTED", reasons: verdict.reasons }, "database runtime role rejected; refusing to start");
        throw new RuntimeRoleRejectedError(verdict.reasons);
      }
      app.log.info({ code: "DATABASE_ROLE_VERIFIED" }, "database runtime role verified");
    }
    return app;
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
}
