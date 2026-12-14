import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { Secret } from "../../server/src/config/secret.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import {
  MFA_ABANDONED_MIN_RETENTION_DAYS,
  MFA_ABANDONED_RETENTION_DAYS,
  purgeAbandonedEnrollments,
} from "../../server/src/modules/auth/mfa/mfa-retention.ts";
import { createMfaService } from "../../server/src/modules/auth/mfa/mfa-service.ts";
import { mfaSubjectOf, type MfaSubject } from "../../server/src/modules/auth/mfa/mfa-subject.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import type { AuthenticatedPrincipal } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createMemoryMfa, SimulatedDatabaseError, type MemoryMfa } from "./support/memory-mfa.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/**
 * P1.5.2.3 (M7) — retenção dos cadastros TOTP abandonados, sem banco real: repositório em memória com as
 * regras da migration (inclusive o gatilho de DELETE de add-mfa-factor-retention-guard) e relógio
 * controlado. No PostgreSQL real (gatilho, privilégios, SKIP LOCKED): mfa-service.integration.test.ts.
 */

const DAY_MS = 24 * 60 * 60_000;
const IP = "192.0.2.20";
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-mfa-p1523-retencao-0001")));

function subjectFor(accountId: string, sessionId: string): MfaSubject {
  const principal: AuthenticatedPrincipal = {
    type: "TENANT_MEMBER",
    accountId,
    sessionId,
    tenantId: randomUUID(),
    membershipId: randomUUID(),
    role: "INSPECTOR",
  };
  return mfaSubjectOf({ auth: { product: "vistoria", session: null, principal } } as unknown as FastifyRequest);
}

function scenario() {
  const memory = createMemoryMfa();
  const service = createMfaService({
    db: memory.db,
    repository: memory.repository,
    keys: { encryptionKeys: fakeMfaKeyRing(1, [1, 11]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 21]) },
    attemptKeys: ATTEMPT_KEYS,
    limits: { accountMax: 1_000, ipMax: 1_000, windowMs: 60_000 },
  });
  const account = () => {
    const accountId = memory.addAccount();
    return { accountId, subject: subjectFor(accountId, memory.addSession(accountId)) };
  };
  const confirm = async (subject: MfaSubject, started: { manualEntryKey: Secret<string> }) =>
    service.confirmEnrollment(subject, { ip: IP, code: totpAt(decodeBase32(started.manualEntryKey.reveal()), memory.clock.now()) });
  return { memory, service, account, confirm };
}

const statuses = (memory: MemoryMfa, accountId: string) =>
  memory.factorsOf(accountId).map((factor) => `${factor.status}${factor.confirmedAt ? "+confirmado" : ""}`);

