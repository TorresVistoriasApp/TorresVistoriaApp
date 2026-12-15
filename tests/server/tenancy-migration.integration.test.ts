import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import { runMigrations, type MigrationDirection } from "../../server/src/infra/database/migrations.ts";
import { rotateSession as rotateSessionRow, type SessionDb } from "../../server/src/modules/auth/session/session-repository.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import {
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";

/**
 * P1.3.4B — tenancy.tenants, iam.memberships, iam.platform_admins e a FK
 * composta de iam.sessions contra PostgreSQL REAL e LOCAL.
 *
 * ESCRITO, MAS AINDA NÃO EXECUTADO nesta etapa. Roda só com
 * TORRES_TEST_DATABASE_URL apontando para localhost, validada e desmontada em
 * campos explícitos por support/test-database.ts (definida mas recusada → os
 * testes falham). Cria `torres_tentest_<aleatório>`, aplica as migrations ATÉ
 * esta (diretório parcial: o `down --count 1` sempre atinge esta migration),
 * usa só dados sintéticos e remove o banco ao final.
 *
 * Os casos de restrição rodam numa transação com SAVEPOINT por caso e ROLLBACK
 * final; os casos de Down usam dados confirmados no banco temporário.
 *
 * O SQL de PRODUÇÃO acompanha o esquema mais recente, não o desta migration: o caso da rotação roda num banco
 * próprio com TODAS as migrations do repositório (segundo describe), sem citar nenhuma migration posterior.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);

const NAME = "create-tenancy-memberships-platform-admins";
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const asSessionDb = (client: pg.Client) => client as unknown as SessionDb;
const IDLE_MS = 30 * 60_000;

describe.skipIf(resolution.status === "absent")("tenants, memberships e platform_admins no PostgreSQL local (integração)", () => {
  let subset: MigrationSubset;
  let temp: TemporaryDatabase;
  let config: DatabaseConfig;
  let db: pg.Client;

  const migrate = (direction: MigrationDirection) =>
    runMigrations({ config, direction, logger, dir: subset.dir, ...(direction === "down" ? { count: 1 } : {}) });

  beforeAll(async () => {
    subset = await migrationsUpTo(NAME);
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "ten");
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
        await subset?.remove();
      }
    }
  });

  // -------------------------------------------------------------------------
  // Utilitários
  // -------------------------------------------------------------------------

  const count = async (table: string) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

  const history = async () =>
    (await db.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id")).rows.map((row) => row.name);

  /** O que o Up cria (para provar presença/ausência, inclusive após Down recusado). */
  const structure = async () => {
    const exists = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows.length > 0;
    return {
      schema: await exists("SELECT 1 FROM pg_namespace WHERE nspname = 'tenancy'"),
      tenants: await exists("SELECT 1 WHERE to_regclass('tenancy.tenants') IS NOT NULL"),
      memberships: await exists("SELECT 1 WHERE to_regclass('iam.memberships') IS NOT NULL"),
      platformAdmins: await exists("SELECT 1 WHERE to_regclass('iam.platform_admins') IS NOT NULL"),
      sessionsFk: await exists("SELECT 1 FROM pg_constraint WHERE conname = 'sessions_active_membership_fkey'"),
      sessionsIndex: await exists("SELECT 1 FROM pg_indexes WHERE schemaname = 'iam' AND indexname = 'sessions_account_tenant_idx'"),
      applied: (await history()).some((name) => name.endsWith(`_${NAME}`)),
    };
  };
  const ALL_PRESENT = {
    schema: true,
    tenants: true,
    memberships: true,
    platformAdmins: true,
    sessionsFk: true,
    sessionsIndex: true,
    applied: true,
  };
  const ALL_ABSENT = Object.fromEntries(Object.keys(ALL_PRESENT).map((key) => [key, false]));

  async function insertAccount(client: pg.Client = db) {
    const id = randomUUID();
    await client.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [id, `ten-${id.slice(0, 8)}@exemplo.test`]);
    return id;
  }

  async function insertTenant(client: pg.Client = db, status = "active") {
    const id = randomUUID();
    await client.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, $2)", [id, status]);
    return id;
  }

  async function insertMembership(client: pg.Client, accountId: string, tenantId: string, role = "INSPECTOR", status = "active") {
    const result = await client.query<{ id: string }>(
      "INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, $4) RETURNING id",
      [accountId, tenantId, role, status],
    );
    return result.rows[0]!.id;
  }

  const SESSION_SQL = `INSERT INTO iam.sessions (account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, $4::uuid, now() + interval '30 minutes', now() + interval '12 hours') RETURNING id`;

  async function insertSession(client: pg.Client, accountId: string, principalType: string, tenantId: string | null) {
    return (await client.query<{ id: string }>(SESSION_SQL, [accountId, randomBytes(32), principalType, tenantId])).rows[0]!.id;
  }

  /** Transação com SAVEPOINT por caso e ROLLBACK final: nada do caso sobrevive. */
  async function inRolledBackTransaction(run: (client: pg.Client, violation: Violation) => Promise<void>) {
    const client = new pg.Client(temp.clientConfig);
    await client.connect();
    const violation: Violation = async (sql, params, code, constraint) => {
      await client.query("SAVEPOINT caso");
      const error = await client.query(sql, params).then(
        () => null,
        (caught: unknown) => caught as { code?: string; constraint?: string },
      );
      await client.query("ROLLBACK TO SAVEPOINT caso");
      expect(error, sql).not.toBeNull();
      expect(error!.code, sql).toBe(code);
      if (constraint) expect(error!.constraint, sql).toBe(constraint);
    };
    try {
      await client.query("BEGIN");
      try {
        await run(client, violation);
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      await client.end();
    }
  }
  type Violation = (sql: string, params: unknown[], code: string, constraint?: string) => Promise<void>;

  // -------------------------------------------------------------------------
  // 1. Criação
  // -------------------------------------------------------------------------

  it("banco novo: Up aplica as três estruturas, vazias, e registra no histórico", async () => {
    expect(await migrate("up")).toMatchObject({ migrations: subset.names });
    expect(await structure()).toEqual(ALL_PRESENT);
    expect((await history()).at(-1)).toMatch(new RegExp(`^\\d{17}_${NAME}$`));
    // Nenhum registro fictício, usuário ou administrador inicial.
    for (const table of ["tenancy.tenants", "iam.memberships", "iam.platform_admins", "iam.accounts", "iam.sessions"]) {
      expect(await count(table), table).toBe(0);
    }
  });

  it("estrutura: colunas, tipos, nulabilidade e defaults", async () => {
    const columns = await db.query<{ key: string; type: string; nullable: string; default_value: string | null }>(
      `SELECT table_schema || '.' || table_name || '.' || column_name AS key, data_type AS type,
              is_nullable AS nullable, column_default AS default_value
         FROM information_schema.columns
        WHERE (table_schema, table_name) IN (('tenancy', 'tenants'), ('iam', 'memberships'), ('iam', 'platform_admins'))
        ORDER BY table_schema, table_name, ordinal_position`,
    );
    const map = Object.fromEntries(columns.rows.map((row) => [row.key, row]));
    const TS = "timestamp with time zone";
    // Mesma ordem da consulta: esquema ('iam' < 'tenancy'), tabela e posição ordinal.
    const expected: Record<string, [string, "YES" | "NO", RegExp | null]> = {
      "iam.memberships.id": ["uuid", "NO", /^gen_random_uuid\(\)$/],
      "iam.memberships.account_id": ["uuid", "NO", null],
      "iam.memberships.tenant_id": ["uuid", "NO", null],
      "iam.memberships.role": ["text", "NO", null],
      "iam.memberships.status": ["text", "NO", null],
      "iam.memberships.created_at": [TS, "NO", /^now\(\)$/],
      "iam.memberships.updated_at": [TS, "NO", /^now\(\)$/],
      "iam.platform_admins.account_id": ["uuid", "NO", null],
      "iam.platform_admins.status": ["text", "NO", null],
      "iam.platform_admins.granted_at": [TS, "NO", /^now\(\)$/],
      "iam.platform_admins.granted_by": ["uuid", "YES", null],
      "iam.platform_admins.revoked_at": [TS, "YES", null],
      "tenancy.tenants.id": ["uuid", "NO", null],
      // Sem default (P1.3.4B.1): status inicial sempre explícito.
      "tenancy.tenants.status": ["text", "NO", null],
      "tenancy.tenants.created_at": [TS, "NO", /^now\(\)$/],
      "tenancy.tenants.updated_at": [TS, "NO", /^now\(\)$/],
    };
    expect(columns.rows).toHaveLength(16);
    expect(Object.keys(map)).toEqual(Object.keys(expected));
    for (const [key, [type, nullable, defaultValue]] of Object.entries(expected)) {
      expect(map[key]!.type, key).toBe(type);
      expect(map[key]!.nullable, key).toBe(nullable);
      if (defaultValue) expect(map[key]!.default_value, key).toMatch(defaultValue);
      else expect(map[key]!.default_value, key).toBeNull();
    }
    // Direto no catálogo, além do comportamento do INSERT: status da empresa NOT NULL e sem default.
    expect(map["tenancy.tenants.status"]).toMatchObject({ type: "text", nullable: "NO", default_value: null });
  });

  it("estrutura: constraints, ações das FKs, índices e gatilhos", async () => {
    const constraints = await db.query<{ name: string; type: string; on_delete: string; match: string; definition: string }>(
      `SELECT conname AS name, contype::text AS type, confdeltype::text AS on_delete, confmatchtype::text AS match,
              pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE (conrelid IN ('tenancy.tenants'::regclass, 'iam.memberships'::regclass, 'iam.platform_admins'::regclass)
               OR conname = 'sessions_active_membership_fkey')
          -- NOT NULL vira linha de pg_constraint a partir do PostgreSQL 18; é verificado pelas colunas.
          AND contype <> 'n'
        ORDER BY conname`,
    );
    const byName = Object.fromEntries(constraints.rows.map((row) => [row.name, row]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        "memberships_account_id_fkey",
        "memberships_account_tenant_key",
        "memberships_pkey",
        "memberships_role_check",
        "memberships_status_check",
        "memberships_tenant_id_fkey",
        "platform_admins_account_id_fkey",
        "platform_admins_granted_by_fkey",
        "platform_admins_not_self_granted_check",
        "platform_admins_pkey",
        "platform_admins_revocation_check",
        "platform_admins_revoked_after_granted_check",
        "platform_admins_status_check",
        "sessions_active_membership_fkey",
        "tenants_pkey",
        "tenants_status_check",
      ].sort(),
    );
    // Todas as FKs: ON DELETE RESTRICT ('r'); MATCH SIMPLE ('s'), que ignora active_tenant_id NULL.
    const foreignKeys = constraints.rows.filter((row) => row.type === "f");
    expect(foreignKeys).toHaveLength(5);
    for (const fk of foreignKeys) {
      expect(fk.on_delete, fk.name).toBe("r");
      expect(fk.match, fk.name).toBe("s");
    }
    expect(byName.sessions_active_membership_fkey!.definition).toBe(
      "FOREIGN KEY (account_id, active_tenant_id) REFERENCES iam.memberships(account_id, tenant_id) ON DELETE RESTRICT",
    );
    expect(byName.memberships_account_tenant_key!.definition).toBe("UNIQUE (account_id, tenant_id)");

    const indexes = await db.query<{ name: string; definition: string }>(
      `SELECT indexname AS name, indexdef AS definition FROM pg_indexes
        WHERE (schemaname = 'tenancy') OR (schemaname = 'iam' AND tablename IN ('memberships', 'platform_admins'))
           OR indexname = 'sessions_account_tenant_idx'`,
    );
    const indexNames = indexes.rows.map((row) => row.name).sort();
    expect(indexNames).toEqual(
      [
        "memberships_account_tenant_key",
        "memberships_pkey",
        "memberships_tenant_idx",
        "platform_admins_pkey",
        "sessions_account_tenant_idx",
        "tenants_pkey",
      ].sort(),
    );
    expect(indexes.rows.find((row) => row.name === "sessions_account_tenant_idx")!.definition).toMatch(
      /\(account_id, active_tenant_id\) WHERE \(active_tenant_id IS NOT NULL\)$/,
    );

    const triggers = await db.query<{ name: string }>(
      `SELECT tgname AS name FROM pg_trigger
        WHERE NOT tgisinternal AND tgrelid IN ('tenancy.tenants'::regclass, 'iam.memberships'::regclass) ORDER BY 1`,
    );
    expect(triggers.rows.map((row) => row.name)).toEqual(["memberships_set_updated_at", "tenants_set_updated_at"]);

    // CHECK de principal das sessões continua o original.
    const principalCheck = await db.query<{ definition: string }>(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'sessions_tenant_principal_check'",
    );
    expect(principalCheck.rows[0]!.definition).toBe(
      "CHECK (((active_tenant_id IS NULL) OR (principal_type = 'TENANT_MEMBER'::text)))",
    );
  });

  // -------------------------------------------------------------------------
  // 2. Restrições (tudo revertido)
  // -------------------------------------------------------------------------

  it("tenancy.tenants: status aceitos e recusados, status e id obrigatórios, updated_at automático", async () => {
    await inRolledBackTransaction(async (client, violation) => {
      for (const status of ["trial", "active", "suspended", "canceled"]) await insertTenant(client, status);
      const existing = await insertTenant(client, "trial");

      // Sem default: omitir o status falha (não vira 'trial' em silêncio).
      await violation("INSERT INTO tenancy.tenants (id) VALUES ($1)", [randomUUID()], "23502");
      await violation("INSERT INTO tenancy.tenants (id, status) VALUES ($1, NULL)", [randomUUID()], "23502");
      for (const status of ["blocked", "ACTIVE", ""]) {
        await violation("INSERT INTO tenancy.tenants (id, status) VALUES ($1, $2)", [randomUUID(), status], "23514", "tenants_status_check");
      }
      await violation("INSERT INTO tenancy.tenants (status) VALUES ('active')", [], "23502");
      await violation("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active')", [existing], "23505", "tenants_pkey");

      // O gatilho sobrescreve qualquer updated_at informado com now().
      await client.query("UPDATE tenancy.tenants SET status = 'active', updated_at = now() - interval '1 day' WHERE id = $1", [existing]);
      const row = (await client.query("SELECT updated_at = now() AS touched FROM tenancy.tenants WHERE id = $1", [existing])).rows[0];
      expect(row.touched).toBe(true);
    });
  });

  it("iam.memberships: N vínculos por conta, unicidade, papéis, status e FKs", async () => {
    await inRolledBackTransaction(async (client, violation) => {
      const account = await insertAccount(client);
      const [t1, t2] = [await insertTenant(client), await insertTenant(client, "trial")];
      await insertMembership(client, account, t1, "SUPER_ADMIN", "active");
      await insertMembership(client, account, t2, "INSPECTOR", "suspended"); // segunda empresa da mesma conta
      const other = await insertAccount(client);
      await insertMembership(client, other, t1, "INSPECTOR", "revoked"); // segunda conta na mesma empresa
      expect((await client.query("SELECT count(*)::int AS n FROM iam.memberships WHERE account_id = $1", [account])).rows[0].n).toBe(2);

      const sql = "INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, $4)";
      await violation(sql, [account, t1, "INSPECTOR", "active"], "23505", "memberships_account_tenant_key");
      const third = await insertTenant(client);
      for (const role of ["OWNER", "PLATFORM_ADMIN", "super_admin", "MANAGER", ""]) {
        await violation(sql, [account, third, role, "active"], "23514", "memberships_role_check");
      }
      for (const status of ["pending", "ACTIVE", "disabled"]) {
        await violation(sql, [account, third, "INSPECTOR", status], "23514", "memberships_status_check");
      }
      await violation("INSERT INTO iam.memberships (account_id, tenant_id, role) VALUES ($1, $2, 'INSPECTOR')", [account, third], "23502");
      await violation("INSERT INTO iam.memberships (account_id, tenant_id, status) VALUES ($1, $2, 'active')", [account, third], "23502");
      await violation(sql, [randomUUID(), third, "INSPECTOR", "active"], "23503", "memberships_account_id_fkey");
      await violation(sql, [account, randomUUID(), "INSPECTOR", "active"], "23503", "memberships_tenant_id_fkey");

      // updated_at automático (gatilho iam.set_updated_at).
      await client.query(
        "UPDATE iam.memberships SET status = 'suspended', updated_at = now() - interval '1 day' WHERE account_id = $1 AND tenant_id = $2",
        [account, t1],
      );
      const touched = await client.query(
        "SELECT updated_at = now() AS touched FROM iam.memberships WHERE account_id = $1 AND tenant_id = $2",
        [account, t1],
      );
      expect(touched.rows[0].touched).toBe(true);
    });
  });

  it("iam.platform_admins: bootstrap sem granted_by, revogação consistente e sem autoconcessão", async () => {
    await inRolledBackTransaction(async (client, violation) => {
      const first = await insertAccount(client);
      const second = await insertAccount(client);
      // Bootstrap futuro: concessão sem autor verificável no banco.
      await client.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [first]);
      await client.query("INSERT INTO iam.platform_admins (account_id, status, granted_by) VALUES ($1, 'active', $2)", [second, first]);

      const sql = "INSERT INTO iam.platform_admins (account_id, status, granted_by, revoked_at) VALUES ($1, $2, $3, $4::timestamptz)";
      await violation(sql, [first, "active", null, null], "23505", "platform_admins_pkey");
      const candidate = await insertAccount(client);
      await violation(sql, [candidate, "suspended", null, null], "23514", "platform_admins_status_check");
      await violation(sql, [candidate, "ACTIVE", null, null], "23514", "platform_admins_status_check");
      // 'infinity' satisfaz revoked_at >= granted_at: só a consistência status × revogação falha.
      await violation(sql, [candidate, "active", null, "infinity"], "23514", "platform_admins_revocation_check");
      await violation(sql, [candidate, "revoked", null, null], "23514", "platform_admins_revocation_check");
      await violation(
        "INSERT INTO iam.platform_admins (account_id, status, granted_at, revoked_at) VALUES ($1, 'revoked', now(), now() - interval '1 second')",
        [candidate],
        "23514",
        "platform_admins_revoked_after_granted_check",
      );
      await violation(sql, [candidate, "active", candidate, null], "23514", "platform_admins_not_self_granted_check");
      await violation("INSERT INTO iam.platform_admins (account_id) VALUES ($1)", [candidate], "23502");
      await violation(sql, [randomUUID(), "active", null, null], "23503", "platform_admins_account_id_fkey");
      await violation(sql, [candidate, "active", randomUUID(), null], "23503", "platform_admins_granted_by_fkey");

      // Revogação válida: status e data juntos; desfazer só um deles é recusado.
      await client.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [second]);
      await violation("UPDATE iam.platform_admins SET status = 'active' WHERE account_id = $1", [second], "23514", "platform_admins_revocation_check");
    });
  });

  // -------------------------------------------------------------------------
  // 3. FK composta das sessões
  // -------------------------------------------------------------------------

  it("sessões: tenant NULL aceito; tenant só com vínculo da MESMA conta; CHECK de principal preservado", async () => {
    await inRolledBackTransaction(async (client, violation) => {
      const owner = await insertAccount(client);
      const stranger = await insertAccount(client);
      const tenant = await insertTenant(client);
      const otherTenant = await insertTenant(client);
      await insertMembership(client, owner, tenant, "SUPER_ADMIN", "active");
      await insertMembership(client, owner, otherTenant, "INSPECTOR", "suspended");

      // Sem empresa: qualquer tipo de principal continua aceito.
      for (const principal of ["TENANT_MEMBER", "PLATFORM_ADMIN", "CUSTOMER", "PENDING_INSPECTOR"]) {
        await insertSession(client, stranger, principal, null);
      }
      // Com vínculo da própria conta.
      await insertSession(client, owner, "TENANT_MEMBER", tenant);
      // A FK NÃO olha status: vínculo suspenso ainda satisfaz a FK (a aplicação recusa).
      await insertSession(client, owner, "TENANT_MEMBER", otherTenant);

      // Empresa em que OUTRA conta tem vínculo.
      await violation(SESSION_SQL, [stranger, randomBytes(32), "TENANT_MEMBER", tenant], "23503", "sessions_active_membership_fkey");
      // Empresa inexistente.
      await violation(SESSION_SQL, [owner, randomBytes(32), "TENANT_MEMBER", randomUUID()], "23503", "sessions_active_membership_fkey");
      // CHECK é avaliado antes da FK: tipo errado com empresa continua barrado pelo CHECK original.
      await violation(SESSION_SQL, [owner, randomBytes(32), "CUSTOMER", tenant], "23514", "sessions_tenant_principal_check");
      // Trocar a empresa de uma sessão para uma sem vínculo.
      const nullSession = await insertSession(client, stranger, "TENANT_MEMBER", null);
      await violation(
        "UPDATE iam.sessions SET active_tenant_id = $2 WHERE id = $1",
        [nullSession, tenant],
        "23503",
        "sessions_active_membership_fkey",
      );
    });
  });

  // -------------------------------------------------------------------------
  // 4. Exclusão: RESTRICT, nada apagado em silêncio
  // -------------------------------------------------------------------------

  it("exclusões referenciadas falham (RESTRICT); comportamento antigo de sessões sem vínculo preservado", async () => {
    await inRolledBackTransaction(async (client, violation) => {
      const member = await insertAccount(client);
      const tenant = await insertTenant(client);
      const membership = await insertMembership(client, member, tenant, "INSPECTOR", "active");
      await violation("DELETE FROM iam.accounts WHERE id = $1", [member], "23503", "memberships_account_id_fkey");
      await violation("DELETE FROM tenancy.tenants WHERE id = $1", [tenant], "23503", "memberships_tenant_id_fkey");

      const sessionMember = await insertAccount(client);
      await insertMembership(client, sessionMember, tenant, "INSPECTOR", "active");
      await insertSession(client, sessionMember, "TENANT_MEMBER", tenant);
      await violation(
        "DELETE FROM iam.memberships WHERE account_id = $1",
        [sessionMember],
        "23503",
        "sessions_active_membership_fkey",
      );
      // Mudar a empresa de um vínculo referenciado também falha.
      const elsewhere = await insertTenant(client);
      await violation(
        "UPDATE iam.memberships SET tenant_id = $2 WHERE account_id = $1",
        [sessionMember, elsewhere],
        "23503",
        "sessions_active_membership_fkey",
      );

      const admin = await insertAccount(client);
      const granter = await insertAccount(client);
      await client.query("INSERT INTO iam.platform_admins (account_id, status, granted_by) VALUES ($1, 'active', $2)", [admin, granter]);
      await violation("DELETE FROM iam.accounts WHERE id = $1", [admin], "23503", "platform_admins_account_id_fkey");
      await violation("DELETE FROM iam.accounts WHERE id = $1", [granter], "23503", "platform_admins_granted_by_fkey");

      // Vínculo sem sessão pode ser excluído explicitamente; os dados restantes ficam.
      await client.query("DELETE FROM iam.memberships WHERE id = $1", [membership]);
      expect((await client.query("SELECT count(*)::int AS n FROM tenancy.tenants WHERE id = $1", [tenant])).rows[0].n).toBe(1);

      // Conta sem vínculo nem administração: exclusão continua levando as sessões (CASCADE original).
      const plain = await insertAccount(client);
      await insertSession(client, plain, "CUSTOMER", null);
      await client.query("DELETE FROM iam.accounts WHERE id = $1", [plain]);
      expect((await client.query("SELECT count(*)::int AS n FROM iam.sessions WHERE account_id = $1", [plain])).rows[0].n).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Down e reaplicação (dados confirmados no banco temporário)
  // -------------------------------------------------------------------------

  const DOWN_REFUSED = /Rollback de create-tenancy-memberships-platform-admins interrompido: .*Decisão manual necessária/;

  it("Down com empresa cadastrada: interrompido, nada alterado", async () => {
    const tenant = await insertTenant();
    await expect(migrate("down")).rejects.toThrow(DOWN_REFUSED);
    expect(await structure()).toEqual(ALL_PRESENT);
    expect((await db.query("SELECT status FROM tenancy.tenants WHERE id = $1", [tenant])).rows).toEqual([{ status: "active" }]);
    await db.query("DELETE FROM tenancy.tenants WHERE id = $1", [tenant]);
  });

  it("Down com administrador da plataforma: interrompido, nada alterado", async () => {
    const admin = await insertAccount();
    await db.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [admin]);
    await expect(migrate("down")).rejects.toThrow(DOWN_REFUSED);
    expect(await structure()).toEqual(ALL_PRESENT);
    expect(await count("iam.platform_admins")).toBe(1);
    await db.query("DELETE FROM iam.platform_admins WHERE account_id = $1", [admin]);
  });

  it("Down com vínculo e sessão com empresa: interrompido; sessão, vínculo e empresa intactos", async () => {
    const account = await insertAccount();
    const tenant = await insertTenant();
    const membership = await insertMembership(db, account, tenant, "SUPER_ADMIN", "active");
    const session = await insertSession(db, account, "TENANT_MEMBER", tenant);
    await expect(migrate("down")).rejects.toThrow(DOWN_REFUSED);
    expect(await structure()).toEqual(ALL_PRESENT);
    expect((await db.query("SELECT active_tenant_id FROM iam.sessions WHERE id = $1", [session])).rows).toEqual([
      { active_tenant_id: tenant },
    ]);
    expect((await db.query("SELECT 1 FROM iam.memberships WHERE id = $1", [membership])).rows).toHaveLength(1);

    // Limpeza explícita (decisão manual simulada no banco temporário).
    await db.query("DELETE FROM iam.sessions WHERE id = $1", [session]);
    await db.query("DELETE FROM iam.memberships WHERE id = $1", [membership]);
    await db.query("DELETE FROM tenancy.tenants WHERE id = $1", [tenant]);
  });

  it("Down com as três estruturas vazias: remove só o que o Up criou; sessões sem empresa preservadas", async () => {
    for (const table of ["tenancy.tenants", "iam.memberships", "iam.platform_admins"]) expect(await count(table), table).toBe(0);
    const account = await insertAccount();
    const session = await insertSession(db, account, "TENANT_MEMBER", null);
    const iamTablesBefore = await db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'iam' ORDER BY 1",
    );

    await migrate("down");
    expect(await structure()).toEqual(ALL_ABSENT);
    expect((await db.query("SELECT account_id FROM iam.sessions WHERE id = $1", [session])).rows).toEqual([{ account_id: account }]);
    const iamTablesAfter = await db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'iam' ORDER BY 1",
    );
    expect(iamTablesAfter.rows.map((row) => row.name)).toEqual(
      iamTablesBefore.rows.map((row) => row.name).filter((name) => name !== "memberships" && name !== "platform_admins"),
    );
    const comment = await db.query("SELECT col_description('iam.sessions'::regclass, attnum) AS comment FROM pg_attribute WHERE attrelid = 'iam.sessions'::regclass AND attname = 'active_tenant_id'");
    expect(comment.rows[0].comment).toBeNull();
    expect(await history()).toEqual(subset.names.slice(0, -1));
  });

  it("Up com sessão que já tem active_tenant_id: interrompido com mensagem clara, nada criado", async () => {
    const account = await insertAccount();
    const session = await insertSession(db, account, "TENANT_MEMBER", randomUUID()); // possível sem a FK
    await expect(migrate("up")).rejects.toThrow(
      /Migration create-tenancy-memberships-platform-admins interrompida: existem sessões com active_tenant_id preenchido/,
    );
    expect(await structure()).toEqual(ALL_ABSENT);
    expect((await db.query("SELECT active_tenant_id IS NOT NULL AS kept FROM iam.sessions WHERE id = $1", [session])).rows).toEqual([
      { kept: true },
    ]);
    await db.query("UPDATE iam.sessions SET active_tenant_id = NULL WHERE id = $1", [session]);
  });

  it("reaplicação: estruturas recriadas, vazias, histórico com uma única entrada", async () => {
    await migrate("up");
    expect(await structure()).toEqual(ALL_PRESENT);
    for (const table of ["tenancy.tenants", "iam.memberships", "iam.platform_admins"]) expect(await count(table), table).toBe(0);
    expect(await history()).toEqual(subset.names);
  });
});

