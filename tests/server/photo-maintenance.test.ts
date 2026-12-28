import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadPhotoMaintenanceConfig, PHOTO_MAINTENANCE_LIMITS } from "../../server/src/config/env.ts";
import { evaluateMaintenanceRole } from "../../server/src/infra/database/maintenance-role-guard.ts";
import { createSessionAdvisoryLock, type AdvisoryLockClient, type SessionAdvisoryLock } from "../../server/src/infra/database/session-advisory-lock.ts";
import { inspectStatement, inspectTransactionStatement } from "../../server/src/infra/database/sql-guard.ts";
import { photoObjectKey, PhotoStorageError } from "../../server/src/infra/storage/photo-storage.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import {
  CLAIM_PHOTO_CLEANUP_SQL,
  COUNT_PHOTO_CLEANUP_EXHAUSTED_SQL,
  isExpectedObjectKey,
  LIST_MAINTENANCE_TENANTS_SQL,
  MARK_PHOTO_CLEANUP_DONE_SQL,
  PHOTO_MAINTENANCE_CHUNK,
  PHOTO_MAINTENANCE_LEASE_SECONDS,
  PHOTO_MAINTENANCE_SQL,
  photoMaintenanceExitCode,
  RECORD_PHOTO_CLEANUP_FAILURE_SQL,
  runPhotoMaintenance,
  type PhotoMaintenanceDeps,
  type PhotoMaintenanceSettings,
} from "../../server/src/modules/vistoria/photos/photo-maintenance.ts";
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";

/**
 * P1.6.8 — manutenção do armazenamento de fotos, sem banco: configuração, verificação do papel, trava consultiva,
 * chave do objeto e o fluxo da rotina sobre um banco simulado que interpreta SÓ as consultas da manutenção (com a
 * RLS da empresa do contexto e as regras do ciclo de vida). O comportamento no PostgreSQL real é coberto por
 * photo-maintenance.integration.test.ts.
 */

// ---------------------------------------------------------------------------
// Banco simulado
// ---------------------------------------------------------------------------

interface Row {
  tenant_id: string;
  id: string;
  inspection_id: string;
  object_key: string;
  created_at: number;
  stored_at: number | null;
  deleted_at: number | null;
  deleted_by_account_id: string | null;
  purged_at: number | null;
  purge_attempts: number;
  purge_next_at: number | null;
  purge_failure: string | null;
}

const MINUTE = 60_000;
const SETTINGS: PhotoMaintenanceSettings = { batchSize: 100, maxAttempts: 3, pendingMinAgeSeconds: 3600, retryBaseSeconds: 300, retryMaxSeconds: 3600 };

