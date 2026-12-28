import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { loadConfig, type MfaConfig } from "../../../server/src/config/env.ts";
import { Secret } from "../../../server/src/config/secret.ts";
import { createPostgresDatabase, type Database } from "../../../server/src/infra/database/postgres.ts";
import { REMOTE_TARGET_CHECK_SQL, type RemoteMigrationClient } from "../../../server/src/infra/database/remote-migrations.ts";
import { createAttemptKeys } from "../../../server/src/modules/auth/login/attempt-keys.ts";
import { createLoginService } from "../../../server/src/modules/auth/login/login-service.ts";
import { decodeBase32 } from "../../../server/src/modules/auth/mfa/base32.ts";
import { createBootstrapEnrollmentService } from "../../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-service.ts";
import { createMfaLoginService } from "../../../server/src/modules/auth/mfa/mfa-login-service.ts";
import { totpAt } from "../../../server/src/modules/auth/mfa/totp.ts";
import { createPasswordHasher } from "../../../server/src/modules/auth/password/password-hasher.ts";
import { runRemoteAdmin } from "../../../server/src/modules/platform-admin/remote-admin.ts";
import { fakeTerminal } from "./fake-terminal.ts";
import { fakeMfaKey, fakeMfaKeyEntry, fakeMfaKeyRing } from "./mfa-keys.ts";
import { migrationsLogger, RUNTIME_GROUP, type SessionDbHarness } from "./session-db.ts";
import { TEST_CA } from "./test-ca.ts";

/**
 * Administração remota no PostgreSQL real, só em banco TEMPORÁRIO. O fluxo é o de production; duas coisas são substituídas,
 * porque dependem do servidor de production: a conexão com TLS e a resposta da verificação de destino e papel. Essas
 * recusas são cobertas em remote-admin.test.ts. O primeiro acesso e o login usam os serviços da API com o papel dela.
 */

export const ADMIN_TARGET = { host: "db.torres.exemplo.test", database: "torres_prod" };
export const ACCOUNT_PASSWORD = "Senha-Conta-Ficticia-1";
const APPROVED = {
  database_matches: true, role_matches: true, owns_database: true, admin_attributes: false, admin_membership: false, groups_found: 4, unsafe_group: false, can_set_laudo_verifier: true,
};
const IP = "203.0.113.88";
const WINDOW_MS = 15 * 60_000;
const HMAC_KEY = fakeMfaKey(103);
const KEYS: MfaConfig = { encryptionKeys: fakeMfaKeyRing(1, [1, 31]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 41]) };

export interface RunOptions {
  before?: (sql: string, values?: unknown[]) => Promise<void> | void;
  env?: Record<string, string | undefined>;
}

