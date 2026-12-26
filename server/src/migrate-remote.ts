import { ConfigError, loadRemoteMigrationConfig } from "./config/env.ts";
import { MigrationManifestError } from "./infra/database/migration-manifest.ts";
import {
  assertPlanId,
  getRemoteMigrationStatus,
  RemoteMigrationError,
  RemoteMigrationFailedError,
  runRemoteMigrations,
} from "./infra/database/remote-migrations.ts";

/**
 * CLI de migrations em production (docs/backend-migrations.md, "Migrations remotas").
 *
 *   status            confere destino e papel, lista as pendentes e mostra o identificador do plano (somente leitura)
 *   up --plan <id>    aplica exatamente o plano mostrado por status
 *
 * Não há `down`: em production corrige-se com uma migration nova ou restaurando um backup.
 * Não lê `.env`: as variáveis chegam pelo ambiente do processo.
 */

const USAGE = "Uso: migrate:remote <status | up --plan <identificador>>";

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;

  if (command === "down") throw new RemoteMigrationError("down não existe em production. Corrija com uma migration nova ou restaure um backup.");

  if (command === "status" && rest.length === 0) {
    const plan = await getRemoteMigrationStatus({ config: loadRemoteMigrationConfig(process.env) });
    console.log("Destino, certificado e papel conferidos.");
    console.log(`Aplicadas: ${plan.applied.length}. Pendentes: ${plan.pending.length}.`);
    for (const migration of plan.pending) console.log(`[pendente] ${migration.name} sha256=${migration.sha256}`);
    console.log(`Plano: ${plan.id}`);
    return;
  }

  if (command === "up" && (rest.length === 0 || (rest.length === 2 && rest[0] === "--plan"))) {
    const planId = assertPlanId(rest[1]);
    const result = await runRemoteMigrations({
      config: loadRemoteMigrationConfig(process.env),
      planId,
      onApplied: (name) => console.log(`[aplicada] ${name}`),
    });
    console.log(result.applied.length === 0 ? "Nada a executar." : `Concluído: ${result.applied.length} migration(s) aplicada(s).`);
    return;
  }

  console.error(USAGE);
  process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const known =
    error instanceof ConfigError || error instanceof MigrationManifestError || error instanceof RemoteMigrationError || error instanceof RemoteMigrationFailedError;
  // Erro inesperado: nenhum detalhe, porque a mensagem poderia citar valores.
  console.error(known ? (error as Error).message : "Falha inesperada nas migrations remotas.");
  process.exitCode = 1;
});
