import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import {
  rotateSession as rotateSessionRow,
  touchSession,
  type SessionDb,
} from "../../server/src/modules/auth/session/session-repository.ts";
import { createSessionService, type SessionService } from "../../server/src/modules/auth/session/session-service.ts";
import { hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import {
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";

/**
 * Sessões contra PostgreSQL REAL e LOCAL (P1.3.3B / P1.3.3B.2 / P1.3.3C.1).
 *
 * ESCRITO, MAS AINDA NÃO EXECUTADO: sem banco local disponível, todo o arquivo
 * é pulado. Atomicidade, locks e concorrência só ficam comprovados quando ele
 * rodar contra PostgreSQL real.
 *
 * Roda só com TORRES_TEST_DATABASE_URL apontando para localhost, validada e
 * desmontada em campos explícitos por support/test-database.ts (definida mas
 * recusada → os testes falham). Cria bancos temporários
 * `torres_sesstest_<aleatório>` e `torres_famtest_<aleatório>`, aplica as
 * migrations neles, usa apenas contas e tokens sintéticos e os remove ao final.
 * O "tempo" é simulado movendo colunas de data das linhas sintéticas; o relógio
 * continua sendo o `now()` do PostgreSQL.
 *
 * Concorrência: os cenários determinísticos usam conexões independentes e
 * transações explícitas. A conexão que deve esperar só é liberada DEPOIS de se
 * comprovar, por `pg_locks`, que ela está bloqueada no lock (sem sleeps).
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const sessionConfig = loadConfig({ NODE_ENV: "test" }).session;
const IDLE_MS = sessionConfig.products.vistoria.idleTimeoutMs;
const TOUCH_MS = sessionConfig.touchIntervalMs;
const CONCURRENCY_TIMEOUT_MS = 30_000;

/** Conexão `pg.Client` usada diretamente pelas funções do repositório (mesmo SQL de produção). */
const asSessionDb = (client: pg.Client) => client as unknown as SessionDb;

async function backendPid(client: pg.Client): Promise<number> {
  return (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
}

/**
 * Sincronização determinística: retorna quando o backend `pid` está esperando
 * um lock não concedido. Consulta repetida ao catálogo, sem sleep; falha com
 * mensagem clara se a espera não ocorrer no prazo (ex.: lock não foi disputado).
 */
async function waitUntilBlockedOnLock(observer: pg.Client, pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const waiting = await observer.query("SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted", [pid]);
    if (waiting.rows.length > 0) return;
    if (Date.now() > deadline) throw new Error("A conexão concorrente não chegou a esperar o lock da linha.");
  }
}

describe.skipIf(resolution.status === "absent")("sessões no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let config: DatabaseConfig;
  let db: Database;
  let service: SessionService;

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "sess");
    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config, direction: "up", logger });
    db = createPostgresDatabase(config, { logger });
    service = createSessionService({ db, config: sessionConfig, environment: "test" });
  });

  afterAll(async () => {
    try {
      await db?.close();
    } finally {
      await temp?.drop();
    }
  });

  /** Conexões independentes (fora do pool), sempre encerradas — o que também desfaz transações abertas. */
  async function withClients<T>(count: number, run: (clients: pg.Client[]) => Promise<T>): Promise<T> {
    const clients: pg.Client[] = [];
    try {
      for (let index = 0; index < count; index++) {
        const client = new pg.Client(temp.clientConfig);
        clients.push(client);
        await client.connect();
      }
      return await run(clients);
    } finally {
      await Promise.allSettled(clients.map((client) => client.end()));
    }
  }

  /** Todas as linhas da família, com `xmin` (muda a cada nova versão da linha: prova de escrita). */
  const familySnapshot = async (familyId: string) =>
    (
      await db.query<Record<string, unknown>>(
        `SELECT xmin::text AS version, id, account_id, family_id, encode(token_hash, 'hex') AS token_hash, principal_type,
                active_tenant_id, mfa_verified_at, created_at, last_seen_at, idle_expires_at, absolute_expires_at,
                revoked_at, revoked_reason
           FROM iam.sessions WHERE family_id = $1 ORDER BY created_at, id`,
        [familyId],
      )
    ).rows;

  const auditCount = async () => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.auth_events")).rows[0]!.n;

  async function insertAccount() {
    const id = randomUUID();
    await db.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [id, `sessao-${id.slice(0, 8)}@exemplo.test`]);
    return id;
  }

  async function newSession() {
    const accountId = await insertAccount();
    const issued = await service.createSession({ product: "vistoria", accountId, principalType: "TENANT_MEMBER" });
    expect(issued).not.toBeNull();
    return { accountId, issued: issued! };
  }

  const readSession = async (id: string) =>
    (
      await db.query<{
        family_id: string;
        token_hash: Buffer;
        revoked_at: Date | null;
        revoked_reason: string | null;
        last_seen_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
      }>(
        `SELECT family_id, token_hash, revoked_at, revoked_reason, last_seen_at, idle_expires_at, absolute_expires_at
           FROM iam.sessions WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  /** Simula a passagem do tempo recuando as datas da linha sintética. */
  const ageSession = (id: string, ms: number) =>
    db.query(
      `UPDATE iam.sessions
          SET created_at = created_at - $2::double precision * interval '1 millisecond',
              last_seen_at = last_seen_at - $2::double precision * interval '1 millisecond'
        WHERE id = $1`,
      [id, ms],
    );

  it("cria sessão com hash SHA-256 de 32 bytes, família nova e prazos do PostgreSQL", async () => {
    const { issued } = await newSession();
    const row = await readSession(issued.principal.sessionId);
    expect(row.token_hash.equals(hashSessionToken(issued.token.reveal()))).toBe(true);
    expect(row.token_hash).toHaveLength(32);
    expect(row.family_id).toBe(issued.principal.familyId);
    expect(row.absolute_expires_at.getTime() - row.idle_expires_at.getTime()).toBe(
      sessionConfig.products.vistoria.absoluteTimeoutMs - sessionConfig.products.vistoria.idleTimeoutMs,
    );
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toMatchObject({ ok: true });
  });

  it("conta inexistente ou não ativa não recebe sessão", async () => {
    await expect(
      service.createSession({ product: "vistoria", accountId: randomUUID(), principalType: "TENANT_MEMBER" }),
    ).resolves.toBeNull();
    const accountId = await insertAccount();
    await db.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [accountId]);
    await expect(
      service.createSession({ product: "vistoria", accountId, principalType: "TENANT_MEMBER" }),
    ).resolves.toBeNull();
  });

  // Não comprova concorrência real sozinho: as 5 chamadas usam conexões do pool, mas a
  // sobreposição não é garantida. A prova determinística está em "rotação × rotação" abaixo.
  it("cinco rotações em paralelo pelo pool (sobreposição não garantida): exatamente uma sucessora", async () => {
    const { issued } = await newSession();
    const results = await Promise.all(Array.from({ length: 5 }, () => service.rotateSession(issued.principal)));
    const winners = results.filter((result) => result !== null);
    expect(winners).toHaveLength(1);

    const family = await db.query<{ revoked_reason: string | null }>(
      "SELECT revoked_reason FROM iam.sessions WHERE family_id = $1 ORDER BY created_at",
      [issued.principal.familyId],
    );
    expect(family.rows.map((row) => row.revoked_reason).sort()).toEqual([null, "rotated"].sort());
    expect(winners[0]!.principal.familyId).toBe(issued.principal.familyId);
    expect(winners[0]!.principal.absoluteExpiresAt.getTime()).toBe(issued.principal.absoluteExpiresAt.getTime());
  });

  it("token rotacionado: recusado ('rotated'), sem revogar a família e sem auditoria (P1.3.3B.2)", async () => {
    const { accountId, issued } = await newSession();
    const successor = (await service.rotateSession(issued.principal))!;
    const oldBefore = await readSession(issued.principal.sessionId);

    // Várias apresentações em paralelo (requisições que saíram antes da rotação).
    const results = await Promise.all(Array.from({ length: 5 }, () => service.resolveSession("vistoria", issued.token.reveal())));
    expect(results).toEqual(Array.from({ length: 5 }, () => ({ ok: false, reason: "rotated" })));

    expect((await readSession(successor.principal.sessionId)).revoked_at).toBeNull();
    await expect(service.resolveSession("vistoria", successor.token.reveal())).resolves.toMatchObject({ ok: true });
    // O token antigo não foi aceito nem prolongado.
    expect(await readSession(issued.principal.sessionId)).toEqual(oldBefore);
    const events = await db.query("SELECT 1 FROM iam.auth_events WHERE account_id = $1", [accountId]);
    expect(events.rows).toHaveLength(0);
    const reuse = await db.query("SELECT 1 FROM iam.sessions WHERE revoked_reason = 'token_reuse'");
    expect(reuse.rows).toHaveLength(0);
  });

  it("produto antes de tudo: token de Vistoria no Consulta não toca em sessão alguma", async () => {
    const { issued } = await newSession();
    await ageSession(issued.principal.sessionId, sessionConfig.touchIntervalMs + 1_000); // renovação devida
    const before = await readSession(issued.principal.sessionId);
    await expect(service.resolveSession("consulta", issued.token.reveal())).resolves.toEqual({ ok: false, reason: "wrong_product" });
    expect(await readSession(issued.principal.sessionId)).toEqual(before);
  });

  it("touch: não grava dentro do intervalo mínimo; grava depois dele", async () => {
    const { issued } = await newSession();
    const id = issued.principal.sessionId;
    const { idleTimeoutMs } = sessionConfig.products.vistoria;
    await expect(touchSession(db, id, idleTimeoutMs, sessionConfig.touchIntervalMs)).resolves.toBeNull();

    await ageSession(id, sessionConfig.touchIntervalMs + 1_000);
    const before = await readSession(id);
    const touched = await touchSession(db, id, idleTimeoutMs, sessionConfig.touchIntervalMs);
    expect(touched).not.toBeNull();
    expect(touched!.lastSeenAt.getTime()).toBeGreaterThan(before.last_seen_at.getTime());
    expect(touched!.idleExpiresAt.getTime()).toBeGreaterThanOrEqual(before.idle_expires_at.getTime());
  });

  it("touch nunca ultrapassa a expiração absoluta (LEAST)", async () => {
    const { issued } = await newSession();
    const id = issued.principal.sessionId;
    await db.query(
      `UPDATE iam.sessions
          SET absolute_expires_at = now() + interval '2 minutes',
              idle_expires_at = now() + interval '1 minute',
              last_seen_at = now() - interval '1 hour'
        WHERE id = $1`,
      [id],
    );
    const touched = await touchSession(db, id, sessionConfig.products.vistoria.idleTimeoutMs, sessionConfig.touchIntervalMs);
    const row = await readSession(id);
    expect(touched!.idleExpiresAt.getTime()).toBe(row.absolute_expires_at.getTime());
  });

  it("expiração por inatividade e absoluta", async () => {
    const idle = await newSession();
    await db.query("UPDATE iam.sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1", [
      idle.issued.principal.sessionId,
    ]);
    await expect(service.resolveSession("vistoria", idle.issued.token.reveal())).resolves.toEqual({
      ok: false,
      reason: "expired",
    });

    const absolute = await newSession();
    await db.query(
      `UPDATE iam.sessions
          SET created_at = now() - interval '13 hours',
              idle_expires_at = now() - interval '2 seconds',
              absolute_expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [absolute.issued.principal.sessionId],
    );
    await expect(service.resolveSession("vistoria", absolute.issued.token.reveal())).resolves.toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("locked_until não derruba sessão existente; status disabled derruba", async () => {
    const { accountId, issued } = await newSession();
    await db.query("UPDATE iam.accounts SET locked_until = now() + interval '1 hour' WHERE id = $1", [accountId]);
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toMatchObject({ ok: true });

    await db.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [accountId]);
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({
      ok: false,
      reason: "account_inactive",
    });
    await expect(service.rotateSession(issued.principal)).resolves.toBeNull();
  });

  it("sessão do Vistoria não vale no Consulta", async () => {
    const { issued } = await newSession();
    await expect(service.resolveSession("consulta", issued.token.reveal())).resolves.toEqual({
      ok: false,
      reason: "wrong_product",
    });
  });

  it("revogar todas, exceto a atual", async () => {
    const { accountId, issued } = await newSession();
    const second = (await service.createSession({ product: "vistoria", accountId, principalType: "TENANT_MEMBER" }))!;
    await expect(
      service.revokeAllSessions(accountId, "logout_all", { exceptSessionId: issued.principal.sessionId }),
    ).resolves.toBe(1);
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toMatchObject({ ok: true });
    await expect(service.resolveSession("vistoria", second.token.reveal())).resolves.toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  // -------------------------------------------------------------------------
  // P1.3.3C.1 — 3.1 Token antigo após a rotação CONFIRMADA
  // -------------------------------------------------------------------------

  it("token antigo após rotação confirmada: recusa genérica sem nenhuma escrita (família, atividade, auditoria)", async () => {
    const { issued } = await newSession();
    // Renovação devida: se a validação do token antigo escrevesse algo, este seria o momento.
    await ageSession(issued.principal.sessionId, TOUCH_MS + 1_000);
    const successor = (await service.rotateSession(issued.principal))!; // autocommit: rotação confirmada
    await ageSession(successor.principal.sessionId, TOUCH_MS + 1_000);

    const familyBefore = await familySnapshot(issued.principal.familyId);
    const auditBefore = await auditCount();
    expect(familyBefore).toHaveLength(2);

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({ ok: false, reason: "rotated" });
    }

    // Mesmas linhas, mesma versão física (xmin): nada revogado, renovado ou alterado.
    expect(await familySnapshot(issued.principal.familyId)).toEqual(familyBefore);
    expect(await auditCount()).toBe(auditBefore);
    const successorRow = familyBefore.find((row) => row.id === successor.principal.sessionId)!;
    expect(successorRow.revoked_at).toBeNull();
  });

  // -------------------------------------------------------------------------
  // 3.4 Concorrência determinística: rotação × rotação
  // -------------------------------------------------------------------------

  it(
    "rotação × rotação: a segunda ESPERA o lock e, após o COMMIT da primeira, não cria sucessora",
    async () => {
      const { issued } = await newSession();
      const absolute = (await readSession(issued.principal.sessionId)).absolute_expires_at.getTime();
      const hashA = randomBytes(32);
      const hashB = randomBytes(32);

      await withClients(3, async ([first, second, observer]) => {
        await first!.query("BEGIN");
        const winner = await rotateSessionRow(asSessionDb(first!), issued.principal.sessionId, hashA, IDLE_MS);
        expect(winner).not.toBeNull();

        const secondPid = await backendPid(second!);
        const loser = rotateSessionRow(asSessionDb(second!), issued.principal.sessionId, hashB, IDLE_MS);
        await waitUntilBlockedOnLock(observer!, secondPid); // sobreposição comprovada
        await first!.query("COMMIT");

        await expect(loser).resolves.toBeNull();
      });

      const family = await familySnapshot(issued.principal.familyId);
      expect(family).toHaveLength(2);
      const [previous, next] = family;
      expect(previous).toMatchObject({ id: issued.principal.sessionId, revoked_reason: "rotated" });
      expect(next).toMatchObject({ token_hash: hashA.toString("hex"), revoked_at: null });
      expect((next!.absolute_expires_at as Date).getTime()).toBe(absolute);
      expect(family.some((row) => row.token_hash === hashB.toString("hex"))).toBe(false);
    },
    CONCURRENCY_TIMEOUT_MS,
  );

  it(
    "rotação × rotação com ROLLBACK da primeira: a segunda prossegue e cria a única sucessora",
    async () => {
      const { issued } = await newSession();
      const hashA = randomBytes(32);
      const hashB = randomBytes(32);

      await withClients(3, async ([first, second, observer]) => {
        await first!.query("BEGIN");
        await rotateSessionRow(asSessionDb(first!), issued.principal.sessionId, hashA, IDLE_MS);
        const secondPid = await backendPid(second!);
        const pending = rotateSessionRow(asSessionDb(second!), issued.principal.sessionId, hashB, IDLE_MS);
        await waitUntilBlockedOnLock(observer!, secondPid);
        await first!.query("ROLLBACK");
        await expect(pending).resolves.not.toBeNull();
      });

      const family = await familySnapshot(issued.principal.familyId);
      expect(family.map((row) => row.token_hash)).not.toContain(hashA.toString("hex"));
      expect(family.filter((row) => row.revoked_at === null).map((row) => row.token_hash)).toEqual([hashB.toString("hex")]);
    },
    CONCURRENCY_TIMEOUT_MS,
  );

  // -------------------------------------------------------------------------
  // 3.2 Renovação de atividade × rotação (duas ordens de lock)
  // -------------------------------------------------------------------------

  it(
    "rotação segura o lock, renovação espera: após o COMMIT a renovação não grava (sem ressurreição nem extensão)",
    async () => {
      const { issued } = await newSession();
      await ageSession(issued.principal.sessionId, TOUCH_MS + 1_000); // renovação devida
      const before = await readSession(issued.principal.sessionId);
      const hashA = randomBytes(32);

      await withClients(3, async ([rotator, toucher, observer]) => {
        await rotator!.query("BEGIN");
        expect(await rotateSessionRow(asSessionDb(rotator!), issued.principal.sessionId, hashA, IDLE_MS)).not.toBeNull();

        const toucherPid = await backendPid(toucher!);
        const touch = touchSession(asSessionDb(toucher!), issued.principal.sessionId, IDLE_MS, TOUCH_MS);
        await waitUntilBlockedOnLock(observer!, toucherPid);
        await rotator!.query("COMMIT");

        // Reavaliada após o COMMIT, a linha já está revogada: nada é escrito.
        await expect(touch).resolves.toBeNull();
      });

      const previous = await readSession(issued.principal.sessionId);
      expect(previous.revoked_reason).toBe("rotated"); // não ressuscitou
      expect(previous.idle_expires_at.getTime()).toBe(before.idle_expires_at.getTime()); // não estendeu
      expect(previous.last_seen_at.getTime()).toBe(before.last_seen_at.getTime());

      const family = await familySnapshot(issued.principal.familyId);
      const active = family.filter((row) => row.revoked_at === null);
      expect(active).toHaveLength(1);
      expect(active[0]!.token_hash).toBe(hashA.toString("hex"));
      expect((active[0]!.absolute_expires_at as Date).getTime()).toBe(before.absolute_expires_at.getTime());
      expect((active[0]!.idle_expires_at as Date).getTime()).toBeLessThanOrEqual(before.absolute_expires_at.getTime());
    },
    CONCURRENCY_TIMEOUT_MS,
  );

  it(
    "renovação segura o lock, rotação espera: após o COMMIT a rotação ocorre e herda o prazo absoluto intacto",
    async () => {
      const { issued } = await newSession();
      await ageSession(issued.principal.sessionId, TOUCH_MS + 1_000);
      const before = await readSession(issued.principal.sessionId);
      const hashA = randomBytes(32);
      let touchedIdle = 0;

      await withClients(3, async ([toucher, rotator, observer]) => {
        await toucher!.query("BEGIN");
        const touched = await touchSession(asSessionDb(toucher!), issued.principal.sessionId, IDLE_MS, TOUCH_MS);
        expect(touched).not.toBeNull();
        touchedIdle = touched!.idleExpiresAt.getTime();

        const rotatorPid = await backendPid(rotator!);
        const rotation = rotateSessionRow(asSessionDb(rotator!), issued.principal.sessionId, hashA, IDLE_MS);
        await waitUntilBlockedOnLock(observer!, rotatorPid);
        await toucher!.query("COMMIT");

        // Reavaliada após o COMMIT, a sessão continua ativa: a rotação prossegue.
        await expect(rotation).resolves.not.toBeNull();
      });

      const previous = await readSession(issued.principal.sessionId);
      expect(previous.revoked_reason).toBe("rotated");
      // A renovação confirmada é a única extensão, e respeita o prazo absoluto.
      expect(previous.idle_expires_at.getTime()).toBe(touchedIdle);
      expect(touchedIdle).toBeLessThanOrEqual(before.absolute_expires_at.getTime());
      expect(previous.absolute_expires_at.getTime()).toBe(before.absolute_expires_at.getTime());

      const active = (await familySnapshot(issued.principal.familyId)).filter((row) => row.revoked_at === null);
      expect(active).toHaveLength(1);
      expect(active[0]!.token_hash).toBe(hashA.toString("hex"));
      expect((active[0]!.absolute_expires_at as Date).getTime()).toBe(before.absolute_expires_at.getTime());
    },
    CONCURRENCY_TIMEOUT_MS,
  );

  it(
    "rotação desfeita (ROLLBACK) enquanto a renovação espera: renovação aplica-se à original e não há sucessora",
    async () => {
      const { issued } = await newSession();
      await ageSession(issued.principal.sessionId, TOUCH_MS + 1_000);
      const before = await readSession(issued.principal.sessionId);
      const hashA = randomBytes(32);

      await withClients(3, async ([rotator, toucher, observer]) => {
        await rotator!.query("BEGIN");
        await rotateSessionRow(asSessionDb(rotator!), issued.principal.sessionId, hashA, IDLE_MS);
        const toucherPid = await backendPid(toucher!);
        const touch = touchSession(asSessionDb(toucher!), issued.principal.sessionId, IDLE_MS, TOUCH_MS);
        await waitUntilBlockedOnLock(observer!, toucherPid);
        await rotator!.query("ROLLBACK");
        await expect(touch).resolves.not.toBeNull();
      });

      const family = await familySnapshot(issued.principal.familyId);
      expect(family).toHaveLength(1);
      expect(family[0]).toMatchObject({ id: issued.principal.sessionId, revoked_at: null });
      expect((family[0]!.idle_expires_at as Date).getTime()).toBeLessThanOrEqual(before.absolute_expires_at.getTime());
    },
    CONCURRENCY_TIMEOUT_MS,
  );

  // -------------------------------------------------------------------------
  // 3.3 Atomicidade da rotação (falha real no INSERT da sucessora)
  // -------------------------------------------------------------------------

  it("falha no INSERT da sucessora (token_hash já existente): a instrução inteira é desfeita", async () => {
    const { issued } = await newSession();
    const other = await newSession();
    const collidingHash = hashSessionToken(other.issued.token.reveal());
    const familyBefore = await familySnapshot(issued.principal.familyId);
    const otherBefore = await familySnapshot(other.issued.principal.familyId);
    const totalBefore = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.sessions")).rows[0]!.n;

    await withClients(1, async ([client]) => {
      await expect(
        rotateSessionRow(asSessionDb(client!), issued.principal.sessionId, collidingHash, IDLE_MS),
      ).rejects.toMatchObject({ code: "23505", constraint: "sessions_token_hash_key" });
    });

    // A revogação da anterior (UPDATE da CTE) foi desfeita junto: mesma versão física, ainda ativa.
    expect(await familySnapshot(issued.principal.familyId)).toEqual(familyBefore);
    expect(familyBefore[0]).toMatchObject({ revoked_at: null, revoked_reason: null });
    expect(await familySnapshot(other.issued.principal.familyId)).toEqual(otherBefore);
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.sessions")).rows[0]!.n).toBe(totalBefore);
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toMatchObject({ ok: true });
  });

  // -------------------------------------------------------------------------
  // 4. CHECKs reais de iam.sessions e tipos bytea / interval
  // -------------------------------------------------------------------------

  it("CHECKs, UNIQUE e NOT NULL de iam.sessions recusam dados inválidos (tudo revertido ao final)", async () => {
    await withClients(1, async ([client]) => {
      const accountId = randomUUID();
      const violation = async (sql: string, params: unknown[], code: string, constraint?: string) => {
        await client!.query("SAVEPOINT caso");
        const error = await client!.query(sql, params).then(
          () => null,
          (caught: unknown) => caught as { code?: string; constraint?: string },
        );
        await client!.query("ROLLBACK TO SAVEPOINT caso");
        expect(error, sql).not.toBeNull();
        expect(error!.code, sql).toBe(code);
        if (constraint) expect(error!.constraint, sql).toBe(constraint);
      };
      /** INSERT com valores válidos por padrão; `overrides` troca expressões SQL de colunas específicas. */
      const insert = (overrides: Record<string, string> = {}) => {
        const values: Record<string, string> = {
          account_id: "$1",
          token_hash: "$2",
          principal_type: "'TENANT_MEMBER'",
          created_at: "now()",
          idle_expires_at: "now() + interval '30 minutes'",
          absolute_expires_at: "now() + interval '12 hours'",
          ...overrides,
        };
        return `INSERT INTO iam.sessions (${Object.keys(values).join(", ")}) VALUES (${Object.values(values).join(", ")})`;
      };
      const hash = () => randomBytes(32);

      await client!.query("BEGIN");
      try {
        await client!.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [accountId, `check-${accountId.slice(0, 8)}@exemplo.test`]);
        const existing = hash();
        await client!.query(insert(), [accountId, existing]);

        await violation(insert(), [accountId, existing], "23505", "sessions_token_hash_key");
        await violation(insert(), [accountId, randomBytes(31)], "23514", "sessions_token_hash_length_check");
        await violation(insert(), [accountId, randomBytes(33)], "23514", "sessions_token_hash_length_check");
        await violation(insert({ principal_type: "'ROOT'" }), [accountId, hash()], "23514", "sessions_principal_type_check");
        await violation(
          insert({ principal_type: "'CUSTOMER'", active_tenant_id: "gen_random_uuid()" }),
          [accountId, hash()],
          "23514",
          "sessions_tenant_principal_check",
        );
        // Prazo absoluto precisa ser posterior à criação.
        await violation(insert({ absolute_expires_at: "now()", idle_expires_at: "now()" }), [accountId, hash()], "23514", "sessions_expiry_order_check");
        // Inatividade não pode passar do prazo absoluto.
        await violation(
          insert({ idle_expires_at: "now() + interval '13 hours'" }),
          [accountId, hash()],
          "23514",
          "sessions_expiry_order_check",
        );
        // revoked_at e revoked_reason andam juntos.
        await violation(insert({ revoked_at: "now()" }), [accountId, hash()], "23514", "sessions_revocation_pair_check");
        await violation(insert({ revoked_reason: "'logout'" }), [accountId, hash()], "23514", "sessions_revocation_pair_check");
        await violation(
          insert({ revoked_at: "now()", revoked_reason: "'expirada'" }),
          [accountId, hash()],
          "23514",
          "sessions_revoked_reason_check",
        );
        await violation(insert({ user_agent_hash: "$3" }), [accountId, hash(), randomBytes(16)], "23514", "sessions_user_agent_hash_length_check");
        await violation(insert({ ip_hash: "$3" }), [accountId, hash(), randomBytes(64)], "23514", "sessions_ip_hash_length_check");
        await violation(insert({ family_id: "NULL" }), [accountId, hash()], "23502");

        // Aceitos: 'token_reuse' (motivo ampliado pela migration de família) e hashes opcionais de 32 bytes.
        await client!.query(insert({ revoked_at: "now()", revoked_reason: "'token_reuse'" }), [accountId, hash()]);
        await client!.query(insert({ user_agent_hash: "$3", ip_hash: "$4" }), [accountId, hash(), hash(), hash()]);
      } finally {
        await client!.query("ROLLBACK");
      }
    });
    const leftover = await db.query("SELECT 1 FROM iam.accounts WHERE email LIKE 'check-%@exemplo.test'");
    expect(leftover.rows).toHaveLength(0);
  });

  it("bytea: bytes arbitrários (inclusive 0x00 e 0xff) e o SHA-256 do serviço chegam intactos", async () => {
    const raw = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 37 + 255) % 256));
    expect(raw.includes(0x00) || raw.includes(0xff)).toBe(true);
    await withClients(1, async ([client]) => {
      const echo = await client!.query<{ value: Buffer; type: string; size: number; hex: string }>(
        "SELECT $1::bytea AS value, pg_typeof($1::bytea)::text AS type, octet_length($1::bytea) AS size, encode($1::bytea, 'hex') AS hex",
        [raw],
      );
      expect(Buffer.isBuffer(echo.rows[0]!.value)).toBe(true);
      expect(echo.rows[0]!.value.equals(raw)).toBe(true);
      expect(echo.rows[0]).toMatchObject({ type: "bytea", size: 32, hex: raw.toString("hex") });
    });

    const { issued } = await newSession();
    const stored = await db.query<{ type: string; matches: boolean }>(
      "SELECT pg_typeof(token_hash)::text AS type, token_hash = $2::bytea AS matches FROM iam.sessions WHERE id = $1",
      [issued.principal.sessionId, hashSessionToken(issued.token.reveal())],
    );
    expect(stored.rows[0]).toEqual({ type: "bytea", matches: true });
  });

  it("interval: milissegundos viram intervalos exatos no PostgreSQL (mesma expressão do repositório)", async () => {
    const MS = "($1::double precision * interval '1 millisecond')";
    for (const [ms, literal] of [
      [1, "1 millisecond"],
      [TOUCH_MS, "5 minutes"],
      [IDLE_MS, "30 minutes"],
      [sessionConfig.products.vistoria.absoluteTimeoutMs, "12 hours"],
    ] as const) {
      // EXTRACT devolve numeric (PG 14+): comparação numérica exata, com o valor esperado em $2.
      const result = await db.query<{ equal: boolean; exact: boolean; type: string }>(
        `SELECT ${MS} = interval '${literal}' AS equal,
                (EXTRACT(EPOCH FROM ${MS}) * 1000) = $2::numeric AS exact,
                pg_typeof(${MS})::text AS type`,
        [ms, ms],
      );
      expect(result.rows[0], `${ms}`).toEqual({ equal: true, exact: true, type: "interval" });
    }

    // Prazos gravados pela criação: diferença exata em relação a created_at (mesmo now() da instrução).
    const { issued } = await newSession();
    const spans = await db.query<{ idle: boolean; absolute: boolean }>(
      `SELECT (EXTRACT(EPOCH FROM idle_expires_at - created_at) * 1000) = $2::numeric AS idle,
              (EXTRACT(EPOCH FROM absolute_expires_at - created_at) * 1000) = $3::numeric AS absolute
         FROM iam.sessions WHERE id = $1`,
      [issued.principal.sessionId, IDLE_MS, sessionConfig.products.vistoria.absoluteTimeoutMs],
    );
    expect(spans.rows[0]).toEqual({ idle: true, absolute: true });
  });
});