export function openRemoteAdminHarness(h: SessionDbHarness) {
  const root = mkdtempSync(path.join(tmpdir(), "torres-admin-int-"));
  writeFileSync(path.join(root, "ca.pem"), TEST_CA);
  const env: Record<string, string | undefined> = {
    NODE_ENV: "production",
    MIGRATION_DATABASE_URL: `postgresql://torres_owner:senha-ficticia@${ADMIN_TARGET.host}:5432/${ADMIN_TARGET.database}`,
    MIGRATION_DATABASE_TLS: "verify",
    MIGRATION_DATABASE_TLS_CA_FILE: path.join(root, "ca.pem"),
    MIGRATION_EXPECTED_HOST: ADMIN_TARGET.host,
    MIGRATION_EXPECTED_PORT: "5432",
    MIGRATION_EXPECTED_DATABASE: ADMIN_TARGET.database,
    MFA_ENCRYPTION_KEYS: fakeMfaKeyEntry(1, 31),
    MFA_ENCRYPTION_KEY_VERSION: "1",
    AUTH_RATE_LIMIT_HMAC_KEY: HMAC_KEY.toString("base64url"),
  };
  const runtimeConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: `${h.temp.url}?options=${encodeURIComponent(`-c role=${RUNTIME_GROUP}`)}`, DATABASE_TLS: "disable" });
  const runtimeDb: Database = createPostgresDatabase(runtimeConfig.database!, { logger: migrationsLogger });
  const hasher = createPasswordHasher({ config: h.config.passwordHashing });
  const attemptKeys = createAttemptKeys(new Secret(HMAC_KEY));
  const loginLimits = { emailMax: 1_000, ipMax: 100_000, windowMs: WINDOW_MS };
  const limits = { accountMax: 5, ipMax: 100_000, windowMs: WINDOW_MS };
  const mfa = createMfaLoginService({ db: runtimeDb, keys: KEYS, attemptKeys, sessionConfig: h.config.session, limits });
  const login = createLoginService({ db: runtimeDb, hasher, keys: attemptKeys, sessionConfig: h.config.session, limits: loginLimits, environment: "production", mfa });
  const enrollment = createBootstrapEnrollmentService({ db: runtimeDb, hasher, keys: KEYS, attemptKeys, loginLimits, limits });

  const codeAt = async (secret: Buffer, steps = 0) =>
    totpAt(secret, Number((await h.owner.query<{ ms: number }>("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms")).rows[0]!.ms) + steps * 30_000);

  return {
    env,
    hasher,
    attemptKeys,
    codeAt,
    /** Código que não vale em nenhum passo próximo. */
    async wrongCode(secret: Buffer) {
      const near = await Promise.all([-2, -1, 0, 1, 2].map((step) => codeAt(secret, step)));
      return ["000000", "111111", "222222", "333333", "444444", "555555"].find((code) => !near.includes(code))!;
    },
    /**
     * Libera de novo o passo TOTP da conta, para não esperar 30 s entre operações. O passo só avança: o dono desliga os
     * gatilhos durante o ajuste, só no banco temporário.
     */
    async rewindTotp(accountId: string) {
      await h.owner.query("ALTER TABLE iam.mfa_totp_factors DISABLE TRIGGER USER");
      try {
        await h.owner.query("UPDATE iam.mfa_totp_factors SET last_used_step = 1 WHERE account_id = $1 AND status = 'active'", [accountId]);
      } finally {
        await h.owner.query("ALTER TABLE iam.mfa_totp_factors ENABLE TRIGGER USER");
      }
    },
    async run(argv: readonly string[], answers: readonly string[], options: RunOptions = {}) {
      const screen = fakeTerminal(answers);
      let error: unknown;
      await runRemoteAdmin({
        argv,
        env: options.env ?? env,
        input: screen.input,
        output: screen.output,
        createClient: (config) => {
          const real = new pg.Client({ ...h.temp.clientConfig, statement_timeout: Number(config.statement_timeout), lock_timeout: 5_000 });
          return {
            connect: () => real.connect(),
            end: () => real.end(),
            on: (event: "error", listener: (error: Error) => void) => real.on(event, listener),
            query: async (sql: string, values?: unknown[]) => {
              await options.before?.(sql, values);
              return sql === REMOTE_TARGET_CHECK_SQL ? { rows: [APPROVED] } : real.query(sql, values);
            },
          } satisfies RemoteMigrationClient;
        },
      }).catch((e: unknown) => (error = e));
      const text = screen.text();
      return { error: error as Error | undefined, text, left: screen.left, code: /Código: (\S+)/.exec(text)?.[1] };
    },
    /** Primeiro acesso pela API: devolve o segredo do autenticador e os códigos de recuperação. */
    async enroll(email: string, bootstrapCode: string, password = ACCOUNT_PASSWORD) {
      const started = await enrollment.start({ email, password, bootstrapCode, ip: IP, userAgent: "Teste/1.0" });
      if (!started.ok) return { ok: false as const, result: started };
      const secret = decodeBase32(started.manualEntryKey.reveal());
      const confirmed = await enrollment.confirm({ token: started.challenge.token.reveal(), code: await codeAt(secret), ip: IP });
      if (!confirmed.ok) return { ok: false as const, result: confirmed };
      return { ok: true as const, secret, recoveryCodes: confirmed.recoveryCodes.reveal() };
    },
    login: (email: string, password = ACCOUNT_PASSWORD) => login.login({ product: "vistoria", email, password, ip: IP, userAgent: "Teste/1.0", previousToken: null }),
    verifyTotp: (token: string, code: string) => mfa.verify({ product: "vistoria", token, proof: { type: "totp", code }, ip: IP, previousToken: null }),
    verifyRecovery: (token: string, code: string) => mfa.verify({ product: "vistoria", token, proof: { type: "recovery_code", code }, ip: IP, previousToken: null }),
    /** Sessão qualquer da conta, para comprovar o encerramento. */
    openSession: (accountId: string) =>
      h.owner.query(
        "INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at) VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours')",
        [accountId, randomBytes(32)],
      ),
    async close() {
      rmSync(root, { recursive: true, force: true });
      await runtimeDb.close();
    },
  };
}
export type RemoteAdminHarness = ReturnType<typeof openRemoteAdminHarness>;
