import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Migration } from "node-pg-migrate";
import { getActions } from "node-pg-migrate/sqlMigration";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { buildRunnerOptions, MIGRATIONS_DIR } from "../../server/src/infra/database/migrations.ts";
import * as repository from "../../server/src/modules/auth/session/session-repository.ts";

/**
 * P1.3.3B / P1.3.3B.2 — verificações estáticas do SQL do repositório e da
 * migration de família, sem banco. A execução real contra PostgreSQL está em
 * sessions.integration.test.ts (não executada sem banco local).
 */

const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();
const ALL_SQL = Object.entries(repository).filter(([name, value]) => name.endsWith("_SQL") && typeof value === "string") as Array<
  [string, string]
>;

describe("SQL do repositório", () => {
  it("todas as instruções são parametrizadas e usam o relógio do PostgreSQL", () => {
    expect(ALL_SQL.length).toBeGreaterThanOrEqual(8);
    for (const [name, sql] of ALL_SQL) {
      expect(sql, name).toMatch(/\$1/);
      expect(sql, name).not.toMatch(/\$\{/); // nenhum template não resolvido
      expect(sql, name).not.toMatch(/'\s*\+|\|\|/); // nenhuma concatenação de texto no SQL
      if (/UPDATE|INSERT/.test(sql) || name.startsWith("FIND")) expect(sql, name).toMatch(/now\(\)/);
    }
  });

  it("busca ativa valida revogação, os dois prazos e a conta ativa", () => {
    const sql = flat(repository.FIND_ACTIVE_SESSION_SQL);
    for (const condition of [
      "s.revoked_at IS NULL",
      "s.idle_expires_at > now()",
      "s.absolute_expires_at > now()",
      "a.status = 'active'",
    ]) {
      expect(sql).toContain(condition);
    }
    expect(sql).not.toMatch(/locked_until/);
  });

  it("renovação: LEAST com a absoluta, só avança e respeita o intervalo", () => {
    const sql = flat(repository.TOUCH_SESSION_SQL);
    expect(sql).toContain("LEAST(GREATEST(s.idle_expires_at, now() +");
    expect(sql).toContain("s.absolute_expires_at)");
    expect(sql).toContain("s.last_seen_at <= now() -");
    expect(sql).toContain("s.revoked_at IS NULL");
  });

  it("rotação: uma instrução (CTE), compare-and-swap e família/absoluta preservadas", () => {
    const sql = flat(repository.ROTATE_SESSION_SQL);
    expect(sql).toMatch(/^WITH previous AS \( UPDATE iam\.sessions/);
    expect(sql).toContain("revoked_reason = 'rotated'");
    expect(sql).toContain("s.revoked_at IS NULL");
    expect(sql).toContain("a.status = 'active'");
    expect(sql).toMatch(/INSERT INTO iam\.sessions AS s \(account_id, family_id, token_hash/);
    expect(sql).toContain("LEAST(now() +");
    expect(sql).toMatch(/absolute_expires_at\), absolute_expires_at/);
    expect(sql.match(/;/g)).toBeNull();
  });

  it("P1.3.3B.2: nenhuma instrução revoga família ou audita automaticamente; nada grava 'token_reuse'", () => {
    expect(Object.keys(repository)).not.toContain("REVOKE_FAMILY_ON_REUSE_SQL");
    expect(Object.keys(repository)).not.toContain("revokeFamilyOnTokenReuse");
    for (const [name, sql] of ALL_SQL) {
      expect(sql, name).not.toContain("token_reuse");
      expect(sql, name).not.toMatch(/auth_events/);
    }
    // A busca pelo hash (usada na validação) é somente leitura.
    expect(flat(repository.FIND_SESSION_BY_HASH_SQL)).toMatch(/^SELECT /);
    expect(repository.FIND_SESSION_BY_HASH_SQL).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/);
  });

  it("criação exige conta ativa na mesma instrução e não aceita empresa/MFA do chamador", () => {
    const sql = flat(repository.CREATE_SESSION_SQL);
    expect(sql).toContain("WHERE a.id = $1 AND a.status = 'active'");
    expect(sql).toContain("(account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at)");
    // Antes do RETURNING: empresa, MFA e família não vêm do chamador (família = DEFAULT).
    const write = sql.slice(0, sql.indexOf("RETURNING"));
    expect(write).not.toMatch(/active_tenant_id|mfa_verified_at|family_id/);
  });

  it("revogação global aceita exceção opcional; família restrita à conta", () => {
    expect(flat(repository.REVOKE_ACCOUNT_SESSIONS_SQL)).toContain("($3::uuid IS NULL OR s.id <> $3::uuid)");
    expect(flat(repository.REVOKE_FAMILY_SQL)).toContain("s.family_id = $1 AND s.account_id = $2 AND s.revoked_at IS NULL");
  });

  it("parâmetros: o hash vai como bytea (Buffer), nunca o token", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const db = { query } as unknown as repository.SessionDb;
    const hash = Buffer.alloc(32, 1);
    await repository.findSessionByTokenHash(db, hash, 300_000);
    await repository.rotateSession(db, "id", hash, 1_800_000);
    for (const call of query.mock.calls as unknown as Array<[string, unknown[]]>) {
      expect(call[1].some((value) => Buffer.isBuffer(value) && value.equals(hash))).toBe(true);
    }
  });
});

describe("migration de família de sessões", () => {
  async function load() {
    const file = (await readdir(MIGRATIONS_DIR)).find((name) => name.endsWith("_add-session-family.sql"))!;
    const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    const downStart = sql.search(/^-- Down Migration/m);
    return { file, up: sql.slice(0, downStart), down: sql.slice(downStart) };
  }

  it("vem depois da migration IAM inicial", async () => {
    const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
    const { file } = await load();
    expect(files.indexOf(file)).toBeGreaterThan(files.findIndex((name) => name.endsWith("_create-iam-schema.sql")));
  });

  it("Up é aditiva: coluna NOT NULL com DEFAULT volátil, índice parcial, CHECK ampliado", async () => {
    const { up } = await load();
    const code = flat(up.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n"));
    expect(code).toContain("ALTER TABLE iam.sessions ADD COLUMN family_id uuid NOT NULL DEFAULT gen_random_uuid();");
    expect(code).toContain("CREATE INDEX sessions_family_active_idx ON iam.sessions (family_id) WHERE revoked_at IS NULL;");
    expect(code).toContain("'rotated', 'admin', 'token_reuse'");
    expect(code).not.toMatch(/\b(DROP TABLE|CREATE TABLE|TRUNCATE|DELETE|UPDATE|CASCADE|DROP COLUMN)\b/i);
    // Só iam.sessions é alterada.
    expect(code.match(/ALTER TABLE (\S+)/g)).toEqual(["ALTER TABLE iam.sessions", "ALTER TABLE iam.sessions"]);
  });

  const codeOf = (sql: string) => flat(sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n"));

  it("Down desfaz só o acrescentado, sem CASCADE e sem alterar dados", async () => {
    const code = codeOf((await load()).down);
    expect(code).toContain("DROP INDEX iam.sessions_family_active_idx;");
    expect(code).toContain("ALTER TABLE iam.sessions DROP COLUMN family_id;");
    expect(code).toContain("'mfa_elevated', 'rotated', 'admin' ))");
    // 'token_reuse' só aparece na verificação, nunca no CHECK restaurado.
    expect(code.slice(code.indexOf("ALTER TABLE"))).not.toContain("token_reuse");
    expect(code).not.toMatch(/\b(CASCADE|DROP TABLE|UPDATE|DELETE|INSERT|TRUNCATE)\b/i);
  });

  it("Down: trava a tabela e verifica 'token_reuse' ANTES de qualquer alteração de estrutura", async () => {
    const code = codeOf((await load()).down);
    const lock = code.indexOf("LOCK TABLE iam.sessions IN ACCESS EXCLUSIVE MODE;");
    const check = code.indexOf("IF EXISTS (SELECT 1 FROM iam.sessions WHERE revoked_reason = 'token_reuse') THEN RAISE EXCEPTION");
    const firstChange = Math.min(
      ...["ALTER TABLE", "DROP INDEX", "DROP CONSTRAINT"].map((statement) => code.indexOf(statement)).filter((index) => index >= 0),
    );
    expect(lock).toBe(0);
    expect(check).toBeGreaterThan(lock);
    expect(firstChange).toBeGreaterThan(check);
    expect(code).toContain("Decisão manual necessária sobre esses registros; nenhuma estrutura nem dado foi alterado.");
    // Ordem do restante: CHECK original → índice → coluna.
    expect(code.indexOf("DROP INDEX")).toBeGreaterThan(code.indexOf("ADD CONSTRAINT sessions_revoked_reason_check"));
    expect(code.indexOf("DROP COLUMN family_id")).toBeGreaterThan(code.indexOf("DROP INDEX"));
  });

  describe("Down executado pelo node-pg-migrate (cliente falso, sem banco)", () => {
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

    async function runDown(failOnCheck: boolean) {
      const { file } = await load();
      const content = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      const sent: string[] = [];
      const db = {
        query: async (sql: string) => {
          sent.push(sql);
          // Simula o RAISE EXCEPTION do PostgreSQL quando há linhas 'token_reuse'.
          if (failOnCheck && sql.includes("RAISE EXCEPTION")) throw new Error("Rollback de add-session-family interrompido");
          return { rows: [], rowCount: 0 };
        },
      };
      const options = buildRunnerOptions({ dbClient: {} as pg.ClientBase, direction: "down", logger: silent });
      const migration = new Migration(db as never, path.join(MIGRATIONS_DIR, file), getActions(content) as ConstructorParameters<typeof Migration>[2], options, {}, silent);
      const outcome = await migration.apply("down").then(
        () => "ok" as const,
        (error: Error) => error.message,
      );
      return { sent, outcome };
    }

    it("sem 'token_reuse': BEGIN → trava/verificação/estrutura → histórico → COMMIT, numa transação", async () => {
      const { sent, outcome } = await runDown(false);
      expect(outcome).toBe("ok");
      expect(sent).toHaveLength(4);
      expect(sent[0]).toBe("BEGIN;");
      expect(sent[1]).toMatch(/^\s*-- Down Migration[\s\S]*LOCK TABLE[\s\S]*RAISE EXCEPTION[\s\S]*DROP COLUMN family_id;/);
      expect(sent[2]).toMatch(/^DELETE FROM "public"\."pgmigrations" WHERE name='\d{17}_add-session-family';$/);
      expect(sent[3]).toBe("COMMIT;");
    });

    it("com 'token_reuse': a falha da verificação interrompe antes do histórico e do COMMIT", async () => {
      const { sent, outcome } = await runDown(true);
      expect(outcome).toContain("Rollback de add-session-family interrompido");
      // Nada além de BEGIN e do bloco que falhou foi enviado: sem DELETE em pgmigrations,
      // sem COMMIT. A transação aberta é desfeita pelo PostgreSQL quando runMigrations
      // encerra o cliente (finally → client.end()).
      expect(sent).toHaveLength(2);
      expect(sent[0]).toBe("BEGIN;");
      expect(sent.filter((sql) => /^(COMMIT|DELETE FROM)/.test(sql.trim()))).toEqual([]);
    });
  });
});