/**
 * Down da migration add-session-family (B6) num banco temporário PRÓPRIO.
 * Roda sobre as migrations ATÉ add-session-family (P1.3.4B): com o diretório
 * completo, `down --count 1` reverteria a migration mais recente do repositório.
 */
describe.skipIf(resolution.status === "absent")("rollback de add-session-family no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let config: DatabaseConfig;
  let db: Database;
  let subset: MigrationSubset;

  beforeAll(async () => {
    subset = await migrationsUpTo("add-session-family");
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "fam");
    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config, direction: "up", logger, dir: subset.dir });
    db = createPostgresDatabase(config, { logger });
  });

  afterAll(async () => {
    try {
      await db?.close();
    } finally {
      try {
        await temp?.drop();
      } finally {
        await subset?.remove();
      }
    }
  });

  const structure = async () => {
    const column = await db.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'iam' AND table_name = 'sessions' AND column_name = 'family_id'",
    );
    const index = await db.query("SELECT 1 FROM pg_indexes WHERE schemaname = 'iam' AND indexname = 'sessions_family_active_idx'");
    const check = await db.query<{ definition: string }>(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'sessions_revoked_reason_check'",
    );
    const history = await db.query("SELECT 1 FROM public.pgmigrations WHERE name LIKE '%_add-session-family'");
    return {
      column: column.rows.length === 1,
      index: index.rows.length === 1,
      checkHasTokenReuse: check.rows[0]!.definition.includes("token_reuse"),
      applied: history.rows.length === 1,
    };
  };

  async function insertSession(reason: string | null) {
    const accountId = randomUUID();
    await db.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [accountId, `fam-${accountId.slice(0, 8)}@exemplo.test`]);
    const id = randomUUID();
    await db.query(
      `INSERT INTO iam.sessions (id, account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, revoked_at, revoked_reason)
       VALUES ($1, $2, $3, 'TENANT_MEMBER', now() + interval '30 minutes', now() + interval '12 hours',
               CASE WHEN $4::text IS NULL THEN NULL ELSE now() END, $4::text)`,
      [id, accountId, randomBytes(32), reason],
    );
    return id;
  }

  it("com 'token_reuse': rollback interrompido com mensagem clara e NADA alterado", async () => {
    const id = await insertSession("token_reuse");
    await expect(runMigrations({ config, direction: "down", count: 1, logger, dir: subset.dir })).rejects.toThrow(
      /Rollback de add-session-family interrompido: .*token_reuse\. Decisão manual necessária/,
    );
    expect(await structure()).toEqual({ column: true, index: true, checkHasTokenReuse: true, applied: true });
    const row = await db.query<{ revoked_reason: string }>("SELECT revoked_reason FROM iam.sessions WHERE id = $1", [id]);
    expect(row.rows[0]!.revoked_reason).toBe("token_reuse");
  });

  it("sem 'token_reuse': rollback normal; Up de novo dá família própria a cada sessão existente", async () => {
    // Decisão manual simulada no banco TEMPORÁRIO (dados sintéticos): o motivo deixa de ser token_reuse.
    await db.query("UPDATE iam.sessions SET revoked_reason = 'admin' WHERE revoked_reason = 'token_reuse'");
    await runMigrations({ config, direction: "down", count: 1, logger, dir: subset.dir });
    expect(await structure()).toEqual({ column: false, index: false, checkHasTokenReuse: false, applied: false });

    await insertSession(null);
    await insertSession(null);
    await runMigrations({ config, direction: "up", logger, dir: subset.dir });
    expect(await structure()).toEqual({ column: true, index: true, checkHasTokenReuse: true, applied: true });
    const families = await db.query<{ total: number; families: number }>(
      "SELECT count(*)::int AS total, count(DISTINCT family_id)::int AS families FROM iam.sessions",
    );
    expect(families.rows[0]!.total).toBeGreaterThanOrEqual(3);
    expect(families.rows[0]!.families).toBe(families.rows[0]!.total);
  });
});