describe.skipIf(resolution.status === "absent")("rotação (SQL de produção) sob a FK de memberships, no esquema completo (integração)", () => {
  let temp: TemporaryDatabase | undefined;
  let client: pg.Client | undefined;

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "ten");
    const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config, direction: "up", logger });
    client = new pg.Client(temp.clientConfig);
    await client.connect();
  });

  afterAll(async () => {
    try {
      await client?.end();
    } finally {
      await temp?.drop();
    }
  });

  it("preserva a empresa da sessão, e a FK continua valendo para a sucessora", async () => {
    const db = client!;
    const [account, tenant] = [randomUUID(), randomUUID()];
    await db.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [account, `ten-${account.slice(0, 8)}@exemplo.test`]);
    await db.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active')", [tenant]);
    await db.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'INSPECTOR', 'active')", [account, tenant]);
    const session = await db.query<{ id: string }>(
      `INSERT INTO iam.sessions (account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, 'TENANT_MEMBER', $3, now() + interval '30 minutes', now() + interval '12 hours') RETURNING id`,
      [account, randomBytes(32), tenant],
    );
    const successor = await rotateSessionRow(asSessionDb(db), session.rows[0]!.id, randomBytes(32), IDLE_MS);
    expect(successor).not.toBeNull();
    expect(successor!.activeTenantId).toBe(tenant);
    expect(successor!.accountId).toBe(account);
    await expect(db.query("UPDATE iam.sessions SET active_tenant_id = $2 WHERE id = $1", [successor!.id, randomUUID()])).rejects.toMatchObject({
      code: "23503",
      constraint: "sessions_active_membership_fkey",
    });
  });
});
