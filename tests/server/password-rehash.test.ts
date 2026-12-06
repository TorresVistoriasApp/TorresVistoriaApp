import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { createPasswordHasher, type PasswordVerifyResult } from "../../server/src/modules/auth/password/password-hasher.ts";
import {
  rehashPasswordIfNeeded,
  replacePasswordHashIfUnchanged,
  type PasswordHashWriter,
} from "../../server/src/modules/auth/password/password-rehash.ts";

/** P1.3.2B — rehash por compare-and-swap (banco falso; integração real em arquivo próprio). */

const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
const PASSWORD = "senha-sintetica-rehash";
const config = loadConfig({ NODE_ENV: "test" }).passwordHashing;

function fakeDb(rowCount: number | Error) {
  const query = vi.fn(async (_text: string, _values?: unknown[]) => {
    if (rowCount instanceof Error) throw rowCount;
    return { rows: [], rowCount };
  });
  return { db: { query } as unknown as PasswordHashWriter, query };
}

const verified = (needsRehash: boolean): PasswordVerifyResult => ({ ok: true, needsRehash, algorithm: "argon2id" });

describe("replacePasswordHashIfUnchanged", () => {
  it("UPDATE condicionado ao id e ao hash anterior; não toca password_changed_at", async () => {
    const hasher = createPasswordHasher({ config });
    const oldHash = await hasher.hash(PASSWORD);
    const newHash = await hasher.hash(PASSWORD);
    const { db, query } = fakeDb(1);

    await expect(
      replacePasswordHashIfUnchanged(db, { accountId: ACCOUNT_ID, expectedHash: oldHash, newHash }),
    ).resolves.toBe(true);

    const [sql, values] = query.mock.calls[0]!;
    const normalized = sql.replace(/\s+/g, " ").trim();
    expect(normalized).toBe(
      "UPDATE iam.accounts SET password_hash = $3, password_algo = 'argon2id' WHERE id = $1 AND password_hash = $2",
    );
    expect(normalized).not.toContain("password_changed_at");
    expect(values).toEqual([ACCOUNT_ID, oldHash, newHash]);
  });

  it("nenhuma linha afetada (troca concorrente) → false", async () => {
    const newHash = await createPasswordHasher({ config }).hash(PASSWORD);
    const { db } = fakeDb(0);
    await expect(
      replacePasswordHashIfUnchanged(db, { accountId: ACCOUNT_ID, expectedHash: "$argon2id$antigo", newHash }),
    ).resolves.toBe(false);
  });

  it("recusa gravar algo que não seja PHC Argon2id válido (sem consultar o banco)", async () => {
    const { db, query } = fakeDb(1);
    for (const newHash of ["", "texto", `$2a$10$${"c".repeat(53)}`]) {
      await expect(
        replacePasswordHashIfUnchanged(db, { accountId: ACCOUNT_ID, expectedHash: "x", newHash }),
      ).rejects.toThrow(/PHC Argon2id/);
    }
    expect(query).not.toHaveBeenCalled();
  });
});

describe("rehashPasswordIfNeeded", () => {
  const failures: PasswordVerifyResult[] = [
    { ok: false, needsRehash: false, reason: "mismatch" },
    { ok: false, needsRehash: false, reason: "reset_required" },
    { ok: false, needsRehash: false, reason: "error" },
    verified(false),
  ];

  it.each(failures)("sem verificação bem-sucedida com needsRehash → nada é feito (%o)", async (verification) => {
    const hasher = createPasswordHasher({ config });
    const hashSpy = vi.spyOn(hasher, "hash");
    const { db, query } = fakeDb(1);
    await expect(
      rehashPasswordIfNeeded({ hasher, db }, { accountId: ACCOUNT_ID, storedHash: "x", password: PASSWORD, verification }),
    ).resolves.toBe("not_needed");
    expect(hashSpy).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("verificação ok + needsRehash → gera novo Argon2id e atualiza", async () => {
    const hasher = createPasswordHasher({ config });
    const { db, query } = fakeDb(1);
    const stored = `$2a$10$${"d".repeat(53)}`;
    await expect(
      rehashPasswordIfNeeded(
        { hasher, db },
        { accountId: ACCOUNT_ID, storedHash: stored, password: PASSWORD, verification: verified(true) },
      ),
    ).resolves.toBe("updated");
    const values = query.mock.calls[0]![1]!;
    expect(values[0]).toBe(ACCOUNT_ID);
    expect(values[1]).toBe(stored);
    const newHash = values[2] as string;
    expect((await hasher.verify(PASSWORD, { hash: newHash, algorithm: "argon2id" })).ok).toBe(true);
  });

  it("hash alterado no meio tempo → conflict (nada sobrescrito)", async () => {
    const { db } = fakeDb(0);
    await expect(
      rehashPasswordIfNeeded(
        { hasher: createPasswordHasher({ config }), db },
        { accountId: ACCOUNT_ID, storedHash: "x", password: PASSWORD, verification: verified(true) },
      ),
    ).resolves.toBe("conflict");
  });

  it("erro no banco → failed, sem lançar e sem segredos no log", async () => {
    const lines: unknown[] = [];
    const logger = { warn: (object: Record<string, unknown>, message: string) => lines.push({ object, message }) };
    const { db } = fakeDb(new DatabaseQueryError("23514"));
    await expect(
      rehashPasswordIfNeeded(
        { hasher: createPasswordHasher({ config }), db, logger },
        { accountId: ACCOUNT_ID, storedHash: "hash-antigo-sintetico", password: PASSWORD, verification: verified(true) },
      ),
    ).resolves.toBe("failed");
    expect(lines).toEqual([{ object: { errorName: "DatabaseQueryError" }, message: "password rehash failed" }]);
    expect(JSON.stringify(lines)).not.toContain(PASSWORD);
  });
});