function createWorld(tenantCount = 2) {
  let clock = Date.UTC(2026, 11, 23, 12);
  const tenants = Array.from({ length: tenantCount }, () => randomUUID());
  const rows: Row[] = [];
  const storage = createMemoryPhotoStorage();
  const statements: Array<{ text: string; tenant: string | null }> = [];
  let failNextQuery: string | null = null;

  const add = (tenant: string, state: "stored" | "deleted" | "pending", overrides: Partial<Row> = {}) => {
    const id = randomUUID();
    const inspection = randomUUID();
    const row: Row = {
      tenant_id: tenant,
      id,
      inspection_id: inspection,
      object_key: photoObjectKey(tenant, inspection, id),
      created_at: clock - 2 * 60 * MINUTE,
      stored_at: state === "pending" ? null : clock - 2 * 60 * MINUTE,
      deleted_at: state === "deleted" ? clock - 60 * MINUTE : null,
      deleted_by_account_id: state === "deleted" ? randomUUID() : null,
      purged_at: null,
      purge_attempts: 0,
      purge_next_at: null,
      purge_failure: null,
      ...overrides,
    };
    rows.push(row);
    return row;
  };
  /** Arquivo no armazenamento para a linha (como se o envio tivesse chegado ao R2). */
  const putObject = (row: Row) => storage.objects.set(row.object_key, { body: Buffer.from("foto"), contentType: "image/webp" });

  const cleanup = (row: Row) => row.purged_at === null && (row.stored_at === null || row.deleted_at !== null);

  const db = {
    async query(text: string) {
      statements.push({ text, tenant: null });
      expect(inspectStatement(text, "pool")).toBeNull();
      if (text !== LIST_MAINTENANCE_TENANTS_SQL) throw new Error(`consulta não prevista no pool: ${text}`);
      return { rows: [...tenants].sort().map((id) => ({ id })), rowCount: tenants.length };
    },
    async transaction<T>(work: (tx: { query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> }) => Promise<T>): Promise<T> {
      let context: string | null = null;
      return work({
        async query(text: string, values: unknown[] = []) {
          expect(inspectTransactionStatement(text)).toBeNull();
          if (text === SET_TENANT_CONTEXT_SQL) {
            context = values[0] as string;
            return { rows: [{}], rowCount: 1 };
          }
          statements.push({ text, tenant: context });
          if (failNextQuery === text) {
            failNextQuery = null;
            throw Object.assign(new Error("falha simulada"), { name: "DatabaseUnavailableError", code: "DATABASE_UNAVAILABLE" });
          }
          // Primeira barreira: o filtro explícito; segunda: a RLS (só linhas da empresa do contexto).
          if (values[0] !== context) throw new Error("tenant_id fora do contexto da transação");
          const visible = rows.filter((row) => row.tenant_id === context);
          const result = (list: Array<Record<string, unknown>>) => ({ rows: list, rowCount: list.length });
          if (text === CLAIM_PHOTO_CLEANUP_SQL) {
            const [, age, max, size, lease] = values as [string, number, number, number, number];
            const picked = visible
              .filter((row) => cleanup(row) && (row.deleted_at !== null || row.created_at < clock - age * 1000))
              .filter((row) => row.purge_attempts < max && (row.purge_next_at === null || row.purge_next_at <= clock))
              .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
              .slice(0, size);
            return result(
              picked.map((row) => {
                const abandoned = row.deleted_at === null;
                row.deleted_at ??= clock;
                row.purge_next_at = clock + lease * 1000;
                return { id: row.id, inspection_id: row.inspection_id, object_key: row.object_key, abandoned };
              }),
            );
          }
          if (text === MARK_PHOTO_CLEANUP_DONE_SQL) {
            const row = visible.find((entry) => entry.id === values[1] && entry.deleted_at !== null && entry.purged_at === null);
            if (!row) return result([]);
            row.purged_at = clock;
            row.purge_next_at = null;
            return result([{ id: row.id }]);
          }
          if (text === RECORD_PHOTO_CLEANUP_FAILURE_SQL) {
            const [, id, failure, permanent, max, base, cap] = values as [string, string, string, boolean, number, number, number];
            const row = visible.find((entry) => entry.id === id && entry.deleted_at !== null && entry.purged_at === null);
            if (!row) return result([]);
            const previous = row.purge_attempts;
            row.purge_attempts = permanent ? Math.max(previous + 1, max) : previous + 1;
            row.purge_failure = failure;
            row.purge_next_at = clock + Math.min(cap, base * 2 ** previous) * 1000;
            return result([{ purge_attempts: row.purge_attempts }]);
          }
          if (text === COUNT_PHOTO_CLEANUP_EXHAUSTED_SQL) {
            return result([{ total: visible.filter((row) => cleanup(row) && row.purge_attempts >= (values[1] as number)).length }]);
          }
          throw new Error(`consulta não prevista: ${text}`);
        },
      });
    },
  };

  const logs: Array<{ level: string; object: Record<string, unknown>; message: string }> = [];
  const logger = {
    info: (object: Record<string, unknown>, message: string) => void logs.push({ level: "info", object, message }),
    warn: (object: Record<string, unknown>, message: string) => void logs.push({ level: "warn", object, message }),
    error: (object: Record<string, unknown>, message: string) => void logs.push({ level: "error", object, message }),
  };

  const lockState = { held: false, lostAfterChecks: Infinity, checks: 0 };
  const lock: SessionAdvisoryLock = {
    async tryAcquire() {
      if (lockState.held) return false;
      lockState.held = true;
      return true;
    },
    isLost: () => {
      lockState.checks += 1;
      return lockState.checks > lockState.lostAfterChecks;
    },
    async release() {
      lockState.held = false;
    },
  };

  const run = (settings: Partial<PhotoMaintenanceSettings> = {}, extra: { lock?: SessionAdvisoryLock; stopRequested?: () => boolean } = {}) =>
    runPhotoMaintenance({ db: db as unknown as PhotoMaintenanceDeps["db"], storage, lock: extra.lock ?? lock, logger, random: () => 0, now: () => clock, ...(extra.stopRequested ? { stopRequested: extra.stopRequested } : {}) }, { ...SETTINGS, ...settings });

  return {
    tenants,
    rows,
    storage,
    statements,
    logs,
    lockState,
    add,
    putObject,
    run,
    advance: (ms: number) => void (clock += ms),
    now: () => clock,
    failQuery: (text: string) => void (failNextQuery = text),
  };
}

// ---------------------------------------------------------------------------
// Rotina
// ---------------------------------------------------------------------------

