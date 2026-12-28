import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { loadConfig, type ApiConfig } from "../../../server/src/config/env.ts";
import { runMigrations } from "../../../server/src/infra/database/migrations.ts";
import { createTemporaryDatabase, requireTestTarget, type TemporaryDatabase, type TestDatabaseResolution, type TempDatabasePrefix } from "./test-database.ts";

/**
 * Apoio das suítes de banco da P1.5.2.5 (elevação MFA e sessões): banco TEMPORÁRIO com todas as migrations,
 * conexão do dono (papel de teste) e conexões com o PAPEL DE EXECUÇÃO (`-c role=torres_runtime`).
 *
 * Os cenários (contas, sessões, fator TOTP ativo) são preparados pelo DONO, direto no banco, respeitando os
 * gatilhos existentes: estas suítes provam regras do banco, não a criptografia do MFA (coberta em
 * mfa-service.integration.test.ts).
 */

export const RUNTIME_GROUP = "torres_runtime";
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

export interface SessionDbHarness {
  temp: TemporaryDatabase;
  config: ApiConfig;
  owner: pg.Client;
  /** Conexões independentes com o papel de execução (concorrência entre duas sessões). */
  runtime: pg.Client;
  runtime2: pg.Client;
  close(): Promise<void>;
}

/** `migrationsDir`: conjunto parcial (migration-subset.ts), para testes de `down`; padrão: todas do repositório. */
export async function openSessionDbHarness(
  resolution: TestDatabaseResolution,
  prefix: TempDatabasePrefix,
  options: { migrationsDir?: string } = {},
): Promise<SessionDbHarness> {
  const temp = await createTemporaryDatabase(requireTestTarget(resolution), prefix);
  const owner = new pg.Client(temp.clientConfig);
  await owner.connect();
  const clients: pg.Client[] = [owner];
  const close = async () => {
    try {
      await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
    } finally {
      await temp.drop();
    }
  };
  try {
    const group = await owner.query<{ rolcanlogin: boolean; can_set: boolean }>(
      "SELECT r.rolcanlogin, pg_has_role(current_user, r.oid, 'SET') AS can_set FROM pg_roles r WHERE r.rolname = $1",
      [RUNTIME_GROUP],
    );
    if (group.rows.length === 0 || group.rows[0]!.rolcanlogin || !group.rows[0]!.can_set) {
      throw new Error("Pré-condição P1.5.1: torres_runtime (NOLOGIN) e SET do papel de teste para ele (docs/backend-database-roles.md).");
    }
    const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
    await runMigrations({ config: config.database, direction: "up", logger: silent, ...(options.migrationsDir ? { dir: options.migrationsDir } : {}) });
    const runtimeClient = async () => {
      const client = new pg.Client({ ...temp.clientConfig, options: `-c role=${RUNTIME_GROUP}` });
      await client.connect();
      clients.push(client);
      const role = await client.query<{ current_user: string }>("SELECT current_user");
      if (role.rows[0]!.current_user !== RUNTIME_GROUP) throw new Error("A conexão de execução não assumiu torres_runtime.");
      return client;
    };
    return { temp, config, owner, runtime: await runtimeClient(), runtime2: await runtimeClient(), close };
  } catch (error) {
    await close();
    throw error;
  }
}

export const migrationsLogger = silent;

/** SQLSTATE de uma instrução (ou "ok"). */
export async function sqlState(client: pg.Client, text: string, values: unknown[] = []): Promise<string> {
  try {
    await client.query(text, values);
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? "erro";
  }
}

/** Espera até `count` conexões deste banco aguardarem uma TRAVA (prova de que a corrida aconteceu). */
export async function waitForLockWaiters(owner: pg.Client, count: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const result = await owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (result.rows[0]!.n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("A operação concorrente não ficou bloqueada numa trava: a corrida não foi exercitada.");
}

let sequence = 0;

/** Conta ativa (opcionalmente com fator TOTP ATIVO, preparado pelo dono pelos caminhos que o gatilho aceita). */
export async function newAccount(owner: pg.Client, options: { factor?: "active" | "pending" | "disabled" | "none"; tag: string }): Promise<string> {
  sequence++;
  const accountId = randomUUID();
  await owner.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [accountId, `${options.tag}-${Date.now()}-${sequence}@exemplo.test`]);
  const factor = options.factor ?? "active";
  if (factor !== "none") {
    const id = (
      await owner.query<{ id: string }>(
        "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 1) RETURNING id",
        [accountId, randomBytes(48), randomBytes(12)],
      )
    ).rows[0]!.id;
    if (factor === "active" || factor === "disabled") {
      await owner.query("UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 1 WHERE id = $1", [id]);
    }
    if (factor === "disabled") await owner.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [id]);
  }
  return accountId;
}

/**
 * Recua o prazo dos desafios em 3 dias, para o DELETE direto passar do mínimo de 48 horas do banco. Só no banco temporário:
 * o dono desliga os gatilhos durante o ajuste, porque o prazo de um desafio é imutável.
 */
export async function ageChallenges(owner: pg.Client, ids: readonly string[]): Promise<void> {
  await owner.query("ALTER TABLE iam.mfa_challenges DISABLE TRIGGER USER");
  try {
    await owner.query("UPDATE iam.mfa_challenges SET created_at = created_at - interval '3 days', expires_at = expires_at - interval '3 days', consumed_at = consumed_at - interval '3 days' WHERE id = ANY ($1::uuid[])", [ids]);
  } finally {
    await owner.query("ALTER TABLE iam.mfa_challenges ENABLE TRIGGER USER");
  }
}

/** Outra conexão do dono. Desativar um fator ATIVO é só dele: a API recebe 42501. */
export async function withOwnerClient<T>(h: Pick<SessionDbHarness, "temp">, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(h.temp.clientConfig);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Sessão da conta (sem empresa), válida por padrão. Sem rótulo, não cita client_label (funciona antes da migration C). */
export async function newSession(owner: pg.Client, accountId: string, options: { clientLabel?: string | null } = {}): Promise<string> {
  const withLabel = options.clientLabel !== undefined;
  return (
    await owner.query<{ id: string }>(
      `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at${withLabel ? ", client_label" : ""})
       VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours'${withLabel ? ", $3" : ""}) RETURNING id`,
      withLabel ? [accountId, randomBytes(32), options.clientLabel] : [accountId, randomBytes(32)],
    )
  ).rows[0]!.id;
}
