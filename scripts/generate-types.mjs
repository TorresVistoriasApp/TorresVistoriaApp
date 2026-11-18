/**
 * Gera tipos TypeScript a partir do schema do backend.
 * Valida destino antes de chamar a CLI (sem inferir apenas de TORRES_ENV).
 *
 * Uso:
 *   npm run db:types              — remoto (link ou DB_PROJECT_ID alinhados)
 *   npm run db:types -- --local   — Postgres local (exige TORRES_DB_TYPES_LOCAL=1)
 */
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DB_TYPES_LOCAL_CONFIRM_ENV,
  evaluateDbTypesDestination,
} from "./lib/db-types-guard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const localMode = process.argv.includes("--local");

const destination = evaluateDbTypesDestination({
  repoRoot: root,
  localMode,
});

if (!destination.ok) {
  console.error(destination.message);
  process.exit(1);
}

let cliCommand;
if (destination.mode === "local") {
  cliCommand = "npx supabase gen types typescript --local";
} else {
  cliCommand = `npx supabase gen types typescript --project-id ${destination.projectRef}`;
}

const output = execSync(cliCommand, {
  encoding: "utf8",
  cwd: root,
});

const header = `/**
 * Tipos gerados a partir do schema do backend.
 * Regenerar: npm run db:types
 */

`;

writeFileSync(join(root, "src/infra/supabase/database.types.ts"), header + output, "utf8");
console.log("src/infra/supabase/database.types.ts atualizado");
if (destination.mode === "local") {
  console.log(`Modo: local (${DB_TYPES_LOCAL_CONFIRM_ENV} confirmado).`);
} else {
  console.log("Modo: remoto (destino validado contra link/DB_PROJECT_ID e produção versionada).");
}
