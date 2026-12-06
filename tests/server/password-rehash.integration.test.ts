import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import {
  rehashPasswordIfNeeded,
  replacePasswordHashIfUnchanged,
} from "../../server/src/modules/auth/password/password-rehash.ts";
import {
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";

/**
 * Compare-and-swap do rehash contra PostgreSQL REAL e LOCAL.
 *
 * Roda só com TORRES_TEST_DATABASE_URL apontando para localhost, validada e
 * desmontada em campos explícitos por support/test-database.ts (definida mas
 * recusada → os testes falham). Cria um banco temporário `torres_pwtest_<aleatório>`,
 * aplica as migrations nele, usa apenas contas sintéticas e remove o banco ao
 * final. Não toca o banco de desenvolvimento.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const PASSWORD = `senha-sintetica-${randomBytes(4).toString("hex")}`;
const CHANGED_AT = "2026-01-01T00:00:00.000Z";

describe.skipIf(resolution.status === "absent")("rehash compare-and-swap no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let config: DatabaseConfig;
  let db: Database;

  const weak = createPasswordHasher({ config: loadConfig({ NODE_ENV: "test" }).passwordHashing });
  const strong = createPasswordHasher({
    config: loadConfig({ NODE_ENV: "test", PASSWORD_ARGON2_PASSES: "3" }).passwordHashing,
  });

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "pw");
    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config, direction: "up", logger });
    db = createPostgresDatabase(config, { logger });
  });

  afterAll(async () => {
    try {
      await db?.close();
    } finally {
      await temp?.drop();
    }
  });

  async function insertAccount(hash: string | null, algorithm: string | null) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, `conta-${id.slice(0, 8)}@exemplo.test`, hash, algorithm, CHANGED_AT],
    );
    return id;
  }

  const readAccount = async (id: string) =>
    (
      await db.query<{ password_hash: string; password_algo: string; password_changed_at: Date }>(
        "SELECT password_hash, password_algo, password_changed_at FROM iam.accounts WHERE id = $1",
        [id],
      )
    ).rows[0]!;

  it("verificação ok + política mais forte: atualiza hash, mantém password_changed_at", async () => {
    const oldHash = await weak.hash(PASSWORD);
    const id = await insertAccount(oldHash, "argon2id");
    const verification = await strong.verify(PASSWORD, { hash: oldHash, algorithm: "argon2id" });
    expect(verification).toMatchObject({ ok: true, needsRehash: true });

    await expect(
      rehashPasswordIfNeeded({ hasher: strong, db }, { accountId: id, storedHash: oldHash, password: PASSWORD, verification }),
    ).resolves.toBe("updated");

    const row = await readAccount(id);
    expect(row.password_hash).not.toBe(oldHash);
    expect(row.password_hash.startsWith("$argon2id$v=19$m=19456,t=3,p=1$")).toBe(true);
    expect(row.password_algo).toBe("argon2id");
    expect(row.password_changed_at.toISOString()).toBe(CHANGED_AT);
    expect((await strong.verify(PASSWORD, { hash: row.password_hash, algorithm: "argon2id" })).ok).toBe(true);
  });

  it("senha trocada no meio tempo: CAS não sobrescreve", async () => {
    const oldHash = await weak.hash(PASSWORD);
    const id = await insertAccount(oldHash, "argon2id");
    const verification = await strong.verify(PASSWORD, { hash: oldHash, algorithm: "argon2id" });

    // Troca concorrente (ex.: redefinição) antes do rehash.
    const concurrent = await strong.hash("nova-senha-sintetica");
    await db.query("UPDATE iam.accounts SET password_hash = $2 WHERE id = $1", [id, concurrent]);

    await expect(
      rehashPasswordIfNeeded({ hasher: strong, db }, { accountId: id, storedHash: oldHash, password: PASSWORD, verification }),
    ).resolves.toBe("conflict");
    expect((await readAccount(id)).password_hash).toBe(concurrent);
  });

  it("bcrypt legado → argon2id juntos (accounts_password_pair_check respeitado)", async () => {
    const legacy = `$2a$10$${"e".repeat(53)}`;
    const id = await insertAccount(legacy, "bcrypt");
    const newHash = await strong.hash(PASSWORD);
    await expect(replacePasswordHashIfUnchanged(db, { accountId: id, expectedHash: legacy, newHash })).resolves.toBe(true);
    const row = await readAccount(id);
    expect(row).toMatchObject({ password_hash: newHash, password_algo: "argon2id" });
    expect(row.password_changed_at.toISOString()).toBe(CHANGED_AT);
  });

  it("conta sem senha não é alterada", async () => {
    const id = await insertAccount(null, null);
    const newHash = await strong.hash(PASSWORD);
    await expect(replacePasswordHashIfUnchanged(db, { accountId: id, expectedHash: "x".repeat(20), newHash })).resolves.toBe(
      false,
    );
    const row = await db.query("SELECT password_hash, password_algo FROM iam.accounts WHERE id = $1", [id]);
    expect(row.rows[0]).toEqual({ password_hash: null, password_algo: null });
  });
});
