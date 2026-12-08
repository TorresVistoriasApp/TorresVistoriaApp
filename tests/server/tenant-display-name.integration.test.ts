import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import { listMigrationFiles, runMigrations } from "../../server/src/infra/database/migrations.ts";
import { loadPrincipal, principalPolicyFor } from "../../server/src/modules/auth/principal/load-principal.ts";
import { listSelectableTenants } from "../../server/src/modules/auth/session/active-tenant-repository.ts";
import type { SessionDb } from "../../server/src/modules/auth/session/session-repository.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import {
  assertTemporaryDatabaseName,
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";

/**
 * P1.4.2.1 — migration add-tenant-display-name (C7 + C8) contra PostgreSQL
 * REAL e LOCAL.
 *
 * Roda só com TORRES_TEST_DATABASE_URL validada por support/test-database.ts
 * (ausente → pulado; definida mas recusada → falha). Cria
 * `torres_tdntest_<aleatório>`, aplica as migrations ATÉ a anterior, grava dados
 * sintéticos (contas, empresas, vínculos, administrador, sessões com empresa
 * ativa, auditoria), aplica a nova migration e compara. Diretórios parciais:
 * o `down --count 1` sempre atinge ESTA migration. Remove o banco ao final.
 * Nenhum dado de `torres_dev` é lido ou alterado.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const NAME = "add-tenant-display-name";
const PREVIOUS = "add-tenant-switch-audit";
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const asSessionDb = (client: pg.Client) => client as unknown as SessionDb;

const ORIGINAL_FAMILY_COMMENT = "Família de rotação: sessões sucessoras herdam o family_id. Reutilizar um token rotacionado revoga a família inteira.";
const ORIGINAL_SCHEMA_COMMENT =
  "Empresas (tenants) do backend independente (P1.3.4). Só identidade e status; dados cadastrais ficam fora deste esquema.";

describe.skipIf(resolution.status === "absent")("tenancy.tenants.display_name no PostgreSQL local (integração)", () => {
  let before: MigrationSubset;
  let withNew: MigrationSubset;
  let temp: TemporaryDatabase;
  let config: DatabaseConfig;
  let db: pg.Client;

  const migrate = (subset: MigrationSubset, direction: "up" | "down") =>
    runMigrations({ config, direction, logger, dir: subset.dir, ...(direction === "down" ? { count: 1 } : {}) });

  /** Dados sintéticos criados ANTES da nova migration. */
  const seed = {
    account: randomUUID(),
    admin: randomUUID(),
    tenantA: randomUUID(),
    tenantB: randomUUID(),
    tenantSuspended: randomUUID(),
    session: randomUUID(),
  };

  beforeAll(async () => {
    before = await migrationsUpTo(PREVIOUS);
    withNew = await migrationsUpTo(NAME);
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "tdn");
    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    db = new pg.Client(temp.clientConfig);
    await db.connect();
  });

  afterAll(async () => {
    try {
      await db?.end();
    } finally {
      try {
        await temp?.drop();
      } finally {
        await before?.remove();
        await withNew?.remove();
      }
    }
  });

  // -------------------------------------------------------------------------
  // Utilitários
  // -------------------------------------------------------------------------

  const history = async () => (await db.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id")).rows.map((r) => r.name);
  const column = async () =>
    (
      await db.query<{ data_type: string; is_nullable: string; column_default: string | null }>(
        `SELECT data_type, is_nullable, column_default FROM information_schema.columns
          WHERE table_schema = 'tenancy' AND table_name = 'tenants' AND column_name = 'display_name'`,
      )
    ).rows;
  const check = async () =>
    (await db.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'tenants_display_name_check'")).rows;
  const familyComment = async () =>
    (
      await db.query<{ c: string | null }>(
        `SELECT col_description('iam.sessions'::regclass,
                (SELECT attnum FROM pg_attribute WHERE attrelid = 'iam.sessions'::regclass AND attname = 'family_id')) AS c`,
      )
    ).rows[0]!.c;
  const schemaComment = async () =>
    (await db.query<{ c: string | null }>("SELECT obj_description('tenancy'::regnamespace, 'pg_namespace') AS c")).rows[0]!.c;

  /** Tudo o que NÃO pode mudar: linhas de todas as tabelas afetáveis, sem a coluna nova. */
  const snapshot = async () => {
    const q = async (sql: string) => JSON.stringify((await db.query(sql)).rows);
    return {
      tenants: await q("SELECT id, status, created_at, updated_at FROM tenancy.tenants ORDER BY id"),
      memberships: await q("SELECT * FROM iam.memberships ORDER BY id"),
      accounts: await q("SELECT * FROM iam.accounts ORDER BY id"),
      admins: await q("SELECT * FROM iam.platform_admins ORDER BY account_id"),
      sessions: await q("SELECT * FROM iam.sessions ORDER BY id"),
      events: await q("SELECT * FROM iam.auth_events ORDER BY id"),
      constraints: await q(
        `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE connamespace IN ('iam'::regnamespace, 'tenancy'::regnamespace) AND conname <> 'tenants_display_name_check' ORDER BY conname`,
      ),
      indexes: await q("SELECT schemaname, indexname, indexdef FROM pg_indexes WHERE schemaname IN ('iam', 'tenancy') ORDER BY indexname"),
    };
  };

  const sessionPrincipal = (): SessionPrincipal => ({
    sessionId: seed.session,
    accountId: seed.account,
    familyId: randomUUID(),
    product: "vistoria",
    principalType: "TENANT_MEMBER",
    activeTenantId: seed.tenantA,
    tenantMembershipVerified: false,
    mfaVerifiedAt: null,
    idleExpiresAt: new Date(Date.now() + 60_000),
    absoluteExpiresAt: new Date(Date.now() + 3_600_000),
  });

  /** Viola o CHECK? (cada tentativa numa transação desfeita) */
  async function rejects(value: string): Promise<string | null> {
    await db.query("BEGIN");
    try {
      await db.query("UPDATE tenancy.tenants SET display_name = $1 WHERE id = $2", [value, seed.tenantA]);
      return null;
    } catch (error) {
      return (error as { code?: string }).code ?? "erro";
    } finally {
      await db.query("ROLLBACK");
    }
  }

  // -------------------------------------------------------------------------

  it("banco temporário; migrations aplicadas até a ANTERIOR; dados existentes gravados", async () => {
    assertTemporaryDatabaseName(temp.name, "tdn");
    expect((await db.query("SELECT current_database() AS name")).rows[0].name).toBe(temp.name);
    await migrate(before, "up");
    expect((await history()).at(-1)).toMatch(new RegExp(`^\\d{17}_${PREVIOUS}$`));
    expect(await column()).toEqual([]);

    await db.query("INSERT INTO iam.accounts (id, email, status) VALUES ($1, $2, 'active'), ($3, $4, 'active')", [
      seed.account,
      `tdn-${seed.account.slice(0, 8)}@exemplo.test`,
      seed.admin,
      `tdn-${seed.admin.slice(0, 8)}@exemplo.test`,
    ]);
    await db.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active'), ($2, 'trial'), ($3, 'suspended')", [
      seed.tenantA,
      seed.tenantB,
      seed.tenantSuspended,
    ]);
    await db.query(
      `INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES
         ($1, $2, 'INSPECTOR', 'active'), ($1, $3, 'SUPER_ADMIN', 'active'), ($1, $4, 'SUPER_ADMIN', 'active')`,
      [seed.account, seed.tenantA, seed.tenantB, seed.tenantSuspended],
    );
    await db.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [seed.admin]);
    await db.query(
      `INSERT INTO iam.sessions (id, account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 'TENANT_MEMBER', $4, now() + interval '1 hour', now() + interval '2 hours')`,
      [seed.session, seed.account, randomBytes(32), seed.tenantA],
    );
    await db.query("INSERT INTO iam.auth_events (account_id, event, session_id) VALUES ($1, 'login_succeeded', $2)", [seed.account, seed.session]);
  });

  it("Up: aplica, preserva TODOS os registros e relacionamentos; empresas existentes ficam com NULL (nada fictício)", async () => {
    const preserved = await snapshot();
    await migrate(withNew, "up");
    expect((await history()).at(-1)).toMatch(new RegExp(`^\\d{17}_${NAME}$`));
    expect(await snapshot()).toEqual(preserved);
    const names = await db.query("SELECT id, display_name FROM tenancy.tenants ORDER BY id");
    expect(names.rows.every((row) => row.display_name === null)).toBe(true);
    expect(names.rows).toHaveLength(3);
  });

  it("display_name: text, nulável, sem default; verificação presente", async () => {
    expect(await column()).toEqual([{ data_type: "text", is_nullable: "YES", column_default: null }]);
    const [constraint] = await check();
    expect(constraint!.def).toMatch(/display_name IS NULL/);
    expect(constraint!.def).toMatch(/btrim\(display_name\)/);
    expect(constraint!.def).toMatch(/char_length\(display_name\) >= 1/);
    expect(constraint!.def).toMatch(/char_length\(display_name\) <= 200/);
  });

  it.each([
    ["vazio", ""],
    ["só espaços", "   "],
    ["espaço no início", " Vistorias Torres"],
    ["espaço no fim", "Vistorias Torres "],
    ["quebra de linha", "Vistorias\nTorres"],
    ["tabulação", "Vistorias\tTorres"],
    ["201 caracteres", "a".repeat(201)],
  ])("recusa %s (23514)", async (_label, value) => {
    expect(await rejects(value)).toBe("23514");
  });

  it.each([
    ["1 caractere", "A"],
    ["200 caracteres", "b".repeat(200)],
    ["acentos e símbolos", "Vistorias São João & Cia. Ltda."],
    ["espaço interno", "Torres  Vistoria"],
  ])("aceita %s", async (_label, value) => {
    expect(await rejects(value)).toBeNull();
  });

  it("comentários: coluna e esquema documentados; family_id corrigido (C8)", async () => {
    expect(await familyComment()).toMatch(/NÃO revoga a família/);
    expect(await familyComment()).not.toBe(ORIGINAL_FAMILY_COMMENT);
    expect(await schemaComment()).toMatch(/nome de exibição/);
    const columnComment = await db.query<{ c: string }>(
      `SELECT col_description('tenancy.tenants'::regclass,
              (SELECT attnum FROM pg_attribute WHERE attrelid = 'tenancy.tenants'::regclass AND attname = 'display_name')) AS c`,
    );
    expect(columnComment.rows[0]!.c).toMatch(/Nome de exibição da empresa/);
  });

  it("regras de tenancy inalteradas: empresas selecionáveis e identidade de negócio iguais", async () => {
    const listInput = { sessionId: seed.session, accountId: seed.account, superAdminRequiresMfa: false };
    const selectable = await listSelectableTenants(asSessionDb(db), listInput);
    expect(selectable.map((t) => t.tenantId).sort()).toEqual([seed.tenantA, seed.tenantB].sort());
    expect(await loadPrincipal(asSessionDb(db), sessionPrincipal(), principalPolicyFor("test"))).toMatchObject({
      ok: true,
      principal: { type: "TENANT_MEMBER", tenantId: seed.tenantA, role: "INSPECTOR" },
    });
    // Nome gravado não muda nada nas regras (nem aparece nelas).
    await db.query("UPDATE tenancy.tenants SET display_name = 'Empresa A' WHERE id = $1", [seed.tenantA]);
    expect((await listSelectableTenants(asSessionDb(db), listInput)).map((t) => t.tenantId).sort()).toEqual([seed.tenantA, seed.tenantB].sort());
    await db.query("UPDATE tenancy.tenants SET display_name = NULL WHERE id = $1", [seed.tenantA]);
  });

  it("Down com nome gravado: interrompido com erro claro, NADA alterado", async () => {
    await db.query("UPDATE tenancy.tenants SET display_name = 'Empresa B' WHERE id = $1", [seed.tenantB]);
    const preserved = await snapshot();
    await expect(migrate(withNew, "down")).rejects.toThrow(/add-tenant-display-name interrompido/);
    expect((await history()).at(-1)).toMatch(new RegExp(`^\\d{17}_${NAME}$`));
    expect(await column()).toHaveLength(1);
    expect((await db.query("SELECT display_name FROM tenancy.tenants WHERE id = $1", [seed.tenantB])).rows[0].display_name).toBe("Empresa B");
    expect(await familyComment()).toMatch(/NÃO revoga a família/);
    expect(await snapshot()).toEqual(preserved);
  });

  it("Down sem nomes: remove coluna e verificação, restaura os comentários ORIGINAIS, preserva os dados", async () => {
    await db.query("UPDATE tenancy.tenants SET display_name = NULL");
    const preserved = await snapshot();
    await migrate(withNew, "down");
    expect((await history()).at(-1)).toMatch(new RegExp(`^\\d{17}_${PREVIOUS}$`));
    expect(await column()).toEqual([]);
    expect(await check()).toEqual([]);
    expect(await familyComment()).toBe(ORIGINAL_FAMILY_COMMENT);
    expect(await schemaComment()).toBe(ORIGINAL_SCHEMA_COMMENT);
    expect(await snapshot()).toEqual(preserved);
  });

  it("Up de novo (reaplicável) e compatível com o conjunto completo de migrations", async () => {
    await migrate(withNew, "up");
    expect(await column()).toHaveLength(1);
    // P1.4.4.2: esta migration deixou de ser a última; a ordem relativa é o que importa.
    // O diretório completo aplica EXATAMENTE as posteriores a ela, em ordem, e não a reaplica.
    const files = await listMigrationFiles();
    const own = files.findIndex((file) => file.endsWith(`_${NAME}`));
    expect(own).toBeGreaterThanOrEqual(0);
    const later = files.slice(own + 1);
    const all = await runMigrations({ config, direction: "up", logger });
    expect(all.migrations).toEqual(later);
    expect(all.migrations.some((file) => file.endsWith(`_${NAME}`))).toBe(false);
    const applied = await history();
    expect(applied.filter((file) => file.endsWith(`_${NAME}`))).toHaveLength(1);
    expect(applied).toEqual(files);
    expect(await column()).toHaveLength(1);
  });
});
