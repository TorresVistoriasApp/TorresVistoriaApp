import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.4.2.1 — verificações ESTÁTICAS da migration add-tenant-display-name (C7
 * e C8): só o texto do SQL, nenhuma conexão. O comportamento no PostgreSQL
 * real está em tenant-display-name.integration.test.ts.
 */

const NAME = "add-tenant-display-name";
/** Textos ORIGINAIS, exatamente como as migrations anteriores os gravaram. */
const ORIGINAL_FAMILY_COMMENT =
  "'Família de rotação: sessões sucessoras herdam o family_id. Reutilizar um token rotacionado revoga a família inteira.'";
const ORIGINAL_SCHEMA_COMMENT =
  "'Empresas (tenants) do backend independente (P1.3.4). Só identidade e status; dados cadastrais ficam fora deste esquema.'";

const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

let files: string[] = [];
let up = "";
let down = "";
const migration = async (suffix: string) => {
  const file = files.find((name) => name.endsWith(`_${suffix}`));
  expect(file, suffix).toBeDefined();
  return readFile(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
};

beforeAll(async () => {
  files = await listMigrationFiles();
  const sql = await migration(NAME);
  const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
  expect(downAt).toBeGreaterThan(0);
  up = flat(executable(sql.slice(0, downAt)));
  down = flat(executable(sql.slice(downAt)));
});

describe("ordem e escopo", () => {
  it("vem depois de todas as migrations anteriores (inclusive a auditoria da troca de empresa)", () => {
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    for (const previous of ["create-iam-schema", "add-session-family", "create-tenancy-memberships-platform-admins", "add-tenant-switch-audit"]) {
      expect(index(NAME), previous).toBeGreaterThan(index(previous));
    }
  });

  it("Up é só aditivo: nenhum dado, nenhuma remoção, nenhum NOT NULL/DEFAULT, nada em vínculos ou ids", () => {
    expect(up).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    expect(up).not.toMatch(/\bDROP\b/i);
    expect(up).not.toMatch(/NOT NULL|DEFAULT|SET NOT NULL|ALTER COLUMN/i);
    expect(up).not.toMatch(/iam\.memberships|iam\.platform_admins|iam\.auth_events|ALTER TABLE iam\.sessions/i);
    // As únicas instruções: ALTER TABLE tenancy.tenants e três COMMENT.
    // Strings neutralizadas antes de separar (os comentários contêm ";").
    const statements = up
      .replace(/'[^']*'/g, "''")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.map((s) => s.split(" ").slice(0, 3).join(" "))).toEqual([
      "ALTER TABLE tenancy.tenants",
      "COMMENT ON COLUMN",
      "COMMENT ON SCHEMA",
      "COMMENT ON COLUMN",
    ]);
  });
});

describe("tenancy.tenants.display_name", () => {
  it("text nulável, sem default", () => {
    expect(up).toContain("ALTER TABLE tenancy.tenants ADD COLUMN display_name text,");
  });

  it("verificação: NULL permitido; preenchido sem espaços nas pontas, sem controle, 1 a 200", () => {
    expect(up).toContain(
      "ADD CONSTRAINT tenants_display_name_check CHECK ( display_name IS NULL OR ( display_name = btrim(display_name) AND char_length(display_name) BETWEEN 1 AND 200 AND display_name !~ '[[:cntrl:]]' ) )",
    );
  });

  it("coluna e esquema comentados (nome de exibição é identidade, cadastro continua fora)", () => {
    expect(up).toMatch(/COMMENT ON COLUMN tenancy\.tenants\.display_name IS '/);
    expect(up).toMatch(/COMMENT ON SCHEMA tenancy IS '[^']*nome de exibição[^']*dados cadastrais[^']*fora deste esquema\.'/);
  });
});

describe("comentário de iam.sessions.family_id (C8)", () => {
  it("corrigido nesta migration: token substituído não revoga a família", () => {
    const comment = /COMMENT ON COLUMN iam\.sessions\.family_id IS '([^']*)'/.exec(up)?.[1];
    expect(comment).toBeDefined();
    expect(comment).toMatch(/NÃO revoga a família/);
    expect(comment).not.toMatch(/revoga a família inteira/);
  });

  it("a migration histórica NÃO foi editada (texto original continua lá)", async () => {
    const original = flat(await migration("add-session-family"));
    expect(original).toContain(`COMMENT ON COLUMN iam.sessions.family_id IS ${ORIGINAL_FAMILY_COMMENT}`);
    const tenancy = flat(await migration("create-tenancy-memberships-platform-admins"));
    expect(tenancy).toContain(`COMMENT ON SCHEMA tenancy IS ${ORIGINAL_SCHEMA_COMMENT}`);
    // Nenhuma migration anterior menciona a nova coluna (as posteriores podem usá-la, ex.: a validação pública do
    // laudo, P1.7.4, lê o nome da empresa).
    const own = files.findIndex((file) => file.endsWith(`_${NAME}`));
    expect(own).toBeGreaterThan(0);
    for (const name of files.slice(0, own)) {
      expect(await readFile(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8"), name).not.toContain("display_name");
    }
  });
});

describe("Down", () => {
  it("trava, verifica nomes gravados e só então altera (nessa ordem)", () => {
    const lock = down.indexOf("LOCK TABLE tenancy.tenants IN ACCESS EXCLUSIVE MODE");
    const guard = down.indexOf("IF EXISTS (SELECT 1 FROM tenancy.tenants WHERE display_name IS NOT NULL) THEN RAISE EXCEPTION");
    const firstChange = Math.min(down.indexOf("COMMENT ON"), down.indexOf("ALTER TABLE"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(lock);
    expect(firstChange).toBeGreaterThan(guard);
  });

  it("restaura EXATAMENTE os comentários originais e remove verificação e coluna", () => {
    expect(down).toContain(`COMMENT ON COLUMN iam.sessions.family_id IS ${ORIGINAL_FAMILY_COMMENT}`);
    expect(down).toContain(`COMMENT ON SCHEMA tenancy IS ${ORIGINAL_SCHEMA_COMMENT}`);
    expect(down).toContain("ALTER TABLE tenancy.tenants DROP CONSTRAINT tenants_display_name_check, DROP COLUMN display_name;");
    expect(down).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|CASCADE)\b/i);
  });
});
