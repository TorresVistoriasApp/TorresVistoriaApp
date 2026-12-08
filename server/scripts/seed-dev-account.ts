import { randomUUID } from "node:crypto";
import pg from "pg";
import { ConfigError } from "../../server/src/config/env.ts";
import { getMigrationStatus } from "../../server/src/infra/database/migrations.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import {
  describeUnexpectedSeedError,
  runDevSeed,
  SeedRefusedError,
  type DevSeedDependencies,
} from "./seed-dev-account-core.ts";

/**
 * CLI do seed de conta de DESENVOLVIMENTO (P1.4.3.4c.7). Ver docs/backend-dev-seed.md.
 *
 * A partir de server/ (lê server/.env como a API; variáveis do processo têm precedência):
 *   node --env-file-if-exists=.env scripts/seed-dev-account.ts --email dev@exemplo.test --tenant "Empresa Dev:SUPER_ADMIN"
 *
 * Só executa quando chamado diretamente (`import.meta.main`): importar este
 * módulo (testes) não lê ambiente, não abre terminal e não conecta.
 */

export function realSeedDependencies(): DevSeedDependencies {
  return {
    argv: process.argv.slice(2),
    env: process.env,
    input: process.stdin,
    output: process.stdout,
    getMigrationStatus: (options) => getMigrationStatus(options),
    createClient: (clientConfig) => new pg.Client(clientConfig),
    createHasher: (config) => createPasswordHasher({ config: config.passwordHashing }),
    newId: () => randomUUID(),
  };
}

if (import.meta.main) {
  runDevSeed(realSeedDependencies()).catch((error: unknown) => {
    // ConfigError e SeedRefusedError nunca repetem valores; o resto: só nome e código.
    console.error(error instanceof SeedRefusedError || error instanceof ConfigError ? error.message : describeUnexpectedSeedError(error));
    process.exitCode = 1;
  });
}
