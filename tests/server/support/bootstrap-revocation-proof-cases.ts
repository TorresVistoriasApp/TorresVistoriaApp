import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../../server/src/infra/database/migrations.ts";
import { REVOKE_BOOTSTRAP_SQL } from "../../../server/src/modules/auth/mfa/mfa-bootstrap.ts";
import {
  attempt,
  consumedRecoveryCode,
  deleteAccount,
  expectRefused,
  iamCatalog,
  INSERT_LOGIN_SESSION,
  insertProof,
  inTx,
  loginFixture,
  newAdmin,
  newChallenge,
  OK,
  openAuthorization,
  operate,
  pidOf,
  proofsOf,
  prove,
  proveWithoutRevocation,
  recordStep,
  revocationEventsOf,
  revoke,
  rollback,
  TIMEOUT_MS,
  waitUntilBlocked,
  type Client,
  type Fixture,
  type Outcome,
} from "./mfa-operation-proofs-cases.ts";
import { migrationsUpTo, type MigrationSubset } from "./migration-subset.ts";
import { migrationsLogger, openSessionDbHarness, RUNTIME_GROUP, type SessionDbHarness } from "./session-db.ts";
import type { TestDatabaseResolution } from "./test-database.ts";

/**
 * P1.5.2.5.5 (etapa 2) — revogação de bootstrap com prova N5 (migration require-proof-for-bootstrap-revocation) no
 * PostgreSQL REAL, só em bancos TEMPORÁRIOS `torres_selvtest_<aleatório>` (nunca torres_dev), removidos ao final.
 *
 * Registrado por session-elevation.integration.test.ts: a lista de arquivos do wrapper aprovado é fixa.
 *
 * - "API" = conexão com `current_user = torres_runtime`; "dono" = papel de teste, que é dono das tabelas e não é
 *   superusuário. Nenhum caso usa superusuário.
 * - Para provar uma camada isolada, alguns casos desligam UM gatilho como dono. Isso só existe no banco temporário e é
 *   desfeito (na própria transação ou religando o gatilho).
 * - O COMMIT faz parte do resultado: é nele que a prova sem revogação é recusada.
 */

const NEW_MIGRATION = "require-proof-for-bootstrap-revocation";
const PREVIOUS_MIGRATION = "create-mfa-operation-proofs";

const NO_PROOF = /exige a prova de operação do autor, nesta transação/;
const ORPHAN = /Prova de operação sem a operação correspondente/;
const OTHER_TRANSACTION = /exige o passo TOTP consumido nesta transação/;
const LINK_IS_DATABASE_ONLY = /Prova da revogação é definida só pelo banco/;
const EVENT_IS_DATABASE_ONLY = /gravado só pelo banco, na revogação/;
const STEP_REUSED = /último passo TOTP usado só pode avançar/;

const INSERT_EVENT = `INSERT INTO iam.auth_events (account_id, event, session_id, bootstrap_authorization_id, operation_proof_id)
  VALUES ($1, $2, $3, $4, $5)`;

const xidOf = async (client: Client) => (await client.query<{ xid: string }>("SELECT pg_current_xact_id()::text AS xid")).rows[0]!.xid;

const stampOf = async (h: SessionDbHarness, accountId: string) =>
  (
    await h.owner.query<{ step: string | null; stamp: string | null }>(
      "SELECT last_used_step::text AS step, last_used_transaction_id::text AS stamp FROM iam.mfa_totp_factors WHERE account_id = $1",
      [accountId],
    )
  ).rows[0]!;

const authorizationOf = async (h: SessionDbHarness, authorizationId: string) =>
  (
    await h.owner.query<{ revoked: boolean; author: string | null; proof: string | null }>(
      "SELECT revoked_at IS NOT NULL AS revoked, revoked_by_account_id AS author, revocation_proof_id AS proof FROM iam.mfa_bootstrap_authorizations WHERE id = $1",
      [authorizationId],
    )
  ).rows[0];

/** Tudo o que a operação N5 grava: comparar antes e depois mostra qualquer resíduo. */
const stateOf = async (h: SessionDbHarness, f: Fixture, authorizationId: string) => ({
  factor: await stampOf(h, f.accountId),
  proofs: await proofsOf(h, f.accountId),
  authorization: await authorizationOf(h, authorizationId),
  events: await revocationEventsOf(h.owner, authorizationId),
});

/** Roda `work` com UM gatilho desligado pelo dono e o religa sempre. */
async function withTriggerDisabled(owner: Client, table: string, trigger: string, work: () => Promise<unknown>): Promise<void> {
  await owner.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  try {
    await work();
  } finally {
    await rollback(owner);
    await owner.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  }
}