describe("rotina de manutenção das fotos (banco simulado)", () => {
  it("exclusão física: arquivo removido e SÓ ENTÃO registrado; fotos válidas e envios recentes preservados", async () => {
    const world = createWorld();
    const [a, b] = world.tenants as [string, string];
    const deleted = world.add(a, "deleted");
    world.putObject(deleted);
    const valid = world.add(a, "stored");
    world.putObject(valid);
    const recent = world.add(b, "pending", { created_at: world.now() - 5 * MINUTE });
    world.putObject(recent);

    const summary = await world.run();
    expect(summary).toMatchObject({ status: "completed", abortReason: null, tenants: 2, claimed: 1, purged: 1, abandonedDiscarded: 0, retryScheduled: 0, exhaustedTotal: 0 });
    expect(deleted.purged_at).toBe(world.now());
    expect(world.storage.objects.has(deleted.object_key)).toBe(false);
    // A remoção do arquivo veio antes do registro.
    const deleteAt = world.storage.calls.findIndex((call) => call.op === "delete" && call.key === deleted.object_key);
    expect(deleteAt).toBeGreaterThan(-1);
    expect(world.statements.filter((entry) => entry.text === MARK_PHOTO_CLEANUP_DONE_SQL)).toHaveLength(1);
    // Preservadas: foto vigente e envio dentro do prazo (registro e arquivo).
    expect([valid.deleted_at, valid.purged_at, recent.deleted_at, recent.purged_at]).toEqual([null, null, null, null]);
    expect(world.storage.objects.has(valid.object_key) && world.storage.objects.has(recent.object_key)).toBe(true);
    expect(world.lockState.held).toBe(false);
  });

  it("envio pendente abandonado: descartado sem autor e com o arquivo removido; o recente fica", async () => {
    const world = createWorld(1);
    const [a] = world.tenants as [string];
    const abandoned = world.add(a, "pending", { created_at: world.now() - 61 * MINUTE });
    world.putObject(abandoned);
    const young = world.add(a, "pending", { created_at: world.now() - 59 * MINUTE });

    const summary = await world.run();
    expect(summary).toMatchObject({ claimed: 1, abandonedDiscarded: 1, purged: 1 });
    expect(abandoned).toMatchObject({ deleted_by_account_id: null, stored_at: null });
    expect(abandoned.deleted_at).not.toBeNull();
    expect(abandoned.purged_at).not.toBeNull();
    expect(world.storage.objects.has(abandoned.object_key)).toBe(false);
    expect(young.deleted_at).toBeNull();
  });

  it("objeto inexistente ou já removido: conta como remoção; registro já marcado pela API → alreadyPurged", async () => {
    const world = createWorld(1);
    const [a] = world.tenants as [string];
    const missing = world.add(a, "deleted");
    world.storage.failNext("delete", "not_found");
    const summary = await world.run();
    expect(summary).toMatchObject({ purged: 1, retryScheduled: 0 });
    expect(missing.purged_at).not.toBeNull();

    // A API conclui a remoção enquanto a rotina remove o arquivo.
    const racing = world.add(a, "deleted");
    world.putObject(racing);
    const hold = world.storage.holdNext("delete");
    const running = world.run();
    await hold.reached;
    racing.purged_at = world.now();
    hold.release();
    expect(await running).toMatchObject({ purged: 0, alreadyPurged: 1 });
  });

  it("falha temporária: tentativa registrada com intervalo progressivo; nova execução antes do prazo não insiste; depois, remove", async () => {
    const world = createWorld(1);
    const [a] = world.tenants as [string];
    const row = world.add(a, "deleted");
    world.putObject(row);

    world.storage.failNext("delete", "unavailable");
    expect(await world.run()).toMatchObject({ status: "completed", retryScheduled: 1, purged: 0 });
    expect(row).toMatchObject({ purge_attempts: 1, purge_failure: "unavailable", purge_next_at: world.now() + 300_000, purged_at: null });
    expect(world.storage.objects.has(row.object_key)).toBe(true);

    expect(await world.run()).toMatchObject({ claimed: 0 });
    world.advance(300_000);
    world.storage.failNext("delete", "unavailable");
    expect(await world.run()).toMatchObject({ retryScheduled: 1 });
    // 2ª falha: base × 2.
    expect(row).toMatchObject({ purge_attempts: 2, purge_next_at: world.now() + 600_000 });

    world.advance(600_000);
    expect(await world.run()).toMatchObject({ purged: 1 });
    expect(row.purged_at).not.toBeNull();
    expect(row.purge_failure).toBe("unavailable"); // histórico da última falha fica
    expect(world.storage.objects.has(row.object_key)).toBe(false);
  });

  it("intervalo progressivo tem teto", async () => {
    const world = createWorld(1);
    const row = world.add(world.tenants[0]!, "deleted", { purge_attempts: 10 });
    world.storage.failNext("delete", "unavailable");
    await world.run({ maxAttempts: 50 });
    expect(row.purge_next_at).toBe(world.now() + 3_600_000);
  });

  it("limite de tentativas: ao atingir, sai da fila e aparece no total para decisão manual; aumentar o limite reabre", async () => {
    const world = createWorld(1);
    const row = world.add(world.tenants[0]!, "deleted", { purge_attempts: 2 });
    world.putObject(row);
    world.storage.failNext("delete", "unavailable");
    expect(await world.run()).toMatchObject({ exhausted: 1, retryScheduled: 0, exhaustedTotal: 1 });
    expect(world.logs.some((log) => log.object.code === "PHOTO_CLEANUP_EXHAUSTED" && log.level === "warn")).toBe(true);
    world.advance(10 * 3_600_000);
    expect(await world.run()).toMatchObject({ claimed: 0, exhaustedTotal: 1 });
    expect(await world.run({ maxAttempts: 4 })).toMatchObject({ claimed: 1, purged: 1, exhaustedTotal: 0 });
  });

  it("armazenamento recusa (credencial/permissão): falha registrada e a execução para (não gasta tentativas das outras)", async () => {
    const world = createWorld(1);
    const [a] = world.tenants as [string];
    const first = world.add(a, "deleted", { created_at: world.now() - 3 * 60 * MINUTE });
    const second = world.add(a, "deleted");
    world.storage.failNext("delete", "rejected");
    const summary = await world.run();
    expect(summary).toMatchObject({ status: "aborted", abortReason: "storage_rejected", claimed: 2, retryScheduled: 1, purged: 0 });
    expect(photoMaintenanceExitCode(summary)).toBe(2);
    expect(first).toMatchObject({ purge_attempts: 1, purge_failure: "rejected" });
    // A segunda ficou reservada (sem tentativa gasta) e volta depois da reserva.
    expect(second).toMatchObject({ purge_attempts: 0, purge_next_at: world.now() + PHOTO_MAINTENANCE_LEASE_SECONDS * 1000 });
  });

  it("três falhas temporárias seguidas interrompem a execução (armazenamento fora do ar)", async () => {
    const world = createWorld(1);
    const [a] = world.tenants as [string];
    for (let index = 0; index < 5; index += 1) world.add(a, "deleted", { created_at: world.now() - (10 - index) * MINUTE });
    const failing = { delete: world.storage.delete };
    world.storage.delete = async () => {
      throw new PhotoStorageError("unavailable", 503);
    };
    const summary = await world.run();
    world.storage.delete = failing.delete;
    expect(summary).toMatchObject({ status: "aborted", abortReason: "storage_unavailable", retryScheduled: 3 });
    expect(world.rows.filter((row) => row.purge_attempts === 1)).toHaveLength(3);
  });

  it("chave do objeto fora do namespace da própria linha: nada é apagado e a linha desiste na hora", async () => {
    const world = createWorld(2);
    const [a, b] = world.tenants as [string, string];
    const foreign = world.add(a, "deleted");
    // Chave de OUTRA empresa (o banco real recusaria pelo CHECK; aqui, a rotina não confia nisso).
    foreign.object_key = photoObjectKey(b, foreign.inspection_id, foreign.id);
    world.putObject(foreign);
    const traversal = world.add(a, "deleted");
    traversal.object_key = `tenants/${a}/inspections/${traversal.inspection_id}/photos/../../x`;

    const summary = await world.run();
    expect(summary).toMatchObject({ invalidKeys: 2, exhausted: 2, purged: 0 });
    expect(world.storage.calls.filter((call) => call.op === "delete")).toEqual([]);
    expect(world.storage.objects.has(foreign.object_key)).toBe(true);
    expect([foreign, traversal].map((row) => [row.purge_attempts, row.purge_failure, row.purged_at])).toEqual([
      [3, "invalid_key", null],
      [3, "invalid_key", null],
    ]);
  });

  it("limite de lote: no máximo batchSize por execução, em pedaços; o restante na próxima", async () => {
    const world = createWorld(2);
    const [a, b] = world.tenants as [string, string];
    for (let index = 0; index < 30; index += 1) world.add(index % 2 === 0 ? a : b, "deleted");
    expect(await world.run({ batchSize: 7 })).toMatchObject({ claimed: 7, purged: 7 });
    expect(await world.run({ batchSize: 40 })).toMatchObject({ claimed: 23, purged: 23 });
    const claims = world.statements.filter((entry) => entry.text === CLAIM_PHOTO_CLEANUP_SQL);
    expect(claims.length).toBeGreaterThan(2);
    expect(PHOTO_MAINTENANCE_CHUNK).toBeLessThanOrEqual(25);
    expect(await world.run()).toMatchObject({ claimed: 0 });
  });

  it("idempotente: a segunda execução não encontra nada e não chama o armazenamento", async () => {
    const world = createWorld(2);
    world.add(world.tenants[0]!, "deleted");
    world.add(world.tenants[1]!, "pending");
    await world.run();
    const snapshot = JSON.stringify(world.rows);
    const calls = world.storage.calls.length;
    expect(await world.run()).toMatchObject({ claimed: 0, purged: 0, alreadyPurged: 0 });
    expect(JSON.stringify(world.rows)).toBe(snapshot);
    expect(world.storage.calls.length).toBe(calls);
  });

  it("duas execuções simultâneas: a segunda não obtém a trava e não faz nada", async () => {
    const world = createWorld(1);
    const row = world.add(world.tenants[0]!, "deleted");
    world.putObject(row);
    const hold = world.storage.holdNext("delete");
    const first = world.run();
    await hold.reached;
    const second = await world.run();
    expect(second).toMatchObject({ status: "skipped", claimed: 0 });
    expect(photoMaintenanceExitCode(second)).toBe(0);
    hold.release();
    expect(await first).toMatchObject({ status: "completed", purged: 1 });
    expect(world.storage.calls.filter((call) => call.op === "delete")).toHaveLength(1);
  });

  it("trava perdida no meio: para antes do próximo pedaço; o que estava reservado volta depois da reserva", async () => {
    const world = createWorld(1);
    for (let index = 0; index < 30; index += 1) world.add(world.tenants[0]!, "deleted");
    world.lockState.lostAfterChecks = 1;
    const summary = await world.run();
    expect(summary).toMatchObject({ status: "aborted", abortReason: "lock_lost", claimed: PHOTO_MAINTENANCE_CHUNK, purged: PHOTO_MAINTENANCE_CHUNK });
    expect(world.lockState.held).toBe(false);
  });

  it("parada pedida no meio: não começa outro arquivo, solta a trava e sai com 2; nada se perde", async () => {
    const world = createWorld(1);
    for (let index = 0; index < 3; index += 1) world.putObject(world.add(world.tenants[0]!, "deleted"));
    const summary = await world.run({}, { stopRequested: () => world.storage.objects.size < 3 });
    expect(summary).toMatchObject({ status: "aborted", abortReason: "interrupted", purged: 1 });
    expect([world.storage.objects.size, world.lockState.held, photoMaintenanceExitCode(summary)]).toEqual([2, false, 2]);
    world.advance(60 * MINUTE);
    expect(await world.run()).toMatchObject({ status: "completed", purged: 2 });
  });

  it("isolamento: cada empresa na sua transação, com o próprio contexto; nada de uma empresa no contexto de outra", async () => {
    const world = createWorld(3);
    for (const tenant of world.tenants) world.putObject(world.add(tenant, "deleted"));
    expect(await world.run()).toMatchObject({ tenants: 3, purged: 3 });
    for (const statement of world.statements.filter((entry) => entry.text !== LIST_MAINTENANCE_TENANTS_SQL)) {
      expect(world.tenants).toContain(statement.tenant);
    }
    // Toda chave removida é da empresa da linha.
    for (const row of world.rows) expect(row.object_key.startsWith(`tenants/${row.tenant_id}/`)).toBe(true);
  });

  it("falha no banco: execução interrompida (código 2), trava liberada, log só com o código", async () => {
    const world = createWorld(1);
    world.putObject(world.add(world.tenants[0]!, "deleted"));
    world.failQuery(MARK_PHOTO_CLEANUP_DONE_SQL);
    const summary = await world.run();
    expect(summary).toMatchObject({ status: "aborted", abortReason: "database_error", exhaustedTotal: null });
    expect(world.lockState.held).toBe(false);
    const error = world.logs.find((log) => log.object.code === "PHOTO_CLEANUP_DATABASE_ERROR")!;
    expect(error.object).toEqual({ code: "PHOTO_CLEANUP_DATABASE_ERROR", error: "DatabaseUnavailableError", sqlState: "DATABASE_UNAVAILABLE" });
    // O arquivo já foi removido; a linha segue reservada e a próxima execução conclui (DELETE idempotente).
    world.advance(PHOTO_MAINTENANCE_LEASE_SECONDS * 1000);
    expect(await world.run()).toMatchObject({ purged: 1 });
  });

  it("logs: só códigos, contagens e id da foto; nunca chave do objeto, empresa ou vistoria", async () => {
    const world = createWorld(2);
    const [a, b] = world.tenants as [string, string];
    world.putObject(world.add(a, "deleted"));
    world.add(b, "deleted");
    world.storage.failNext("delete", "unavailable");
    world.add(a, "pending");
    await world.run();
    const text = JSON.stringify(world.logs);
    for (const row of world.rows) {
      expect(text).not.toContain(row.object_key);
      expect(text).not.toContain(row.inspection_id);
    }
    for (const tenant of world.tenants) expect(text).not.toContain(tenant);
    expect(text).not.toMatch(/tenants\//);
    expect(world.logs.at(-1)!.object.code).toBe("PHOTO_CLEANUP_FINISHED");
  });

  it("configuração inválida da rotina é recusada antes de qualquer trabalho", async () => {
    const world = createWorld(1);
    await expect(world.run({ pendingMinAgeSeconds: 29 * 60 })).rejects.toThrow(RangeError);
    await expect(world.run({ batchSize: 0 })).rejects.toThrow(RangeError);
    await expect(world.run({ retryMaxSeconds: 10, retryBaseSeconds: 60 })).rejects.toThrow(RangeError);
    expect(world.lockState.held).toBe(false);
    expect(world.statements).toEqual([]);
  });
});

describe("consultas da manutenção", () => {
  it("passam pela guarda de SQL; as de empresa filtram tenant_id = $1 e só tocam vistoria.inspection_photos", () => {
    expect(inspectStatement(LIST_MAINTENANCE_TENANTS_SQL, "pool")).toBeNull();
    for (const text of PHOTO_MAINTENANCE_SQL.filter((sql) => sql !== LIST_MAINTENANCE_TENANTS_SQL)) {
      expect(inspectTransactionStatement(text), text).toBeNull();
      expect(text).toMatch(/tenant_id = \$1/);
      expect([...text.matchAll(/(?:FROM|UPDATE|JOIN)\s+([a-z_]+\.[a-z_]+)/gi)].map((match) => match[1])).toEqual(
        expect.arrayContaining(["vistoria.inspection_photos"]),
      );
      expect(text).not.toMatch(/\b(DELETE|INSERT|TRUNCATE|deleted_by_account_id|sha256|category)\b/i);
    }
    // Reserva sem esperar por linhas presas e só da fila de limpeza (o mesmo predicado do índice parcial).
    expect(CLAIM_PHOTO_CLEANUP_SQL).toContain("FOR UPDATE SKIP LOCKED");
    expect(CLAIM_PHOTO_CLEANUP_SQL).toContain("purged_at IS NULL AND (stored_at IS NULL OR deleted_at IS NOT NULL)");
    // Registro de remoção e de falha só antes de purged_at.
    expect(MARK_PHOTO_CLEANUP_DONE_SQL).toContain("purged_at IS NULL");
    expect(RECORD_PHOTO_CLEANUP_FAILURE_SQL).toContain("purged_at IS NULL");
  });
});

describe("chave do objeto", () => {
  const tenant = randomUUID();
  const inspection = randomUUID();
  const id = randomUUID();
  const row = (object_key: string) => ({ id, inspection_id: inspection, object_key });

  it("só a chave exata da linha", () => {
    expect(isExpectedObjectKey(tenant, row(photoObjectKey(tenant, inspection, id)))).toBe(true);
    for (const key of [
      photoObjectKey(randomUUID(), inspection, id),
      photoObjectKey(tenant, randomUUID(), id),
      photoObjectKey(tenant, inspection, randomUUID()),
      `tenants/${tenant}/inspections/${inspection}/photos/${id}/`,
      `/tenants/${tenant}/inspections/${inspection}/photos/${id}`,
      `tenants/${tenant}/inspections/${inspection}/photos/../${id}`,
      `tenants/${tenant}`,
      "",
    ]) {
      expect(isExpectedObjectKey(tenant, row(key)), key).toBe(false);
    }
    expect(isExpectedObjectKey("x", row(photoObjectKey(tenant, inspection, id)))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

const R2 = {
  R2_ENDPOINT: "https://conta-exemplo.r2.cloudflarestorage.com",
  R2_BUCKET: "torres-fotos",
  R2_ACCESS_KEY_ID: "0123456789abcdef0123456789abcdef",
  R2_SECRET_ACCESS_KEY: "segredo-de-teste-que-nunca-aparece-0123456789",
};
const MAINT_URL = "postgres://manutencao:senha-manutencao-ficticia@127.0.0.1:5432/torres_exemplo";
const issuesOf = (env: Record<string, string>) => {
  try {
    loadPhotoMaintenanceConfig({ NODE_ENV: "test", ...env });
    return "";
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues.join("\n");
  }
};

describe("configuração da manutenção", () => {
  it("padrões e conexão própria, com pool pequeno", () => {
    const config = loadPhotoMaintenanceConfig({ NODE_ENV: "production", MAINTENANCE_DATABASE_URL: MAINT_URL, MAINTENANCE_DATABASE_TLS: "verify", ...R2 });
    expect(config).toMatchObject({
      batchSize: PHOTO_MAINTENANCE_LIMITS.batchSize.fallback,
      maxAttempts: PHOTO_MAINTENANCE_LIMITS.maxAttempts.fallback,
      pendingMinAgeSeconds: 3600,
      retryBaseSeconds: 300,
      retryMaxSeconds: 86_400,
      database: { tls: "verify", poolMax: 2 },
      storage: { bucket: "torres-fotos" },
    });
    expect(JSON.stringify(config)).not.toMatch(/senha-manutencao-ficticia|segredo-de-teste/);
  });

  it.each([
    ["sem URL", { ...R2 }, "MAINTENANCE_DATABASE_URL é obrigatória"],
    ["URL inválida", { MAINTENANCE_DATABASE_URL: "nao-e-url", ...R2 }, "URL postgres:// ou postgresql:// válida"],
    ["TLS na URL", { MAINTENANCE_DATABASE_URL: `${MAINT_URL}?sslmode=disable`, ...R2 }, "não deve conter parâmetros de TLS"],
    ["igual à da API", { MAINTENANCE_DATABASE_URL: MAINT_URL, DATABASE_URL: MAINT_URL.replace("senha-manutencao-ficticia", "outra"), ...R2 }, "e DATABASE_URL não podem ser iguais"],
    ["igual à de migrations", { MAINTENANCE_DATABASE_URL: MAINT_URL, MIGRATION_DATABASE_URL: MAINT_URL, ...R2 }, "e MIGRATION_DATABASE_URL não podem ser iguais"],
    ["sem R2", { MAINTENANCE_DATABASE_URL: MAINT_URL }, "obrigatórias para a manutenção de fotos"],
    ["R2 parcial", { MAINTENANCE_DATABASE_URL: MAINT_URL, R2_ENDPOINT: R2.R2_ENDPOINT }, "tudo-ou-nada"],
    ["lote zero", { MAINTENANCE_DATABASE_URL: MAINT_URL, PHOTO_CLEANUP_BATCH_SIZE: "0", ...R2 }, "PHOTO_CLEANUP_BATCH_SIZE deve estar entre 1 e 1000"],
    ["pendente cedo demais", { MAINTENANCE_DATABASE_URL: MAINT_URL, PHOTO_CLEANUP_PENDING_MIN_AGE_MINUTES: "15", ...R2 }, "PHOTO_CLEANUP_PENDING_MIN_AGE_MINUTES deve estar entre 30"],
    ["tentativas demais", { MAINTENANCE_DATABASE_URL: MAINT_URL, PHOTO_CLEANUP_MAX_ATTEMPTS: "51", ...R2 }, "PHOTO_CLEANUP_MAX_ATTEMPTS deve estar entre 1 e 50"],
    ["máximo < base", { MAINTENANCE_DATABASE_URL: MAINT_URL, PHOTO_CLEANUP_RETRY_BASE_SECONDS: "600", PHOTO_CLEANUP_RETRY_MAX_SECONDS: "300", ...R2 }, "deve ser maior ou igual"],
    ["CA sem verify", { MAINTENANCE_DATABASE_URL: MAINT_URL, MAINTENANCE_DATABASE_TLS_CA_FILE: "ca.pem", ...R2 }, "exige MAINTENANCE_DATABASE_TLS=verify"],
    ["production sem TLS", { NODE_ENV: "production", MAINTENANCE_DATABASE_URL: MAINT_URL, ...R2 }, "MAINTENANCE_DATABASE_TLS=verify é obrigatória em production"],
    ["production com TLS vazio", { NODE_ENV: "production", MAINTENANCE_DATABASE_URL: MAINT_URL, MAINTENANCE_DATABASE_TLS: "", ...R2 }, "MAINTENANCE_DATABASE_TLS=verify é obrigatória em production"],
    ["production com disable", { NODE_ENV: "production", MAINTENANCE_DATABASE_URL: MAINT_URL, MAINTENANCE_DATABASE_TLS: "disable", ...R2 }, "MAINTENANCE_DATABASE_TLS=verify é obrigatória em production"],
    ["TLS inválido", { NODE_ENV: "production", MAINTENANCE_DATABASE_URL: MAINT_URL, MAINTENANCE_DATABASE_TLS: "require", ...R2 }, "MAINTENANCE_DATABASE_TLS deve ser disable ou verify"],
  ])("%s → recusada sem repetir valores", (_label, env, message) => {
    const text = issuesOf(env as Record<string, string>);
    expect(text).toContain(message);
    expect(text).not.toMatch(/senha-manutencao-ficticia|segredo-de-teste|outra|conta-exemplo/);
  });
});

// ---------------------------------------------------------------------------
// Papel e trava
// ---------------------------------------------------------------------------

const SAFE_ROLE_ROW = {
  same_identity: true,
  identity_rows: 1,
  superuser: false,
  bypass_rls: false,
  admin_attributes: false,
  admin_membership: false,
  object_owner: false,
  admin_privileges: false,
  app_schemas: 3,
  rls_tables: 5,
  rls_not_enforced: false,
};

describe("papel da manutenção (torres_maintenance)", () => {
  it("membro de torres_maintenance, fora de torres_runtime e sem nada administrativo → aprovado", () => {
    expect(evaluateMaintenanceRole(SAFE_ROLE_ROW, { maintenance_member: true, runtime_member: false })).toEqual({ ok: true });
  });

  it.each([
    ["não membro", { ...SAFE_ROLE_ROW }, { maintenance_member: false, runtime_member: false }, ["not_maintenance_member"]],
    ["herda a API", { ...SAFE_ROLE_ROW }, { maintenance_member: true, runtime_member: true }, ["runtime_member"]],
    ["troca de papel", { ...SAFE_ROLE_ROW, same_identity: false }, { maintenance_member: true, runtime_member: false }, ["role_switched"]],
    ["dono de objetos", { ...SAFE_ROLE_ROW, object_owner: true }, { maintenance_member: true, runtime_member: false }, ["object_owner"]],
    ["BYPASSRLS", { ...SAFE_ROLE_ROW, bypass_rls: true }, { maintenance_member: true, runtime_member: false }, ["bypass_rls"]],
  ])("%s → recusado", (_label, role, membership, reasons) => {
    expect(evaluateMaintenanceRole(role, membership)).toEqual({ ok: false, reasons });
  });

  it("resultado inesperado → verification_failed (nunca aprovação)", () => {
    expect(evaluateMaintenanceRole(SAFE_ROLE_ROW, null)).toEqual({ ok: false, reasons: ["verification_failed"] });
    expect(evaluateMaintenanceRole(SAFE_ROLE_ROW, { maintenance_member: "t", runtime_member: false })).toEqual({ ok: false, reasons: ["verification_failed"] });
    expect(evaluateMaintenanceRole({}, { maintenance_member: true, runtime_member: false })).toEqual({ ok: false, reasons: ["verification_failed"] });
  });
});

describe("trava consultiva de sessão", () => {
  function fakeClient(locked: boolean) {
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    const client: AdvisoryLockClient & { ended: boolean; emit: (event: string) => void; queries: typeof queries } = {
      ended: false,
      queries,
      async connect() {},
      async query(text: string, values?: unknown[]) {
        queries.push({ text, ...(values ? { values } : {}) });
        return { rows: [{ locked }] };
      },
      async end() {
        client.ended = true;
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        (listeners[event] ??= []).push(listener);
        return client;
      },
      emit: (event: string) => listeners[event]?.forEach((listener) => listener()),
    };
    return client;
  }

  it("obtém sem esperar, libera e encerra a conexão; ocupada → false e conexão encerrada", async () => {
    const free = fakeClient(true);
    const lock = createSessionAdvisoryLock({ key: "7310298476510348117", clientConfig: {}, createClient: () => free });
    expect(await lock.tryAcquire()).toBe(true);
    expect(free.queries[0]).toEqual({ text: "SELECT pg_try_advisory_lock($1::bigint) AS locked", values: ["7310298476510348117"] });
    await expect(lock.tryAcquire()).rejects.toThrow();
    await lock.release();
    expect(free.queries.at(-1)!.text).toBe("SELECT pg_advisory_unlock($1::bigint)");
    expect(free.ended).toBe(true);
    await lock.release(); // idempotente

    const busy = fakeClient(false);
    const other = createSessionAdvisoryLock({ key: "7310298476510348117", clientConfig: {}, createClient: () => busy });
    expect(await other.tryAcquire()).toBe(false);
    expect(busy.ended).toBe(true);
  });

  it("conexão perdida enquanto segura a trava → isLost()", async () => {
    const client = fakeClient(true);
    const lock = createSessionAdvisoryLock({ key: "42", clientConfig: {}, createClient: () => client });
    await lock.tryAcquire();
    expect(lock.isLost()).toBe(false);
    client.emit("error");
    expect(lock.isLost()).toBe(true);
    await lock.release();
  });

  it("chave fora do formato de 64 bits → recusada", () => {
    for (const key of ["", "abc", "01", "1.5", "99999999999999999999"]) {
      expect(() => createSessionAdvisoryLock({ key, clientConfig: {} }), key).toThrow(RangeError);
    }
  });
});
