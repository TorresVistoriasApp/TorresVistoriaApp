import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { verifyRequiredSchema } from "../../server/src/infra/database/required-schema-guard.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { buildVerificationCode } from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * Bloco 4A — migrations das emissões de laudo aplicadas em banco que JÁ TEM laudos (banco TEMPORÁRIO por teste).
 *
 * Os laudos são anteriores às emissões: gravados com as migrations de antes, e com data antiga (gatilhos desligados só
 * na carga). Dado inconsistente só existe porque o teste remove as restrições que o impedem.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const HASH = "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0c2FsdA$ZmFrZWZha2VmYWtlZmFrZWZha2VmYWtlZmFrZWZha2U";
const DOC = readFileSync(path.resolve(import.meta.dirname, "../../docs/laudo-oficial.md"), "utf8").replace(/\r\n/g, "\n");
/** SQL da documentação, executado como está: o runbook não pode ficar errado sem o teste notar. */
const documented = (marker: string) => {
  const found = new RegExp(`\`\`\`sql\\n-- ${marker}[^\\n]*\\n([\\s\\S]*?)\`\`\``).exec(DOC);
  if (!found) throw new Error(`SQL "${marker}" ausente em docs/laudo-oficial.md`);
  return found[1]!;
};

const EMISSION_COLUMNS = "id, tenant_id, inspection_id, object_key, requested_by_account_id, state, created_at, settled_at, file_status";
const TABLES = ["inspections", "inspection_laudos", "inspection_laudo_emissions"];

