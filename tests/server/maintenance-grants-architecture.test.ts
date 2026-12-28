import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.6.8 — papel técnico da manutenção das fotos (`torres_maintenance`) pelo TEXTO das migrations e do código,
 * sem banco: privilégios exatos e mínimos, conferência do papel antes de conceder, Down simétrico, e a rotina
 * isolada da API (processo próprio, conexão própria, nenhuma rota).
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const source = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");
const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ");

async function migrations() {
  const files = await listMigrationFiles();
  return files.map((name) => {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8");
    const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
    return { name, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
  });
}

const grantsTo = (sql: string, verb: "GRANT" | "REVOKE") =>
  [...sql.matchAll(new RegExp(`${verb} ([^;]+?) ON ([^;]+?) ${verb === "GRANT" ? "TO" : "FROM"} torres_maintenance\\b([^;]*);`, "gi"))].map(
    (match) => `${match[1]!.trim()} ON ${match[2]!.trim()}${match[3]!.trim() ? ` ${match[3]!.trim()}` : ""}`,
  );

describe("privilégios do papel da manutenção (torres_maintenance)", () => {
  it("só as migrations da P1.6.8 e das emissões de laudo (Bloco 4A) concedem a torres_maintenance, e exatamente o mínimo", async () => {
    const all = await migrations();
    const granting = all.filter(({ up }) => /TO torres_maintenance\b/i.test(up)).map(({ name }) => name);
    expect(granting).toEqual(["20261224090000000_add-vistoria-photo-maintenance", "20261228120000000_create-vistoria-laudo-emissions"]);
    // Bloco 4A: identificação e integridade dos laudos, sem número, código, digest ou autor; só o controle das emissões.
    const emissions = all.find(({ name }) => name === granting[1])!;
    expect(grantsTo(emissions.up, "GRANT")).toEqual([
      "SELECT (id, tenant_id, inspection_id, object_key, state, created_at, file_status, file_checked_at, check_attempts, next_check_at, last_failure) ON vistoria.inspection_laudo_emissions",
      "UPDATE (state, file_status, file_checked_at, check_attempts, next_check_at, last_failure) ON vistoria.inspection_laudo_emissions",
      "SELECT (id, tenant_id, object_key, size_bytes, sha256) ON vistoria.inspection_laudos",
    ]);
    expect(grantsTo(emissions.down, "REVOKE").sort()).toEqual(grantsTo(emissions.up, "GRANT").sort());
    const migration = all.find(({ name }) => name === granting[0])!;
    expect(grantsTo(migration.up, "GRANT")).toEqual([
      "USAGE ON SCHEMA tenancy, vistoria",
      "SELECT (id) ON tenancy.tenants",
      "SELECT (id, tenant_id, inspection_id, object_key, created_at, stored_at, deleted_at, purged_at, purge_attempts, purge_next_at, purge_failure) ON vistoria.inspection_photos",
      "UPDATE (deleted_at, purged_at, purge_attempts, purge_next_at, purge_failure) ON vistoria.inspection_photos",
    ]);
    // Sem autor (deleted_by_account_id), sem conteúdo (sha256, categoria) e sem INSERT/DELETE.
    for (const grant of grantsTo(migration.up, "GRANT")) {
      expect(grant).not.toMatch(/\b(INSERT|DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL)\b|deleted_by_account_id|sha256|category|WITH GRANT OPTION/i);
    }
  });

  it("Up confere o papel ANTES de conceder; Down revoga exatamente o mesmo e não remove o papel", async () => {
    const migration = (await migrations()).find(({ name }) => name.endsWith("_add-vistoria-photo-maintenance"))!;
    const guard = migration.up.search(/rolname = 'torres_maintenance'/);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(migration.up.search(/\bGRANT\b/));
    expect(guard).toBeLessThan(migration.up.search(/\bALTER TABLE\b/));
    for (const attribute of ["rolcanlogin", "rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolreplication"]) {
      expect(migration.up, attribute).toContain(`maintenance_role.${attribute}`);
    }
    expect(migration.up).toContain("pg_catalog.pg_auth_members m WHERE m.member = maintenance_role.oid");
    expect(grantsTo(migration.down, "REVOKE").sort()).toEqual(grantsTo(migration.up, "GRANT").sort());
    expect(`${migration.up} ${migration.down}`).not.toMatch(/\b(CREATE|ALTER|DROP)\s+(ROLE|USER|GROUP)\b|\bCASCADE\b|\bSECURITY\s+DEFINER\b/i);
  });

  it("RLS e gatilhos das fotos seguem iguais: nenhuma política nova, nada de NO FORCE que fique", async () => {
    const migration = (await migrations()).find(({ name }) => name.endsWith("_add-vistoria-photo-maintenance"))!;
    expect(migration.up).not.toMatch(/\b(CREATE|DROP|ALTER) POLICY\b|ROW LEVEL SECURITY|DISABLE TRIGGER/i);
    // O Down só desliga o FORCE para a verificação e o restaura em seguida.
    const noForce = migration.down.indexOf("NO FORCE ROW LEVEL SECURITY");
    expect(noForce).toBeGreaterThan(-1);
    expect(migration.down.indexOf("ALTER TABLE vistoria.inspection_photos FORCE ROW LEVEL SECURITY")).toBeGreaterThan(noForce);
  });
});

describe("manutenção separada da API", () => {
  it("processo próprio: lê só a configuração da manutenção e verifica o papel antes de trabalhar", () => {
    const cli = source("server/src/photo-maintenance.ts");
    expect(cli).toContain("loadPhotoMaintenanceConfig(process.env)");
    expect(cli).not.toMatch(/\bloadConfig\(|loadMigrationConfig|buildApp|prepareApi/);
    expect(cli.indexOf("verifyMaintenanceDatabaseRole(db)")).toBeGreaterThan(-1);
    expect(cli.indexOf("verifyMaintenanceDatabaseRole(db)")).toBeLessThan(cli.indexOf("runPhotoMaintenance("));
    expect(source("server/package.json")).toContain('"maintenance:photos": "node --env-file-if-exists=.env src/photo-maintenance.ts"');
  });

  it("nenhuma rota ou parte da API dispara a limpeza", () => {
    for (const file of ["server/src/app.ts", "server/src/main.ts", "server/src/startup.ts", "server/src/modules/vistoria/photos/photos.routes.ts", "server/src/modules/vistoria/photos/photo-service.ts"]) {
      expect(source(file), file).not.toMatch(/photo-maintenance|runPhotoMaintenance|MAINTENANCE_DATABASE/);
    }
  });
});
