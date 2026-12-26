import { ConfigError, loadMigrationConfig } from "./config/env.ts";
import {
  createMigrationFile,
  getMigrationStatus,
  MigrationTargetError,
  runMigrations,
  type MigrationLogger,
} from "./infra/database/migrations.ts";
import { MigrationManifestError, updateMigrationManifest } from "./infra/database/migration-manifest.ts";
import { serializeError } from "./infra/logging/sanitize.ts";

/**
 * CLI de migrations (execução explícita; a API nunca migra no startup).
 *
 *   up                 aplica as pendentes
 *   down [--count N]   reverte N (padrão 1)
 *   status             arquivos × histórico (somente leitura)
 *   create <nome>      cria um arquivo SQL vazio (não acessa banco)
 *   manifest           registra no manifesto SHA-256 as migrations novas (não acessa banco)
 *
 * Único ponto, além de main.ts, que lê `process.env`.
 *
 * P1.5.1: conecta SÓ pela `MIGRATION_DATABASE_URL` (papel dono da estrutura). A `DATABASE_URL`
 * da API (papel restrito de execução) nunca é usada aqui, nem como alternativa: sem a variável
 * de migrations, o comando falha.
 */

const USAGE = "Uso: migrate <up | down [--count N] | status | create <nome> | manifest>";

const logger: MigrationLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

function parseCount(args: string[]): number | undefined {
  const index = args.indexOf("--count");
  if (index === -1) return undefined;
  const value = Number(args[index + 1]);
  if (!Number.isInteger(value) || value < 1) throw new MigrationTargetError("--count deve ser um inteiro positivo.");
  return value;
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;

  if (command === "create") {
    const file = await createMigrationFile(rest[0] ?? "");
    console.log(`Migration criada: ${file}`);
    return;
  }

  if (command === "manifest") {
    const added = await updateMigrationManifest();
    console.log(added.length === 0 ? "Manifesto conferido: nada a acrescentar." : `Acrescentadas ao manifesto: ${added.join(", ")}`);
    return;
  }

  if (command !== "up" && command !== "down" && command !== "status") {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const database = loadMigrationConfig(process.env);

  if (command === "status") {
    const status = await getMigrationStatus({ config: database });
    console.log(`Destino local verificado: ${status.target.host}:${status.target.port}`);
    for (const entry of status.entries) {
      console.log(`${entry.appliedAt ? "[aplicada]" : "[pendente]"} ${entry.name}${entry.appliedAt ? ` (${entry.appliedAt})` : ""}`);
    }
    for (const orphan of status.orphans) console.log(`[sem arquivo] ${orphan}`);
    if (status.entries.length === 0) console.log("Nenhuma migration encontrada.");
    return;
  }

  const count = parseCount(rest);
  const result = await runMigrations({
    config: database,
    direction: command,
    ...(count !== undefined ? { count } : {}),
    logger,
  });
  console.log(`Destino local verificado: ${result.target.host}:${result.target.port}`);
  console.log(
    result.migrations.length === 0
      ? "Nada a executar."
      : `${command === "up" ? "Aplicadas" : "Revertidas"}: ${result.migrations.join(", ")}`,
  );
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof MigrationTargetError || error instanceof MigrationManifestError) {
    console.error(error.message);
  } else {
    console.error("Falha nas migrations.", JSON.stringify(serializeError(error)));
  }
  process.exitCode = 1;
});