describe("retenção dos cadastros abandonados (M7, limpeza administrativa)", () => {
  it("exclui só abandonados mais antigos que a retenção e encerra pendentes antigos; ativos, confirmados e recentes ficam", async () => {
    const { memory, service, account, confirm } = scenario();
    // Dia 0: A abandona um cadastro e ativa outro; B ativa e depois é desativado pela recuperação administrativa;
    // C deixa um pendente para sempre.
    const a = account();
    await service.startEnrollment(a.subject, { ip: IP });
    await confirm(a.subject, await service.startEnrollment(a.subject, { ip: IP }));
    const b = account();
    await confirm(b.subject, await service.startEnrollment(b.subject, { ip: IP }));
    memory.administrativeDisable(b.accountId);
    const c = account();
    await service.startEnrollment(c.subject, { ip: IP });
    // Dia 35: D abandona um cadastro e deixa outro pendente.
    memory.clock.advance(35 * DAY_MS);
    const d = account();
    await service.startEnrollment(d.subject, { ip: IP });
    await service.startEnrollment(d.subject, { ip: IP });
    const codesBefore = memory.state.codes.map((code) => ({ ...code }));
    const eventsBefore = memory.state.events.length;

    // Dia 40, retenção padrão (30 dias).
    memory.clock.advance(5 * DAY_MS);
    const report = await purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository });
    expect(report).toEqual({ retentionDays: MFA_ABANDONED_RETENTION_DAYS, retiredPending: 1, deleted: 2 });
    expect(statuses(memory, a.accountId)).toEqual(["active+confirmado"]);
    expect(statuses(memory, b.accountId)).toEqual(["disabled+confirmado"]);
    expect(statuses(memory, c.accountId)).toEqual([]);
    expect(statuses(memory, d.accountId)).toEqual(["disabled", "pending"]);
    // Códigos de recuperação e auditoria não são tocados.
    expect(memory.state.codes.map((code) => ({ ...code }))).toEqual(codesBefore);
    expect(memory.state.events).toHaveLength(eventsBefore);
    // Segunda execução: nada a fazer.
    expect(await purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository })).toMatchObject({ retiredPending: 0, deleted: 0 });
  });

  it("respeita a retenção pedida: abandonado de 20 dias fica com 30 e sai com 15", async () => {
    const { memory, service, account } = scenario();
    const a = account();
    await service.startEnrollment(a.subject, { ip: IP });
    await service.startEnrollment(a.subject, { ip: IP });
    memory.clock.advance(20 * DAY_MS);
    expect(await purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository, retentionDays: 30 })).toMatchObject({ deleted: 0 });
    // O pendente (de 20 dias) também já passou de 15: é encerrado e excluído.
    expect(await purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository, retentionDays: 15 })).toEqual({
      retentionDays: 15,
      retiredPending: 1,
      deleted: 2,
    });
    expect(memory.factorsOf(a.accountId)).toEqual([]);
  });

  it("lotes pequenos: várias transações curtas até não restar nada", async () => {
    const { memory, service, account } = scenario();
    for (let index = 0; index < 3; index++) {
      const a = account();
      await service.startEnrollment(a.subject, { ip: IP });
      await service.startEnrollment(a.subject, { ip: IP });
    }
    memory.clock.advance(31 * DAY_MS);
    const committedBefore = memory.stats.committed;
    expect(await purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository, batchSize: 1 })).toMatchObject({
      retiredPending: 3,
      deleted: 6,
    });
    expect(memory.state.factors).toHaveLength(0);
    expect(memory.stats.committed - committedBefore).toBeGreaterThanOrEqual(6);
  });

  it("falha no meio de um lote desfaz o lote inteiro (nada fica pela metade) e o erro sobe", async () => {
    const { memory, service, account } = scenario();
    const a = account();
    await service.startEnrollment(a.subject, { ip: IP });
    await service.startEnrollment(a.subject, { ip: IP });
    memory.clock.advance(31 * DAY_MS);
    memory.setHook((method) => {
      if (method === "deleteAbandonedFactors") throw new SimulatedDatabaseError("40P01");
    });
    await expect(purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository })).rejects.toBeInstanceOf(SimulatedDatabaseError);
    memory.setHook(null);
    // O pendente antigo não ficou encerrado pela metade: o lote voltou inteiro.
    expect(statuses(memory, a.accountId)).toEqual(["disabled", "pending"]);
    expect(await purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository })).toMatchObject({ retiredPending: 1, deleted: 2 });
  });

  it("retenção mínima de 7 dias e lote de 1 a 1000", async () => {
    const memory = createMemoryMfa();
    expect(MFA_ABANDONED_MIN_RETENTION_DAYS).toBe(7);
    for (const retentionDays of [0, 6, 6.5, 3651]) {
      await expect(purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository, retentionDays })).rejects.toThrow(RangeError);
    }
    for (const batchSize of [0, 1001, 2.5]) {
      await expect(purgeAbandonedEnrollments({ db: memory.db, repository: memory.repository, batchSize })).rejects.toThrow(RangeError);
    }
    expect(memory.calls).toEqual([]);
  });
});