/** Registra os casos. Sem banco de teste configurado, tudo é ignorado. */
export function describeBootstrapRevocationProof(resolution: TestDatabaseResolution): void {
  describe.skipIf(resolution.status === "absent")("P1.5.2.5.5 — revogação de bootstrap com prova N5 no PostgreSQL (integração)", () => {
    let opening: Promise<SessionDbHarness> | undefined;
    let h: SessionDbHarness;

    beforeAll(async () => {
      opening = openSessionDbHarness(resolution, "selv", {});
      h = await opening;
      for (const client of [h.runtime, h.runtime2, h.owner]) await client.query("SET statement_timeout = '15s'");
    }, 60_000);

    afterEach(async () => {
      for (const client of [h?.runtime, h?.runtime2, h?.owner]) await rollback(client);
    });

    afterAll(async () => {
      await (await opening?.catch(() => undefined))?.close();
    }, 60_000);

    // -------------------------------------------------------------------------------------------------------
    // A. Prova presa à transação
    // -------------------------------------------------------------------------------------------------------

    describe("A. vínculo transacional da prova", () => {
      it("A1. passo, prova e revogação na mesma transação → confirmados; fator e prova têm o identificador dela, e o vínculo é o da prova", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        let xid = "";
        let proofId = "";
        expect(
          await inTx(h.runtime, async (c) => {
            xid = await xidOf(c);
            ({ proofId } = await operate(c, f, authorizationId));
          }),
        ).toEqual(OK);
        const proof = await h.owner.query("SELECT transaction_id::text AS xid, target_id FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]);
        expect(proof.rows).toEqual([{ xid, target_id: authorizationId }]);
        expect((await stampOf(h, f.accountId)).stamp).toBe(xid);
        expect(await authorizationOf(h, authorizationId)).toEqual({ revoked: true, author: f.accountId, proof: proofId });
      });

      it("A2. prova ainda aberta em OUTRA transação do mesmo autor e alvo → a revogação é recusada", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        await h.runtime.query("BEGIN");
        await insertProof(h.runtime, f, await recordStep(h.runtime, f.accountId), { targetId: authorizationId });
        expectRefused(await inTx(h.runtime2, (c) => revoke(c, authorizationId, f.accountId)), "23514", NO_PROOF);
        await h.runtime.query("ROLLBACK");
        expect(await authorizationOf(h, authorizationId)).toEqual({ revoked: false, author: null, proof: null });
      });

      it("A3. prova CONFIRMADA por outra transação depois do nosso início → recusada, embora a comparação de horário a aceitasse", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        await h.runtime2.query("BEGIN");
        const started = (await h.runtime2.query<{ at: string }>("SELECT now()::text AS at")).rows[0]!.at;
        // Só com a conferência do COMMIT desligada uma prova sem revogação chega a ser confirmada.
        let orphan = "";
        await withTriggerDisabled(h.owner, "iam.mfa_operation_proofs", "mfa_operation_proofs_completed", async () => {
          const committed = await inTx(h.owner, async (c) => {
            orphan = (await insertProof(c, f, await recordStep(c, f.accountId), { targetId: authorizationId })).rows[0]!.id;
          });
          expect(committed).toEqual(OK);
        });
        const later = await h.owner.query<{ later: boolean }>("SELECT created_at >= $2::timestamptz AS later FROM iam.mfa_operation_proofs WHERE id = $1", [orphan, started]);
        expect(later.rows[0]!.later, "cenário: a prova é posterior ao início da transação").toBe(true);
        expectRefused(await attempt(revoke(h.runtime2, authorizationId, f.accountId)), "23514", NO_PROOF);
        await h.runtime2.query("ROLLBACK");

        // A prova antiga também não atrapalha: a operação completa usa a própria.
        let proofId = "";
        expect(await inTx(h.runtime, async (c) => void ({ proofId } = await operate(c, f, authorizationId)))).toEqual(OK);
        expect(proofId).not.toBe(orphan);
        expect((await authorizationOf(h, authorizationId))!.proof).toBe(proofId);
      });

      it("A4. transaction_id informado: a API não tem o privilégio (42501); para o dono, o gatilho sobrescreve", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const forge = async (c: Client) =>
          c.query<{ xid: string }>(
            `INSERT INTO iam.mfa_operation_proofs (account_id, session_id, factor_id, totp_step, operation, target_id, transaction_id)
             VALUES ($1, $2, $3, $4, 'mfa_bootstrap_revoke', $5, '1'::xid8) RETURNING transaction_id::text AS xid`,
            [f.accountId, f.sessionId, f.factorId, await recordStep(c, f.accountId), authorizationId],
          );
        expect((await inTx(h.runtime, forge)).code).toBe("42501");
        let seen: string[] = [];
        expect(
          await inTx(h.owner, async (c) => {
            seen = [(await forge(c)).rows[0]!.xid, await xidOf(c)];
            await revoke(c, authorizationId, f.accountId);
          }),
        ).toEqual(OK);
        expect(seen[0]).toBe(seen[1]);
        expect(seen[0]).not.toBe("1");
      });

      it("A5. única por transação, operação e alvo: segunda prova do MESMO alvo → 23505; alvos diferentes, cada um com o próprio passo → duas operações", async () => {
        const f = await loginFixture(h);
        const a = await openAuthorization(h.owner);
        const b = await openAuthorization(h.owner);
        const repeated = await inTx(h.runtime, async (c) => {
          for (let i = 0; i < 2; i++) await insertProof(c, f, await recordStep(c, f.accountId), { targetId: a.authorizationId });
        });
        expect([repeated.code, repeated.constraint]).toEqual(["23505", "mfa_operation_proofs_transaction_operation_target_key"]);
        expect(
          await inTx(h.runtime, async (c) => {
            await operate(c, f, a.authorizationId);
            await operate(c, f, b.authorizationId);
          }),
        ).toEqual(OK);
        for (const { authorizationId } of [a, b]) expect(await revocationEventsOf(h.owner, authorizationId)).toHaveLength(1);
        expect(await proofsOf(h, f.accountId)).toHaveLength(2);
      });

      it("A6. rollback da transação → passo, carimbo, prova, revogação e evento voltam ao estado anterior", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        await h.runtime.query("BEGIN");
        await operate(h.runtime, f, authorizationId);
        await h.runtime.query("ROLLBACK");
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
      });

      it("A7. savepoint: operação dentro dele vale com o identificador da transação principal; desfeita, não deixa resíduo e pode ser refeita", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        const undone = await inTx(h.runtime, async (c) => {
          await c.query("SAVEPOINT operacao");
          await operate(c, f, authorizationId);
          await c.query("ROLLBACK TO SAVEPOINT operacao");
        });
        expect(undone, "sem prova, nada a recusar no COMMIT").toEqual(OK);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);

        let xid = "";
        const redone = await inTx(h.runtime, async (c) => {
          xid = await xidOf(c);
          await c.query("SAVEPOINT operacao");
          const { step } = await operate(c, f, authorizationId);
          await c.query("ROLLBACK TO SAVEPOINT operacao");
          await operate(c, f, authorizationId, step); // o mesmo passo voltou a servir
          await c.query("RELEASE SAVEPOINT operacao");
        });
        expect(redone).toEqual(OK);
        expect((await stampOf(h, f.accountId)).stamp).toBe(xid);
        expect(await revocationEventsOf(h.owner, authorizationId)).toHaveLength(1);
      });

      it("A8. só a REVOGAÇÃO desfeita (savepoint), com a prova mantida → o COMMIT recusa e desfaz tudo", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        const result = await inTx(h.runtime, async (c) => {
          await insertProof(c, f, await recordStep(c, f.accountId), { targetId: authorizationId });
          await c.query("SAVEPOINT revogacao");
          expect((await revoke(c, authorizationId, f.accountId))!.revocation_proof_id).not.toBeNull();
          await c.query("ROLLBACK TO SAVEPOINT revogacao");
        });
        expectRefused(result, "23514", ORPHAN);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
      });

      it("A9. prova de outro alvo, ou revogação em nome de outro autor → recusada", async () => {
        const f = await loginFixture(h);
        const other = await loginFixture(h);
        const a = await openAuthorization(h.owner);
        const b = await openAuthorization(h.owner);
        for (const [target, author] of [
          [b.authorizationId, f.accountId],
          [a.authorizationId, other.accountId],
        ] as const) {
          const result = await inTx(h.runtime, async (c) => {
            await insertProof(c, f, await recordStep(c, f.accountId), { targetId: a.authorizationId });
            await revoke(c, target, author);
          });
          expectRefused(result, "23514", NO_PROOF);
        }
      });
    });

    // -------------------------------------------------------------------------------------------------------
    // B. Consumo do TOTP na mesma transação (unicidade entre login, elevação e N5: casos X da prova N5)
    // -------------------------------------------------------------------------------------------------------

    describe("B. consumo do TOTP", () => {
      it("B1. o carimbo acompanha last_used_step: gravado pela transação que avança o passo", async () => {
        const f = await loginFixture(h);
        let xid = "";
        let step = "";
        expect(
          await inTx(h.runtime, async (c) => {
            step = await recordStep(c, f.accountId);
            xid = await xidOf(c);
          }),
        ).toEqual(OK);
        expect(await stampOf(h, f.accountId)).toEqual({ step, stamp: xid });
      });

      it("B2. ativação do fator: sem carimbo; o passo dela não autoriza N5 nem na própria transação, e o seguinte autoriza", async () => {
        expect((await stampOf(h, await newAdmin(h.owner, "active"))).stamp).toBeNull();

        const accountId = await newAdmin(h.owner, "pending");
        const factorId = (await h.owner.query<{ id: string }>("SELECT id FROM iam.mfa_totp_factors WHERE account_id = $1", [accountId])).rows[0]!.id;
        const { authorizationId } = await openAuthorization(h.owner);
        /** Ativa o fator e cria a sessão pelo login com código de recuperação: o único TOTP gravado é o da ativação. */
        const activateAndLogin = async (c: Client) => {
          await c.query("UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 1 WHERE id = $1", [factorId]);
          const challengeId = await newChallenge(c, accountId);
          const codeId = await consumedRecoveryCode(c, accountId, factorId);
          const session = await c.query<{ id: string }>(INSERT_LOGIN_SESSION, [accountId, randomBytes(32), challengeId, factorId, null, codeId]);
          return { accountId, factorId, sessionId: session.rows[0]!.id };
        };
        const withActivationStep = await inTx(h.runtime, async (c) => insertProof(c, await activateAndLogin(c), "1", { targetId: authorizationId }));
        expectRefused(withActivationStep, "23514", OTHER_TRANSACTION);
        expect(await inTx(h.runtime, async (c) => operate(c, await activateAndLogin(c), authorizationId))).toEqual(OK);
      });

      it("B3. fator com carimbo NULL (anterior à migration) → recusado, mesmo com passo recente; o próximo consumo o habilita", async () => {
        const f = await loginFixture(h);
        let step = "";
        await h.runtime.query("BEGIN"); // anterior ao consumo: as regras de horário passam
        await withTriggerDisabled(h.owner, "iam.mfa_totp_factors", "mfa_totp_factors_step_transaction", async () => {
          step = (
            await h.owner.query<{ step: string }>(
              "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1, last_used_transaction_id = NULL WHERE id = $1 RETURNING last_used_step::text AS step",
              [f.factorId],
            )
          ).rows[0]!.step;
        });
        expect(await stampOf(h, f.accountId)).toEqual({ step, stamp: null });
        expectRefused(await attempt(insertProof(h.runtime, f, step)), "23514", OTHER_TRANSACTION);
        await h.runtime.query("ROLLBACK");
        await prove(h, f);
      });

      it("B4. passo consumido por OUTRA transação depois do nosso início, há menos de 30 s → recusado", async () => {
        const f = await loginFixture(h);
        await h.runtime.query("BEGIN");
        const step = await recordStep(h.runtime2, f.accountId);
        expectRefused(await attempt(insertProof(h.runtime, f, step)), "23514", OTHER_TRANSACTION);
        await h.runtime.query("ROLLBACK");
        expect(await proofsOf(h, f.accountId)).toEqual([]);
      });

      it("B5. rollback devolve passo e carimbo, e o mesmo passo serve de novo", async () => {
        const f = await loginFixture(h);
        const before = await stampOf(h, f.accountId);
        await h.runtime.query("BEGIN");
        const step = await recordStep(h.runtime, f.accountId);
        await h.runtime.query("ROLLBACK");
        expect(await stampOf(h, f.accountId)).toEqual(before);
        expect((await prove(h, f)).step).toBe(step);
      });

      it("B6. sem mudar last_used_step, o carimbo não muda: recifragem, desativação e valor informado pelo dono; a API nem tem o privilégio", async () => {
        const f = await loginFixture(h);
        const before = await stampOf(h, f.accountId);
        expect(before.stamp).not.toBeNull();
        expect((await h.owner.query("UPDATE iam.mfa_totp_factors SET last_used_transaction_id = pg_current_xact_id() WHERE id = $1", [f.factorId])).rowCount).toBe(1);
        expect(await stampOf(h, f.accountId)).toEqual(before);
        await h.owner.query("UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2, secret_nonce = $3, key_version = 2 WHERE id = $1", [f.factorId, randomBytes(48), randomBytes(12)]);
        expect(await stampOf(h, f.accountId)).toEqual(before);
        for (const value of ["pg_current_xact_id()", "NULL"]) {
          expect((await attempt(h.runtime.query(`UPDATE iam.mfa_totp_factors SET last_used_transaction_id = ${value} WHERE id = $1`, [f.factorId]))).code).toBe("42501");
        }
        const disable = "UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1";
        expect((await attempt(h.runtime.query(disable, [f.factorId]))).code).toBe("42501"); // só o dono desativa fator ativo
        await h.owner.query(disable, [f.factorId]);
        expect(await stampOf(h, f.accountId)).toEqual(before);
      });

      it("B7. carimbo informado junto com o avanço do passo, pelo dono → vale o do banco", async () => {
        const f = await loginFixture(h);
        let xid = "";
        expect(
          await inTx(h.owner, async (c) => {
            xid = await xidOf(c);
            await c.query("UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1, last_used_transaction_id = '1'::xid8 WHERE id = $1", [f.factorId]);
          }),
        ).toEqual(OK);
        expect((await stampOf(h, f.accountId)).stamp).toBe(xid);
      });
    });

    // -------------------------------------------------------------------------------------------------------
    // C. Prova órfã e COMMIT adiado
    // -------------------------------------------------------------------------------------------------------

    describe("C. nenhuma prova órfã", () => {
      it("C1. prova sem revogação: o INSERT passa e o COMMIT recusa, para a API e para o dono; nada fica", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        for (const client of [h.runtime, h.owner]) {
          await client.query("BEGIN");
          const step = await recordStep(client, f.accountId);
          expect(await attempt(insertProof(client, f, step, { targetId: authorizationId }))).toEqual(OK);
          expectRefused(await attempt(client.query("COMMIT")), "23514", ORPHAN);
          expect(await stateOf(h, f, authorizationId)).toEqual(before);
        }
      });

      it("C2. SET CONSTRAINTS não contorna: IMMEDIATE só antecipa a recusa; DEFERRED não a retira", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        const proof = async (c: Client) => insertProof(c, f, await recordStep(c, f.accountId), { targetId: authorizationId });
        const variants: Array<(c: Client) => Promise<unknown>> = [
          async (c) => {
            await c.query("SET CONSTRAINTS ALL IMMEDIATE");
            await proof(c); // recusada já na instrução
          },
          async (c) => {
            await proof(c);
            await c.query("SET CONSTRAINTS ALL IMMEDIATE");
          },
          async (c) => {
            await proof(c);
            await c.query("SET CONSTRAINTS iam.mfa_operation_proofs_completed DEFERRED");
          },
        ];
        for (const variant of variants) {
          expectRefused(await inTx(h.runtime, variant), "23514", ORPHAN);
          expect(await stateOf(h, f, authorizationId)).toEqual(before);
        }
      });

      it("C3. conferência antecipada com a revogação feita, e a revogação desfeita DEPOIS (savepoint) → o COMMIT confere de novo e recusa", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        const result = await inTx(h.runtime, async (c) => {
          await insertProof(c, f, await recordStep(c, f.accountId), { targetId: authorizationId });
          await c.query("SAVEPOINT revogacao");
          await revoke(c, authorizationId, f.accountId);
          await c.query("SET CONSTRAINTS ALL IMMEDIATE"); // passa: a prova está vinculada
          await c.query("ROLLBACK TO SAVEPOINT revogacao");
        });
        expectRefused(result, "23514", ORPHAN);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
      });

      it("C4. operação completa conferida antes do COMMIT (IMMEDIATE) → aceita", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        expect(
          await inTx(h.runtime, async (c) => {
            await operate(c, f, authorizationId);
            await c.query("SET CONSTRAINTS ALL IMMEDIATE");
          }),
        ).toEqual(OK);
        expect((await authorizationOf(h, authorizationId))!.revoked).toBe(true);
      });

      it("C5. excluir a conta ALVO em outra transação: possível; a autorização sai, a prova e o evento ficam", async () => {
        const f = await loginFixture(h);
        const { authorizationId, targetId, proofId } = await prove(h, f);
        expect(await inTx(h.owner, (c) => deleteAccount(c, targetId))).toEqual(OK);
        expect(await authorizationOf(h, authorizationId)).toBeUndefined();
        expect((await proofsOf(h, f.accountId)).map((row) => row.id)).toEqual([proofId]);
        expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([
          { account_id: null, session_id: f.sessionId, operation_proof_id: proofId, event: "mfa_bootstrap_revoked" },
        ]);
      });

      it("C6. excluir a conta ALVO na MESMA transação da operação (dono) → o COMMIT recusa e tudo volta, inclusive a conta", async () => {
        const f = await loginFixture(h);
        const { authorizationId, targetId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        const result = await inTx(h.owner, async (c) => {
          await operate(c, f, authorizationId);
          await deleteAccount(c, targetId);
        });
        expectRefused(result, "23514", ORPHAN);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
        expect((await h.owner.query("SELECT 1 FROM iam.accounts WHERE id = $1", [targetId])).rowCount).toBe(1);
      });

      it("C7. excluir a conta do AUTOR na mesma transação (dono): a prova sai em cascata, e a revogação e o evento ficam", async () => {
        const f = await loginFixture(h);
        const { authorizationId, targetId } = await openAuthorization(h.owner);
        let proofId = "";
        const result = await inTx(h.owner, async (c) => {
          ({ proofId } = await operate(c, f, authorizationId));
          await deleteAccount(c, f.accountId);
        });
        expect(result).toEqual(OK);
        expect(await proofsOf(h, f.accountId)).toEqual([]);
        expect(await authorizationOf(h, authorizationId)).toEqual({ revoked: true, author: null, proof: proofId });
        expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([
          { account_id: targetId, session_id: f.sessionId, operation_proof_id: proofId, event: "mfa_bootstrap_revoked" },
        ]);
      });
    });

    // -------------------------------------------------------------------------------------------------------
    // D. Evento de auditoria
    // -------------------------------------------------------------------------------------------------------

    describe("D. evento automático e único", () => {
      /** Todos os eventos de revogação do alvo, com ou sem identificação: nenhum pode sobrar. */
      const totalEventsOf = async (targetId: string) =>
        (await h.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.auth_events WHERE account_id = $1 AND event = 'mfa_bootstrap_revoked'", [targetId])).rows[0]!.n;

      it("D1. revogação pela API, nas duas origens → um evento com alvo, sessão do autor, autorização e prova", async () => {
        const f = await loginFixture(h);
        for (const issuerId of [null, f.accountId]) {
          const { authorizationId, targetId } = await openAuthorization(h.owner, issuerId);
          let proofId = "";
          expect(await inTx(h.runtime, async (c) => void ({ proofId } = await operate(c, f, authorizationId)))).toEqual(OK);
          expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([
            { account_id: targetId, session_id: f.sessionId, operation_proof_id: proofId, event: "mfa_bootstrap_revoked" },
          ]);
          expect(await totalEventsOf(targetId)).toBe(1);
        }
      });

      it("D2. revogação administrativa (dono, SQL de produção): um evento sem prova nem sessão; a autoria fica na autorização", async () => {
        const admin = await newAdmin(h.owner, "active");
        for (const [issuerId, authorId] of [
          [null, null], // emergencial, sem autor
          [null, admin],
          [admin, admin],
        ]) {
          const { authorizationId, targetId } = await openAuthorization(h.owner, issuerId);
          expect((await h.owner.query(REVOKE_BOOTSTRAP_SQL, [targetId, authorId])).rows).toEqual([{ revoked: 1 }]);
          expect(await authorizationOf(h, authorizationId)).toEqual({ revoked: true, author: authorId, proof: null });
          expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([
            { account_id: targetId, session_id: null, operation_proof_id: null, event: "mfa_bootstrap_revoked" },
          ]);
          // Repetir não revoga nem audita.
          expect((await h.owner.query(REVOKE_BOOTSTRAP_SQL, [targetId, authorId])).rows).toEqual([{ revoked: 0 }]);
          expect(await totalEventsOf(targetId)).toBe(1);
        }
      });

      it("D3. já revogada: nova operação com prova válida é recusada, sem segundo evento e sem gastar o passo", async () => {
        const f = await loginFixture(h);
        const { authorizationId } = await prove(h, f);
        const before = await stateOf(h, f, authorizationId);
        // Sem o filtro de aberta, é a guarda da autorização que recusa.
        const direct = await inTx(h.runtime, async (c) => {
          await insertProof(c, f, await recordStep(c, f.accountId), { targetId: authorizationId });
          await c.query("UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now(), revoked_by_account_id = $2 WHERE id = $1", [authorizationId, f.accountId]);
        });
        expectRefused(direct, "23514", /consumida ou revogada não muda mais/);
        // Com o filtro, nenhuma linha muda, e a prova sem operação não passa do COMMIT.
        expectRefused(await inTx(h.runtime, (c) => operate(c, f, authorizationId)), "23514", ORPHAN);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
      });

      it("D4. gravação direta recusada para a API e para o dono: sem revogação, sem identificação e até com os dados de uma revogação real", async () => {
        const f = await loginFixture(h);
        const open = await openAuthorization(h.owner);
        const done = await prove(h, f);
        for (const client of [h.runtime, h.owner]) {
          for (const values of [
            [open.targetId, null, open.authorizationId, null],
            [open.targetId, null, null, null],
            [done.targetId, f.sessionId, done.authorizationId, done.proofId],
          ]) {
            const [accountId, ...ids] = values;
            expectRefused(await attempt(client.query(INSERT_EVENT, [accountId, "mfa_bootstrap_revoked", ...ids])), "23514", EVENT_IS_DATABASE_ONLY);
          }
        }
        expect([await totalEventsOf(open.targetId), await totalEventsOf(done.targetId)]).toEqual([0, 1]);
      });

      it("D5. evento avulso dentro da própria transação da revogação, depois dela → recusado, e a operação inteira é desfeita", async () => {
        const f = await loginFixture(h);
        const { authorizationId, targetId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        const result = await inTx(h.runtime, async (c) => {
          const { proofId } = await operate(c, f, authorizationId);
          await c.query(INSERT_EVENT, [targetId, "mfa_bootstrap_revoked", f.sessionId, authorizationId, proofId]);
        });
        expectRefused(result, "23514", EVENT_IS_DATABASE_ONLY);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
      });

      it("D6. CTE que revoga e grava o evento na mesma instrução → recusada para a API (com prova) e para o dono; nada é revogado", async () => {
        const CTE = `WITH r AS (
            UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now(), revoked_by_account_id = $2 WHERE id = $1 RETURNING id, account_id, revocation_proof_id
          )
          INSERT INTO iam.auth_events (account_id, event, session_id, bootstrap_authorization_id, operation_proof_id)
          SELECT r.account_id, 'mfa_bootstrap_revoked', $3::uuid, r.id, r.revocation_proof_id FROM r`;
        const f = await loginFixture(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const before = await stateOf(h, f, authorizationId);
        const asApi = await inTx(h.runtime, async (c) => {
          await insertProof(c, f, await recordStep(c, f.accountId), { targetId: authorizationId });
          await c.query(CTE, [authorizationId, f.accountId, f.sessionId]);
        });
        const asOwner = await inTx(h.owner, (c) => c.query(CTE, [authorizationId, f.accountId, null]));
        for (const result of [asApi, asOwner]) expectRefused(result, "23514", EVENT_IS_DATABASE_ONLY);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
      });

      it("D7. evento de outro tipo não usa os identificadores (CHECK), nem pela API nem pelo dono", async () => {
        const f = await loginFixture(h);
        const { authorizationId, proofId, targetId } = await prove(h, f);
        for (const client of [h.runtime, h.owner]) {
          for (const ids of [
            [authorizationId, null],
            [null, proofId],
            [authorizationId, proofId],
          ]) {
            const result = await attempt(client.query(INSERT_EVENT, [targetId, "logout", null, ...ids]));
            expect([result.code, result.constraint]).toEqual(["23514", "auth_events_bootstrap_revocation_check"]);
          }
        }
      });

      it("D8. camadas independentes, com o gatilho do evento desligado (dono, desfeito): o índice recusa o segundo (23505) e a política recusa a API (42501)", async () => {
        const f = await loginFixture(h);
        const { authorizationId, proofId, targetId } = await prove(h, f);
        const duplicate = [targetId, "mfa_bootstrap_revoked", f.sessionId, authorizationId, proofId];
        const disable = "ALTER TABLE iam.auth_events DISABLE TRIGGER auth_events_bootstrap_revoked_guard";
        const byOwner = await inTx(h.owner, async (c) => {
          await c.query(disable);
          await c.query(INSERT_EVENT, duplicate);
        });
        expect([byOwner.code, byOwner.constraint]).toEqual(["23505", "auth_events_bootstrap_authorization_key"]);
        const byApi = await inTx(h.owner, async (c) => {
          await c.query(disable);
          await c.query(`SET LOCAL ROLE ${RUNTIME_GROUP}`);
          await c.query(INSERT_EVENT, duplicate); // a revogação é real, mas de outra transação
        });
        expectRefused(byApi, "42501", /auth_events/);
        const enabled = await h.owner.query("SELECT tgenabled::text AS v FROM pg_trigger WHERE tgname = 'auth_events_bootstrap_revoked_guard'");
        expect(enabled.rows).toEqual([{ v: "O" }]);
        expect(await totalEventsOf(targetId)).toBe(1);
      });
    });

    // -------------------------------------------------------------------------------------------------------
    // E. Privilégios e papéis
    // -------------------------------------------------------------------------------------------------------

    describe("E. privilégios e papéis", () => {
      it("E1. concessões EXATAS de torres_runtime na autorização e no carimbo do fator; torres_app só herda", async () => {
        const grants = await h.owner.query<{ v: string }>(
          `SELECT coalesce(r.rolname::text, 'PUBLIC') || ':' || x.scope || ':' || x.privilege_type AS v
             FROM (
               SELECT '*'::text AS scope, (aclexplode(c.relacl)).* FROM pg_class c WHERE c.oid = 'iam.mfa_bootstrap_authorizations'::regclass
               UNION ALL
               SELECT a.attname::text, (aclexplode(a.attacl)).* FROM pg_attribute a WHERE a.attrelid = 'iam.mfa_bootstrap_authorizations'::regclass
             ) x
             LEFT JOIN pg_roles r ON r.oid = x.grantee
            WHERE x.grantee <> (SELECT relowner FROM pg_class WHERE oid = 'iam.mfa_bootstrap_authorizations'::regclass)`,
        );
        expect(grants.rows.map((row) => row.v).sort()).toEqual(
          [
            ...["id", "account_id", "token_hash", "created_at", "expires_at", "consumed_at", "revoked_at", "revocation_proof_id"].map((column) => `${RUNTIME_GROUP}:${column}:SELECT`),
            ...["consumed_at", "revoked_at", "revoked_by_account_id"].map((column) => `${RUNTIME_GROUP}:${column}:UPDATE`),
          ].sort(),
        );
        for (const role of [RUNTIME_GROUP, "torres_app"]) {
          for (const [privilege, expected] of [
            ["SELECT", true],
            ["INSERT", false],
            ["UPDATE", false],
          ] as const) {
            const can = await h.owner.query<{ v: boolean }>("SELECT has_column_privilege($1, 'iam.mfa_totp_factors', 'last_used_transaction_id', $2) AS v", [role, privilege]);
            expect(can.rows[0]!.v, `${role} ${privilege}`).toBe(expected);
          }
        }
      });

      it("E2. API recusada por PRIVILÉGIO (42501): vínculo, emissor, origem, prazo, token e alvo da autorização; alterar ou apagar prova e evento", async () => {
        const f = await loginFixture(h);
        const { authorizationId, proofId } = await prove(h, f);
        const open = await openAuthorization(h.owner);
        for (const assignment of [
          "revocation_proof_id = $2",
          "revoked_at = now(), revocation_proof_id = $2",
          "issued_by_account_id = $2",
          "account_id = $2",
          "origin = 'administrator'",
          "expires_at = now()",
          "token_hash = ''::bytea",
        ]) {
          const values = assignment.includes("$2") ? [open.authorizationId, proofId] : [open.authorizationId];
          expect((await attempt(h.runtime.query(`UPDATE iam.mfa_bootstrap_authorizations SET ${assignment} WHERE id = $1`, values))).code, assignment).toBe("42501");
        }
        for (const [text, id] of [
          ["SELECT revoked_by_account_id FROM iam.mfa_bootstrap_authorizations WHERE id = $1", authorizationId],
          ["DELETE FROM iam.mfa_bootstrap_authorizations WHERE id = $1", authorizationId],
          ["UPDATE iam.mfa_operation_proofs SET transaction_id = pg_current_xact_id() WHERE id = $1", proofId],
          ["DELETE FROM iam.mfa_operation_proofs WHERE id = $1", proofId],
          ["UPDATE iam.auth_events SET operation_proof_id = NULL WHERE id = $1", proofId],
          ["DELETE FROM iam.auth_events WHERE id = $1", proofId],
        ] as const) {
          expect((await attempt(h.runtime.query(text, [id]))).code, text).toBe("42501");
        }
      });

      it("E3. API sem prova → recusada nas duas origens, com ou sem autor; com prova de quem não administra a plataforma → recusada pela regra do autor", async () => {
        const f = await loginFixture(h);
        for (const issuerId of [null, f.accountId]) {
          const { authorizationId, targetId } = await openAuthorization(h.owner, issuerId);
          for (const authorId of [null, f.accountId]) expectRefused(await inTx(h.runtime, (c) => revoke(c, authorizationId, authorId)), "23514", NO_PROOF);
          expectRefused(await attempt(h.runtime.query(REVOKE_BOOTSTRAP_SQL, [targetId, f.accountId])), "23514", NO_PROOF);
          expect((await authorizationOf(h, authorizationId))!.revoked).toBe(false);
          expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([]);
        }
        const { authorizationId } = await openAuthorization(h.owner);
        await h.owner.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [f.accountId]);
        const before = await stateOf(h, f, authorizationId);
        expectRefused(await inTx(h.runtime, (c) => operate(c, f, authorizationId)), "23514", /Só administrador ativo da plataforma, com MFA ativo, revoga/);
        expect(await stateOf(h, f, authorizationId)).toEqual(before);
      });

      it("E4. o dono não forja o vínculo: na emissão, na revogação, depois dela ou apagando-o", async () => {
        const f = await loginFixture(h);
        const done = await prove(h, f);
        const open = await openAuthorization(h.owner);
        const update = (assignment: string, values: unknown[]) =>
          inTx(h.owner, (c) => c.query(`UPDATE iam.mfa_bootstrap_authorizations SET ${assignment} WHERE id = $1`, values));
        expectRefused(await update("revocation_proof_id = $2", [open.authorizationId, done.proofId]), "23514", LINK_IS_DATABASE_ONLY);
        expectRefused(await update("revoked_at = now(), revocation_proof_id = $2", [open.authorizationId, done.proofId]), "23514", LINK_IS_DATABASE_ONLY);
        expectRefused(await update("revocation_proof_id = $2", [done.authorizationId, randomUUID()]), "23514", LINK_IS_DATABASE_ONLY);
        expectRefused(await update("revocation_proof_id = NULL", [done.authorizationId]), "23514", LINK_IS_DATABASE_ONLY);
        const target = await newAdmin(h.owner, "none");
        const born = await inTx(h.owner, (c) =>
          c.query("INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at, revocation_proof_id) VALUES ($1, $2, now() + interval '1 hour', $3)", [
            target,
            randomBytes(32),
            done.proofId,
          ]),
        );
        expectRefused(born, "23514", /nasce sem prova de revogação/);
        expect((await authorizationOf(h, done.authorizationId))!.proof).toBe(done.proofId);
        expect((await authorizationOf(h, open.authorizationId))!.revoked).toBe(false);
      });

      it("E5. dono sem superusuário e API sem posse; funções SECURITY INVOKER com search_path fixo; gatilhos ligados", async () => {
        const roles = await h.owner.query(
          `SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super,
                  pg_has_role(current_user, c.relowner, 'USAGE') AS owner,
                  pg_has_role('${RUNTIME_GROUP}', c.relowner, 'USAGE') AS runtime_owner,
                  pg_has_role('torres_app', c.relowner, 'USAGE') AS app_owner
             FROM pg_class c WHERE c.oid = 'iam.mfa_bootstrap_authorizations'::regclass`,
        );
        expect(roles.rows).toEqual([{ super: false, owner: true, runtime_owner: false, app_owner: false }]);
        // As duas únicas exceções: funções de gatilho da eliminação automática (enforce-mfa-reset-retention).
        const definer = await h.owner.query<{ v: string }>(
          `SELECT concat_ws(' ', p.proname, p.prorettype::regtype, p.pronargs, array_to_string(p.proconfig, ','), has_function_privilege('${RUNTIME_GROUP}', p.oid, 'EXECUTE')) AS v
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('iam', 'tenancy') AND p.prosecdef ORDER BY 1`,
        );
        expect(definer.rows.map((row) => row.v)).toEqual([
          "auth_attempts_expired_purge trigger 0 search_path=pg_catalog, pg_temp f",
          "mfa_challenges_expired_purge trigger 0 search_path=pg_catalog, pg_temp f",
        ]);
        const triggers = await h.owner.query<{ v: string }>(
          `SELECT concat_ws(' ', t.tgname, t.tgrelid::regclass, t.tgenabled, t.tgdeferrable, t.tginitdeferred, array_to_string(p.proconfig, ',')) AS v
             FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE t.tgname = ANY ($1) ORDER BY t.tgname`,
          [
            [
              "auth_events_bootstrap_revoked_guard",
              "mfa_bootstrap_authorizations_revocation_event",
              "mfa_bootstrap_authorizations_revocation_proof",
              "mfa_operation_proofs_completed",
              "mfa_operation_proofs_transaction",
              "mfa_totp_factors_step_transaction",
            ],
          ],
        );
        const path = "search_path=pg_catalog, pg_temp";
        expect(triggers.rows.map((row) => row.v)).toEqual([
          `auth_events_bootstrap_revoked_guard iam.auth_events O f f ${path}`,
          `mfa_bootstrap_authorizations_revocation_event iam.mfa_bootstrap_authorizations O f f ${path}`,
          `mfa_bootstrap_authorizations_revocation_proof iam.mfa_bootstrap_authorizations O f f ${path}`,
          `mfa_operation_proofs_completed iam.mfa_operation_proofs O t t ${path}`,
          `mfa_operation_proofs_transaction iam.mfa_operation_proofs O f f ${path}`,
          `mfa_totp_factors_step_transaction iam.mfa_totp_factors O f f ${path}`,
        ]);
      });
    });

    // -------------------------------------------------------------------------------------------------------
    // K. Concorrência (N5 × login e N5 × elevação com o mesmo código: casos X da prova N5)
    // -------------------------------------------------------------------------------------------------------

    describe("K. concorrência", () => {
      /** `first` opera e segura as travas; `second` espera comprovadamente em `table`; a primeira termina com `end`. */
      async function race(input: { first: (c: Client) => Promise<unknown>; second: (c: Client) => Promise<unknown>; table: string; end: "COMMIT" | "ROLLBACK" }): Promise<Outcome> {
        const holder = await pidOf(h.runtime);
        const waiter = await pidOf(h.runtime2);
        let pending: Promise<Outcome> | undefined;
        try {
          await h.runtime.query("BEGIN");
          await input.first(h.runtime);
          pending = inTx(h.runtime2, input.second);
          await waitUntilBlocked(h.owner, { waiter, holder, table: input.table });
          await h.runtime.query(input.end);
          return await pending;
        } finally {
          await rollback(h.runtime);
          await pending;
        }
      }

      for (const end of ["COMMIT", "ROLLBACK"] as const) {
        it(
          `K1. dois administradores revogam a MESMA autorização; a primeira termina em ${end} → uma revogação, uma prova, um evento`,
          async () => {
            const a = await loginFixture(h);
            const b = await loginFixture(h);
            const { authorizationId, targetId } = await openAuthorization(h.owner);
            const beforeB = await stampOf(h, b.accountId);
            const result = await race({
              first: (c) => operate(c, a, authorizationId),
              second: (c) => operate(c, b, authorizationId),
              table: "iam.mfa_bootstrap_authorizations",
              end,
            });
            const winner = end === "COMMIT" ? a : b;
            if (end === "COMMIT") {
              // A segunda não encontra a autorização aberta: a prova dela não passa do COMMIT, e o código é devolvido.
              expectRefused(result, "23514", ORPHAN);
              expect(await stampOf(h, b.accountId)).toEqual(beforeB);
            } else {
              expect(result).toEqual(OK);
            }
            const proofs = [...(await proofsOf(h, a.accountId)), ...(await proofsOf(h, b.accountId))];
            expect(proofs).toHaveLength(1);
            expect(await authorizationOf(h, authorizationId)).toEqual({ revoked: true, author: winner.accountId, proof: proofs[0]!.id });
            expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([
              { account_id: targetId, session_id: winner.sessionId, operation_proof_id: proofs[0]!.id, event: "mfa_bootstrap_revoked" },
            ]);
          },
          TIMEOUT_MS,
        );

        it(
          `K2. duas operações do mesmo autor com o MESMO código, em autorizações diferentes; a primeira termina em ${end} → só uma conclui`,
          async () => {
            const f = await loginFixture(h);
            const a = await openAuthorization(h.owner);
            const b = await openAuthorization(h.owner);
            const step = String(BigInt(f.loginStep) + 1n);
            const result = await race({
              first: (c) => operate(c, f, a.authorizationId, step),
              second: (c) => operate(c, f, b.authorizationId, step),
              table: "iam.mfa_totp_factors",
              end,
            });
            if (end === "COMMIT") expectRefused(result, "23514", STEP_REUSED);
            else expect(result).toEqual(OK);
            const [done, untouched] = end === "COMMIT" ? [a, b] : [b, a];
            const proofs = await proofsOf(h, f.accountId);
            expect(proofs.map((row) => row.totp_step)).toEqual([step]);
            expect(await authorizationOf(h, done.authorizationId)).toEqual({ revoked: true, author: f.accountId, proof: proofs[0]!.id });
            expect(await revocationEventsOf(h.owner, done.authorizationId)).toHaveLength(1);
            expect(await authorizationOf(h, untouched.authorizationId)).toEqual({ revoked: false, author: null, proof: null });
            expect(await revocationEventsOf(h.owner, untouched.authorizationId)).toEqual([]);
          },
          TIMEOUT_MS,
        );
      }

      it(
        "K3. API primeiro, dono depois, na mesma autorização: o dono espera e não revoga nada; fica o evento com prova",
        async () => {
          const f = await loginFixture(h);
          const { authorizationId, targetId } = await openAuthorization(h.owner);
          const holder = await pidOf(h.runtime);
          const waiter = await pidOf(h.owner);
          let pending: Promise<unknown> | undefined;
          try {
            await h.runtime.query("BEGIN");
            const { proofId } = await operate(h.runtime, f, authorizationId);
            pending = h.owner.query(REVOKE_BOOTSTRAP_SQL, [targetId, f.accountId]).then(
              (result) => result.rows as unknown,
              (error: unknown) => error,
            );
            await waitUntilBlocked(h.runtime2, { waiter, holder, table: "iam.mfa_bootstrap_authorizations" });
            await h.runtime.query("COMMIT");
            expect(await pending).toEqual([{ revoked: 0 }]);
            expect((await revocationEventsOf(h.owner, authorizationId)).map((event) => event.operation_proof_id)).toEqual([proofId]);
          } finally {
            await rollback(h.runtime);
            await pending;
          }
        },
        TIMEOUT_MS,
      );

      it(
        "K4. dono primeiro, API depois: a API espera e é recusada no COMMIT; fica só o evento administrativo, e o código é devolvido",
        async () => {
          const f = await loginFixture(h);
          const { authorizationId, targetId } = await openAuthorization(h.owner);
          const before = await stampOf(h, f.accountId);
          const holder = await pidOf(h.owner);
          const waiter = await pidOf(h.runtime);
          let pending: Promise<Outcome> | undefined;
          try {
            await h.owner.query("BEGIN");
            expect((await h.owner.query(REVOKE_BOOTSTRAP_SQL, [targetId, f.accountId])).rows).toEqual([{ revoked: 1 }]);
            pending = inTx(h.runtime, (c) => operate(c, f, authorizationId));
            await waitUntilBlocked(h.runtime2, { waiter, holder, table: "iam.mfa_bootstrap_authorizations" });
            await h.owner.query("COMMIT");
            expectRefused(await pending, "23514", ORPHAN);
          } finally {
            await rollback(h.owner);
            await pending;
          }
          expect(await stampOf(h, f.accountId)).toEqual(before);
          expect(await proofsOf(h, f.accountId)).toEqual([]);
          expect((await revocationEventsOf(h.owner, authorizationId)).map((event) => event.operation_proof_id)).toEqual([null]);
        },
        TIMEOUT_MS,
      );
    });
  });

  // =========================================================================================================
  // F. Up e Down (banco temporário próprio). Cada caso começa e termina ANTES da migration.
  // =========================================================================================================

  describe.skipIf(resolution.status === "absent")("P1.5.2.5.5 — Up e Down de require-proof-for-bootstrap-revocation (banco temporário)", () => {
    let opening: Promise<SessionDbHarness> | undefined;
    let h: SessionDbHarness;
    let before: MigrationSubset | undefined;
    let after: MigrationSubset | undefined;

    beforeAll(async () => {
      before = await migrationsUpTo(PREVIOUS_MIGRATION);
      after = await migrationsUpTo(NEW_MIGRATION); // `down --count 1` atinge sempre esta, mesmo com migrations futuras
      opening = openSessionDbHarness(resolution, "selv", { migrationsDir: before.dir });
      h = await opening;
    }, 60_000);

    afterEach(async () => {
      for (const client of [h?.runtime, h?.runtime2, h?.owner]) await rollback(client);
    });

    afterAll(async () => {
      try {
        await (await opening?.catch(() => undefined))?.close();
      } finally {
        await before?.remove();
        await after?.remove();
      }
    }, 60_000);

    const run = (direction: "up" | "down") =>
      runMigrations({ config: h.config.database, direction, ...(direction === "down" ? { count: 1 } : {}), logger: migrationsLogger, dir: after!.dir });
    const lastApplied = async () => (await h.owner.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id DESC LIMIT 1")).rows[0]!.name;
    /** Apagar auditoria só existe aqui, para isolar cada motivo de recusa do Down num banco descartável. */
    const deleteIdentifiedEvents = () => h.owner.query("DELETE FROM iam.auth_events WHERE bootstrap_authorization_id IS NOT NULL");
    const countOf = async (from: string) => (await h.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`)).rows[0]!.n;
    /** O que o Down confere. */
    const dependents = async () => ({
      proofs: await countOf("iam.mfa_operation_proofs"),
      links: await countOf("iam.mfa_bootstrap_authorizations WHERE revocation_proof_id IS NOT NULL"),
      events: await countOf("iam.auth_events WHERE bootstrap_authorization_id IS NOT NULL"),
    });
    const expectDownRefused = async () => {
      const catalog = await iamCatalog(h.owner);
      const data = await dependents();
      await expect(run("down")).rejects.toThrow(/Rollback de require-proof-for-bootstrap-revocation interrompido/);
      expect(await iamCatalog(h.owner)).toEqual(catalog);
      expect(await dependents()).toEqual(data);
      expect(await lastApplied()).toMatch(new RegExp(`_${NEW_MIGRATION}$`));
    };

    it(
      "F1. Up/Down/Up sem dados dependentes: o Down volta EXATAMENTE ao catálogo e aos privilégios anteriores, e o segundo Up repete o primeiro",
      async () => {
        const original = await iamCatalog(h.owner);
        for (const part of Object.values(original)) expect(part.length).toBeGreaterThan(0); // retrato não vazio
        expect(JSON.stringify(original)).not.toMatch(/transaction_id|revocation_proof|operation_proof_id/);
        const { authorizationId } = await openAuthorization(h.owner);
        const admin = await newAdmin(h.owner, "active");
        const revokeAsApi = async () => (await attempt(h.runtime.query("UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now(), revoked_by_account_id = $2 WHERE id = $1", [authorizationId, admin]))).code;
        expect(await revokeAsApi()).toBe("42501"); // antes: sem privilégio

        await run("up");
        expect(await lastApplied()).toMatch(new RegExp(`_${NEW_MIGRATION}$`));
        const applied = await iamCatalog(h.owner);
        expect(applied).not.toEqual(original);
        expect(await revokeAsApi()).toBe("23514"); // depois: com privilégio, sem prova

        await run("down");
        expect(await lastApplied()).toMatch(new RegExp(`_${PREVIOUS_MIGRATION}$`));
        expect(await iamCatalog(h.owner)).toEqual(original);
        expect(await revokeAsApi()).toBe("42501");

        await run("up");
        expect(await iamCatalog(h.owner)).toEqual(applied);
        await run("down");
        expect(await iamCatalog(h.owner)).toEqual(original);
      },
      60_000,
    );

    it(
      "F2. Up recusado se já existe prova: catálogo, histórico e a própria prova ficam intactos",
      async () => {
        const original = await iamCatalog(h.owner);
        const f = await loginFixture(h);
        const proofId = await proveWithoutRevocation(h, f);
        await expect(run("up")).rejects.toThrow(/já existem provas de operação/);
        expect(await iamCatalog(h.owner)).toEqual(original);
        expect(await lastApplied()).toMatch(new RegExp(`_${PREVIOUS_MIGRATION}$`));
        expect((await proofsOf(h, f.accountId)).map((row) => row.id)).toEqual([proofId]);
        await deleteAccount(h.owner, f.accountId);
        await run("up"); // sem a prova, aplica
        await run("down");
      },
      60_000,
    );

    it(
      "F3. dados anteriores: fator usado, revogação e evento antigos passam pelo Up sem preenchimento retroativo, não impedem o Down e não são alterados",
      async () => {
        const f = await loginFixture(h);
        const { authorizationId, targetId } = await openAuthorization(h.owner);
        await h.owner.query("UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now() WHERE id = $1", [authorizationId]);
        const eventId = (await h.owner.query<{ id: string }>("INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'mfa_bootstrap_revoked') RETURNING id", [targetId])).rows[0]!.id;
        const legacyEvent = async (columns: string) => (await h.owner.query(`SELECT ${columns} FROM iam.auth_events WHERE id = $1`, [eventId])).rows;

        await run("up");
        expect(await dependents()).toEqual({ proofs: 0, links: 0, events: 0 });
        expect(await stampOf(h, f.accountId)).toEqual({ step: f.loginStep, stamp: null });
        expect(await authorizationOf(h, authorizationId)).toEqual({ revoked: true, author: null, proof: null });
        expect(await legacyEvent("account_id, bootstrap_authorization_id, operation_proof_id")).toEqual([
          { account_id: targetId, bootstrap_authorization_id: null, operation_proof_id: null },
        ]);

        // O fator anterior à migration serve depois do próximo consumo; a limpeza devolve o estado sem dependentes.
        const done = await prove(h, f);
        await deleteAccount(h.owner, done.targetId);
        await deleteAccount(h.owner, f.accountId);
        await deleteIdentifiedEvents();
        // Excluir a conta de um evento antigo (SET NULL) continua possível com o CHECK novo.
        expect(await inTx(h.owner, (c) => deleteAccount(c, targetId))).toEqual(OK);

        await run("down");
        expect(await legacyEvent("account_id, event")).toEqual([{ account_id: null, event: "mfa_bootstrap_revoked" }]);
      },
      60_000,
    );

    it(
      "F4. Down recusado por cada motivo isolado — só prova, só vínculo, só evento (inclusive administrativo) — e executado sem eles",
      async () => {
        await run("up");

        // Operação completa: os três.
        const a = await loginFixture(h);
        const ofA = await prove(h, a);
        expect(await dependents()).toEqual({ proofs: 1, links: 1, events: 1 });
        await expectDownRefused();

        // Só a prova: o alvo foi excluído (a autorização saiu) e o evento, apagado.
        await deleteAccount(h.owner, ofA.targetId);
        await deleteIdentifiedEvents();
        expect(await dependents()).toEqual({ proofs: 1, links: 0, events: 0 });
        await expectDownRefused();
        await deleteAccount(h.owner, a.accountId);

        // Só o vínculo: o autor foi excluído (a prova saiu) e o evento, apagado.
        const b = await loginFixture(h);
        const ofB = await prove(h, b);
        await deleteAccount(h.owner, b.accountId);
        await deleteIdentifiedEvents();
        expect(await dependents()).toEqual({ proofs: 0, links: 1, events: 0 });
        await expectDownRefused();
        await deleteAccount(h.owner, ofB.targetId);

        // Só o evento: revogação administrativa, sem prova.
        const administrative = await openAuthorization(h.owner);
        expect((await h.owner.query(REVOKE_BOOTSTRAP_SQL, [administrative.targetId, null])).rows).toEqual([{ revoked: 1 }]);
        expect(await dependents()).toEqual({ proofs: 0, links: 0, events: 1 });
        await expectDownRefused();
        await deleteIdentifiedEvents();

        await run("down");
        expect(await lastApplied()).toMatch(new RegExp(`_${PREVIOUS_MIGRATION}$`));
        expect(await countOf(`iam.mfa_bootstrap_authorizations WHERE id = '${administrative.authorizationId}' AND revoked_at IS NOT NULL`)).toBe(1);
      },
      60_000,
    );

    it(
      "F5. num banco sem a migration, o SQL de produção falha (42703) em vez de revogar sem auditoria",
      async () => {
        const { authorizationId, targetId } = await openAuthorization(h.owner);
        expect((await attempt(h.owner.query(REVOKE_BOOTSTRAP_SQL, [targetId, null]))).code).toBe("42703");
        expect(await countOf(`iam.mfa_bootstrap_authorizations WHERE id = '${authorizationId}' AND revoked_at IS NULL`)).toBe(1);
      },
      TIMEOUT_MS,
    );
  });
}
