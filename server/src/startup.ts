import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.ts";
import type { ApiConfig } from "./config/env.ts";
import type { Database } from "./infra/database/postgres.ts";
import { RequiredSchemaRejectedError, verifyRequiredSchema, type RequiredSchemaVerdict } from "./infra/database/required-schema-guard.ts";
import {
  RuntimeRoleRejectedError,
  verifyRuntimeDatabaseRole,
  type RuntimeRoleVerdict,
} from "./infra/database/runtime-role-guard.ts";

/**
 * Preparação da API antes de aceitar requisições (P1.5.1).
 *
 * Ordem: monta a aplicação → `ready()` (plugins e hooks de inicialização) → verifica UMA vez o papel de
 * banco da conexão da API (runtime-role-guard.ts) e as migrations que esta versão exige (required-schema-guard.ts) →
 * só então main.ts chama `listen`.
 *
 * Falha fechada:
 * - papel incompatível OU verificação inconclusiva (banco fora do ar, erro, resultado inesperado) → a
 *   aplicação é fechada e `RuntimeRoleRejectedError` é lançado; nada escuta na porta. Diferente do
 *   comportamento anterior, banco indisponível na subida agora IMPEDE a subida (o orquestrador reinicia);
 * - banco configurado mas sem `app.db` → recusado (não há como provar nada).
 * - migration obrigatória ausente, ou verificação inconclusiva → `RequiredSchemaRejectedError`, do mesmo modo.
 * Sem DATABASE_URL (só development/test; production a exige) não há conexão a proteger.
 *
 * Os logs registram só o código e as categorias, nunca papel, URL ou valores.
 */

export interface PrepareApiDependencies {
  buildApp(options: { config: ApiConfig }): Promise<FastifyInstance>;
  verifyDatabaseRole(db: Pick<Database, "query">): Promise<RuntimeRoleVerdict>;
  /** Ausente só em testes de homologação que aplicam um subconjunto das migrations. A API real usa sempre o padrão. */
  verifySchema?(db: Pick<Database, "query">): Promise<RequiredSchemaVerdict>;
}

const DEFAULT_DEPENDENCIES: PrepareApiDependencies = {
  buildApp: (options) => buildApp(options),
  verifyDatabaseRole: verifyRuntimeDatabaseRole,
  verifySchema: verifyRequiredSchema,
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
      if (app.db && dependencies.verifySchema) {
        const schema = await dependencies.verifySchema(app.db);
        if (!schema.ok) {
          app.log.error({ code: "DATABASE_SCHEMA_REJECTED", reason: schema.reason }, "required migrations not verified; refusing to start");
          throw new RequiredSchemaRejectedError(schema.reason);
        }
      }
    }
    return app;
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
}