describe.skipIf(resolution.status === "absent")("migrations das emissões com laudos existentes (integração, banco temporário)", () => {
  let before: MigrationSubset;
  let first: MigrationSubset;
  let temp: TemporaryDatabase;
  let db: pg.Client;
  const tenants: Array<{ id: string; account: string; type: string }> = [];

  beforeAll(async () => {
    before = await migrationsUpTo("enforce-mfa-reset-retention");
    first = await migrationsUpTo("create-vistoria-laudo-emissions");
  });
  afterAll(async () => {
    await before?.remove();
    await first?.remove();
  });

  const migrate = (direction: "up" | "down", options: { dir?: string; count?: number; lockTimeout?: string } = {}) =>
    runMigrations({
      config: loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: options.lockTimeout ? `${temp.url}?options=${encodeURIComponent(`-c lock_timeout=${options.lockTimeout}`)}` : temp.url,
        DATABASE_TLS: "disable",
      }).database!,
      direction,
      logger: silent,
      ...(options.dir ? { dir: options.dir } : {}),
      ...(options.count ? { count: options.count } : {}),
    }).then((result) => result.migrations);

  /** Todas as empresas, como o dono: RLS sem FORCE só dentro desta transação, desfeita no fim. */
  async function peek<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
    await db.query("BEGIN");
    try {
      for (const table of TABLES) {
        if ((await db.query("SELECT to_regclass($1) AS t", [`vistoria.${table}`])).rows[0].t) await db.query(`ALTER TABLE vistoria.${table} NO FORCE ROW LEVEL SECURITY`);
      }
      return (await db.query<T>(sql)).rows;
    } finally {
      await db.query("ROLLBACK");
    }
  }
  /** Carga com os gatilhos próprios desligados: laudos históricos já concluídos, com data antiga. */
  async function load(tenant: { id: string; account: string; type: string }, count: number): Promise<void> {
    await db.query("BEGIN");
    await db.query(SET_TENANT_CONTEXT_SQL, [tenant.id]);
    for (const table of ["inspections", "inspection_laudos"]) await db.query(`ALTER TABLE vistoria.${table} DISABLE TRIGGER USER`);
    await db.query("CREATE TEMP TABLE load_ids ON COMMIT DROP AS SELECT n, gen_random_uuid() AS inspection, gen_random_uuid() AS laudo FROM generate_series(1, $1::int) n", [count]);
    await db.query(
      `INSERT INTO vistoria.inspections (id, tenant_id, number, responsible_account_id, created_by_account_id, inspection_type_id, inspection_date, client_name, plate, chassis, brand, model, situation, status)
       SELECT inspection, $1, n, $2, $2, $3, DATE '2025-01-10', 'Cliente Antigo', 'ABC1D23', '9BWZZZ377VT004251', 'Fiat', 'Uno', 'PARTICULAR', 'COMPLETED' FROM load_ids`,
      [tenant.id, tenant.account, tenant.type],
    );
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    await db.query(
      `INSERT INTO vistoria.inspection_laudos (id, tenant_id, inspection_id, laudo_number, verification_code, content_digest, object_key, size_bytes, sha256, issued_by_account_id, issued_at)
       SELECT laudo, $1::uuid, inspection, 'TV-2025-' || lpad(n::text, 6, '0'),
              (SELECT 'TV-' || string_agg(CASE WHEN g IN (5, 9) THEN '-' ELSE '' END || substr($3, 1 + floor(random() * 32)::int + 0 * n, 1), '' ORDER BY g) FROM generate_series(1, 12) g),
              repeat('a', 64), 'tenants/' || $1::uuid::text || '/inspections/' || inspection || '/laudos/' || laudo || '.pdf', 1000 + n, md5(n::text) || md5(laudo::text), $2::uuid,
              TIMESTAMPTZ '2025-01-10 12:00:00Z' + n * interval '1 minute' FROM load_ids`,
      [tenant.id, tenant.account, alphabet],
    );
    for (const table of ["inspections", "inspection_laudos"]) await db.query(`ALTER TABLE vistoria.${table} ENABLE TRIGGER USER`);
    await db.query("COMMIT");
  }

  beforeEach(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "mig");
    db = new pg.Client(temp.clientConfig);
    await db.connect();
    await migrate("up", { dir: before.dir });
    tenants.length = 0;
    for (const name of ["A", "B"]) {
      const plan = buildSeedPlan(parseSeedArgs(["--email", `mig-${name.toLowerCase()}@exemplo.test`, "--tenant", `Empresa ${name}:SUPER_ADMIN`]), HASH, () => randomUUID());
      await executeSeedPlan(db, plan);
      const id = plan.tenants[0]!.id;
      await db.query("BEGIN");
      await db.query(SET_TENANT_CONTEXT_SQL, [id]);
      const type = (await db.query<{ id: string }>("INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES ($1, 'Cautelar', 100) RETURNING id", [id])).rows[0]!.id;
      await db.query("COMMIT");
      tenants.push({ id, account: plan.account.id, type });
    }
  }, 120_000);
  afterEach(async () => {
    await db?.end();
    await temp?.drop();
  }, 60_000);

  const snapshot = async () => ({
    laudos: await peek("SELECT * FROM vistoria.inspection_laudos ORDER BY id"),
    inspections: await peek("SELECT * FROM vistoria.inspections ORDER BY id"),
  });
  const forced = async () => (await db.query("SELECT bool_and(relrowsecurity AND relforcerowsecurity) AS ok FROM pg_class WHERE relnamespace = 'vistoria'::regnamespace AND relkind = 'r'")).rows[0].ok as boolean;
  const triggersOff = async () => (await db.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgenabled <> 'O' AND NOT tgisinternal")).rows[0].n as number;
  const emissions = () => peek<Record<string, unknown>>(`SELECT ${EMISSION_COLUMNS} FROM vistoria.inspection_laudo_emissions ORDER BY id`);
  const expected = () =>
    peek<Record<string, unknown>>(
      "SELECT id, tenant_id, inspection_id, object_key, issued_by_account_id AS requested_by_account_id, 'confirmed' AS state, issued_at AS created_at, issued_at AS settled_at, NULL AS file_status FROM vistoria.inspection_laudos ORDER BY id",
    );
  /** Laudo novo, como a versão ANTIGA da API o grava: sem emissão. */
  async function legacyLaudo(client: pg.Client, tenant: (typeof tenants)[number], number: number): Promise<string> {
    await client.query(SET_TENANT_CONTEXT_SQL, [tenant.id]);
    const inspection = randomUUID();
    const laudo = randomUUID();
    await client.query("INSERT INTO vistoria.inspections (id, tenant_id, number, responsible_account_id, created_by_account_id) VALUES ($1, $2, $3, $4, $4)", [inspection, tenant.id, number, tenant.account]);
    await client.query(
      `INSERT INTO vistoria.inspection_laudos (tenant_id, id, inspection_id, laudo_number, verification_code, content_digest, object_key, size_bytes, sha256, issued_by_account_id)
       VALUES ($1, $2, $3, 'TV-2026-000999', $4, $5, $6, 10, $5, $7)`,
      [tenant.id, laudo, inspection, buildVerificationCode(), "d".repeat(64), `tenants/${tenant.id}/inspections/${inspection}/laudos/${laudo}.pdf`, tenant.account],
    );
    return laudo;
  }

  it("banco sem laudo nenhum: aplica, não cria emissão, desfaz e reaplica", async () => {
    expect(await migrate("up")).toHaveLength(2);
    expect(await emissions()).toEqual([]);
    expect(await migrate("down", { count: 2 })).toHaveLength(2);
    expect(await migrate("up")).toHaveLength(2);
    expect([await forced(), await triggersOff()]).toEqual([true, 0]);
  }, 120_000);

  it("laudos de duas empresas: uma emissão confirmada por laudo, com os dados do laudo; nada antigo muda; rollback e reaplicação idênticos", async () => {
    await load(tenants[0]!, 25);
    await load(tenants[1]!, 5);
    const original = await snapshot();
    expect(original.laudos).toHaveLength(30);
    // Conferência prévia documentada: nada a corrigir.
    expect(await peek(documented("Antes de aplicar"))).toEqual([]);

    expect(await migrate("up")).toHaveLength(2);
    const created = await emissions();
    expect(created).toEqual(await expected());
    expect(created).toHaveLength(30);
    // Arquivo NÃO presumido íntegro: a conciliação ainda vai conferir.
    expect(created.every((row) => row.file_status === null)).toBe(true);
    // Vínculo com a vistoria: a emissão, o laudo e a vistoria são da mesma empresa.
    expect(
      await peek(`SELECT e.id FROM vistoria.inspection_laudo_emissions e LEFT JOIN vistoria.inspections i ON i.id = e.inspection_id AND i.tenant_id = e.tenant_id AND i.status = 'COMPLETED' WHERE i.id IS NULL`),
    ).toEqual([]);
    expect(await snapshot()).toEqual(original);
    expect([await forced(), await triggersOff()]).toEqual([true, 0]);

    // Unicidade: a mesma emissão não entra duas vezes, nem com outro id para o mesmo arquivo.
    await db.query("BEGIN");
    await db.query(SET_TENANT_CONTEXT_SQL, [tenants[0]!.id]);
    const again = created.find((row) => row.tenant_id === tenants[0]!.id)!;
    const insert = "INSERT INTO vistoria.inspection_laudo_emissions (tenant_id, id, inspection_id, object_key, requested_by_account_id) VALUES ($1, $2, $3, $4, $5)";
    await expect(db.query(insert, [again.tenant_id, again.id, again.inspection_id, again.object_key, again.requested_by_account_id])).rejects.toMatchObject({ code: "23505" });
    await db.query("ROLLBACK");

    expect(await migrate("down", { count: 2 })).toHaveLength(2);
    expect((await db.query("SELECT to_regclass('vistoria.inspection_laudo_emissions') AS t")).rows[0].t).toBeNull();
    expect(await snapshot()).toEqual(original);
    expect(await forced()).toBe(true);
    expect(await migrate("up")).toHaveLength(2);
    expect(await emissions()).toEqual(created);
    expect(await snapshot()).toEqual(original);
  }, 120_000);

  it("rollback recusado com emissão pendente ou órfã: estrutura, dados e RLS intactos", async () => {
    await load(tenants[0]!, 2);
    await migrate("up");
    const [laudo] = await peek<{ inspection_id: string }>("SELECT inspection_id FROM vistoria.inspection_laudos LIMIT 1");
    const id = randomUUID();
    await db.query("BEGIN");
    await db.query(SET_TENANT_CONTEXT_SQL, [tenants[0]!.id]);
    await db.query("INSERT INTO vistoria.inspection_laudo_emissions (tenant_id, id, inspection_id, object_key, requested_by_account_id) VALUES ($1, $2, $3, $4, $5)", [
      tenants[0]!.id, id, laudo!.inspection_id, `tenants/${tenants[0]!.id}/inspections/${laudo!.inspection_id}/laudos/${id}.pdf`, tenants[0]!.account,
    ]);
    await db.query("COMMIT");
    expect(await migrate("down")).toHaveLength(1); // a segunda migration volta sem perda
    await expect(migrate("down")).rejects.toThrow(/pendentes ou órfãs/);
    expect(await emissions()).toHaveLength(3);
    expect(await forced()).toBe(true);
    expect(await migrate("up")).toHaveLength(1);
    expect((await emissions()).filter((row) => row.state === "pending")).toHaveLength(1);
  }, 120_000);

  it.each([
    ["chave do arquivo fora do padrão", "inspection_laudos_object_key_check", "object_key = 'laudos-antigos/' || id || '.pdf'"],
    ["autor sem vínculo com a empresa", "inspection_laudos_issued_by_membership_fkey", "issued_by_account_id = gen_random_uuid()"],
    ["vistoria inexistente", "inspection_laudos_inspection_fkey, DROP CONSTRAINT inspection_laudos_object_key_check", "inspection_id = gen_random_uuid()"],
    ["autor ausente", null, "issued_by_account_id = NULL"],
    ["chave ausente", null, "object_key = NULL"],
  ])("laudo inconsistente (%s): a conferência prévia aponta, a migration para inteira e nada é alterado", async (_label, constraint, change) => {
    await load(tenants[0]!, 3);
    // Só o teste consegue criar este dado: o esquema real o impede.
    await db.query("ALTER TABLE vistoria.inspection_laudos DISABLE TRIGGER USER");
    if (constraint) await db.query(`ALTER TABLE vistoria.inspection_laudos DROP CONSTRAINT ${constraint}`);
    else await db.query(`ALTER TABLE vistoria.inspection_laudos ALTER COLUMN ${change.split(" ")[0]!} DROP NOT NULL`);
    await db.query("ALTER TABLE vistoria.inspection_laudos NO FORCE ROW LEVEL SECURITY");
    const broken = (await db.query<{ id: string }>(`UPDATE vistoria.inspection_laudos SET ${change} WHERE id = (SELECT id FROM vistoria.inspection_laudos ORDER BY id LIMIT 1) RETURNING id`)).rows[0]!.id;
    await db.query("ALTER TABLE vistoria.inspection_laudos FORCE ROW LEVEL SECURITY");
    await db.query("ALTER TABLE vistoria.inspection_laudos ENABLE TRIGGER USER");
    const original = await snapshot();

    expect((await peek<{ id: string }>(documented("Antes de aplicar"))).map((row) => row.id)).toEqual([broken]);
    await expect(migrate("up")).rejects.toThrow();
    expect((await db.query("SELECT to_regclass('vistoria.inspection_laudo_emissions') AS t")).rows[0].t).toBeNull();
    expect(await snapshot()).toEqual(original);
    expect(await forced()).toBe(true);
  }, 120_000);

  it("versão antiga da API entre as duas migrations: o laudo dela ganha a emissão; depois disso, laudo sem emissão é recusado", async () => {
    await load(tenants[0]!, 2);
    expect(await migrate("up", { dir: first.dir })).toHaveLength(1);
    expect(await verifyRequiredSchema(db as never)).toEqual({ ok: false, reason: "migration_missing" });
    await db.query("BEGIN");
    const legacy = await legacyLaudo(db, tenants[0]!, 3);
    await db.query("COMMIT");
    expect(await peek(documented("Laudos sem emissão"))).toMatchObject([{ id: legacy }]);

    expect(await migrate("up")).toHaveLength(1);
    expect(await emissions()).toEqual(await expected());
    expect(await peek(documented("Laudos sem emissão"))).toEqual([]);
    expect(await verifyRequiredSchema(db as never)).toEqual({ ok: true });
    await db.query("BEGIN");
    await expect(legacyLaudo(db, tenants[0]!, 4)).rejects.toMatchObject({ code: "23514", message: "Laudo exige a emissão registrada e pendente." });
    await db.query("ROLLBACK");
    expect(await triggersOff()).toBe(0);
  }, 120_000);

  it("emissão que diverge do laudo: a segunda migration para e nada muda", async () => {
    await load(tenants[0]!, 2);
    await migrate("up", { dir: first.dir });
    await db.query("BEGIN");
    for (const table of ["inspection_laudos", "inspection_laudo_emissions"]) await db.query(`ALTER TABLE vistoria.${table} NO FORCE ROW LEVEL SECURITY`);
    await db.query("ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER USER");
    await db.query("UPDATE vistoria.inspection_laudo_emissions SET state = 'discarded' WHERE id = (SELECT id FROM vistoria.inspection_laudo_emissions ORDER BY id LIMIT 1)");
    await db.query("ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER USER");
    for (const table of ["inspection_laudos", "inspection_laudo_emissions"]) await db.query(`ALTER TABLE vistoria.${table} FORCE ROW LEVEL SECURITY`);
    await db.query("COMMIT");
    const held = await emissions();
    await expect(migrate("up")).rejects.toThrow(/1 laudo\(s\) com emissão divergente/);
    expect(await emissions()).toEqual(held);
    expect([await forced(), await triggersOff()]).toEqual([true, 0]);
  }, 120_000);

  it("bloqueios: espera a emissão em andamento da versão antiga e a inclui; com lock_timeout, desiste sem alterar nada", async () => {
    await load(tenants[0]!, 2);
    const issuer = new pg.Client(temp.clientConfig);
    await issuer.connect();
    try {
      await issuer.query("BEGIN");
      const running = await legacyLaudo(issuer, tenants[0]!, 3);
      await expect(migrate("up", { lockTimeout: "300ms" })).rejects.toThrow(/lock timeout/);
      expect((await db.query("SELECT to_regclass('vistoria.inspection_laudo_emissions') AS t")).rows[0].t).toBeNull();
      expect(await forced()).toBe(true);

      let finished = false;
      const migrating = migrate("up").finally(() => (finished = true));
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(finished).toBe(false);
      await issuer.query("COMMIT");
      expect(await migrating).toHaveLength(2);
      const created = await emissions();
      expect(created).toEqual(await expected());
      expect(created.map((row) => row.id)).toContain(running);
    } finally {
      await issuer.end();
    }
  }, 120_000);

  it("duração com 50.000 laudos: as duas migrations juntas cabem na janela de manutenção", async () => {
    await load(tenants[0]!, 50_000);
    const start = performance.now();
    await migrate("up");
    const seconds = (performance.now() - start) / 1000;
    console.info(`migrations das emissões com 50.000 laudos: ${seconds.toFixed(2)} s`);
    expect((await peek<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspection_laudo_emissions WHERE state = 'confirmed'"))[0]!.n).toBe(50_000);
    expect(seconds).toBeLessThan(60);
  }, 180_000);

  it("reparo documentado do laudo sem emissão: liga só o que falta, e o arquivo segue para conferência", async () => {
    await load(tenants[0]!, 3);
    await migrate("up");
    const complete = await emissions();
    await db.query("BEGIN");
    await db.query("ALTER TABLE vistoria.inspection_laudo_emissions NO FORCE ROW LEVEL SECURITY");
    await db.query("ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER USER");
    await db.query("DELETE FROM vistoria.inspection_laudo_emissions WHERE id = $1", [complete[1]!.id]);
    await db.query("ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER USER");
    await db.query("ALTER TABLE vistoria.inspection_laudo_emissions FORCE ROW LEVEL SECURITY");
    await db.query("COMMIT");
    expect(await peek(documented("Laudos sem emissão"))).toMatchObject([{ id: complete[1]!.id }]);
    // O runbook roda como superusuário, que não é sujeito à RLS; o dono de teste a suspende na mesma transação.
    const repair = documented("Reparo");
    const relax = "ALTER TABLE vistoria.inspection_laudos NO FORCE ROW LEVEL SECURITY; ALTER TABLE vistoria.inspection_laudo_emissions NO FORCE ROW LEVEL SECURITY;";
    await db.query(repair.replace("BEGIN;", `BEGIN; ${relax}`).replace("COMMIT;", `${relax.replaceAll("NO FORCE", "FORCE")} COMMIT;`));
    expect(await emissions()).toEqual(complete);
    expect([await forced(), await triggersOff()]).toEqual([true, 0]);
  }, 120_000);
});
