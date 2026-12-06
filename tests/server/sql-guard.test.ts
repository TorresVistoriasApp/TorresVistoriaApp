import { describe, expect, it } from "vitest";
import { inspectStatement, inspectTransactionStatement, neutralizeSql } from "../../server/src/infra/database/sql-guard.ts";
import {
  CREATE_SESSION_SQL,
  FIND_ACTIVE_SESSION_SQL,
  FIND_SESSION_BY_HASH_SQL,
  REVOKE_ACCOUNT_SESSIONS_SQL,
  REVOKE_FAMILY_SQL,
  REVOKE_SESSION_SQL,
  ROTATE_SESSION_SQL,
  TOUCH_SESSION_SQL,
} from "../../server/src/modules/auth/session/session-repository.ts";

/**
 * P1.3.4C.1 — inspeção do SQL de `tx.query` (sem banco). Cada caso diz o que
 * deve acontecer: `null` = pode ir ao banco; senão, o motivo da recusa.
 */

const ok = (text: string) => expect(inspectTransactionStatement(text), JSON.stringify(text)).toBeNull();
const rejected = (text: string, reason: string) =>
  expect(inspectTransactionStatement(text), JSON.stringify(text)).toBe(reason);

describe("múltiplas instruções", () => {
  it.each([
    "SELECT 1; COMMIT",
    "SELECT 1;COMMIT",
    "SELECT 1 ;\n\n  COMMIT",
    "SELECT 1; /* comentário */ COMMIT",
    "SELECT 1; -- comentário\nROLLBACK",
    "SELECT 1 /* a */ ; /* b */ SELECT 2",
    "INSERT INTO t VALUES (1); DELETE FROM t",
    "SELECT 1;;",
    "SELECT 1; ;",
    "SELECT ';' ; SELECT 2",
    'SELECT ";" ; SELECT 2',
    "SELECT $$;$$; SELECT 2",
    "SELECT 1; SET search_path = x",
    "SELECT 1; SELECT set_config('app.account_id', 'x', false)",
  ])("recusa %j", (text) => rejected(text, "MULTIPLE_STATEMENTS"));

  it.each([
    "SELECT 1;",
    "SELECT 1 ;   ",
    "SELECT 1; -- comentário final",
    "SELECT 1; /* comentário final */",
    "SELECT 1;\n",
  ])("aceita um único ; final: %j", ok);

  it.each([
    "SELECT 'a;b'",
    "SELECT 'it''s; ok'",
    "SELECT E'a\\';b'",
    'SELECT "col;umn" FROM t',
    'SELECT "a""b;c" FROM t',
    "SELECT $$a;b$$",
    "SELECT $tag$ ; $$ ; $tag$",
    "SELECT 1 -- ; comentário de linha",
    "SELECT 1 /* ; */",
    "SELECT 1 /* externo /* aninhado ; */ ainda comentário ; */",
    "SELECT U&'d\\0061t\\+000061;'",
    "SELECT B'1010', X'1F'",
  ])("; dentro de string, identificador ou comentário não separa: %j", ok);
});

describe("texto malformado ou vazio: recusado (falha fechada)", () => {
  it.each([
    "",
    "   ",
    ";",
    "-- só comentário",
    "/* só comentário */ ;",
    "SELECT 'sem fim",
    "SELECT 'sem fim; COMMIT",
    'SELECT "sem fim',
    "SELECT $$sem fim",
    "SELECT $x$sem fim$y$",
    "SELECT 1 /* sem fim",
    "SELECT 1 /* /* aninhado */ sem fim",
    "SELECT E'escape no fim\\'",
  ])("%j", (text) => rejected(text, "MALFORMED"));
});

describe("controle de transação", () => {
  it.each([
    "BEGIN",
    "begin isolation level serializable",
    "START TRANSACTION",
    "COMMIT",
    "commit;",
    "END",
    "ROLLBACK",
    "ROLLBACK TO SAVEPOINT s1",
    "ABORT",
    "SAVEPOINT s1",
    "RELEASE SAVEPOINT s1",
    "  -- comentário\n /* outro */ COMMIT",
    "/* a /* b */ c */ ROLLBACK",
    "(COMMIT)",
  ])("recusa %j", (text) => rejected(text, "CONTROL"));
});

describe("estado de sessão", () => {
  it.each([
    "SET search_path = public",
    "set role postgres",
    "SET SESSION AUTHORIZATION DEFAULT",
    "SET LOCAL statement_timeout = 0",
    "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
    "SET CONSTRAINTS ALL IMMEDIATE",
    "/* x */ SET app.account_id = '1'",
    "RESET ALL",
    "RESET search_path",
    "DISCARD ALL",
    "DISCARD TEMP",
    "PREPARE consulta AS SELECT 1",
    "PREPARE TRANSACTION 'x'",
    "DEALLOCATE ALL",
    "LISTEN canal",
    "UNLISTEN *",
    "LOAD 'biblioteca'",
    "DO $$ BEGIN PERFORM set_config('x', 'y', false); END $$",
    "CREATE TEMP TABLE t (id int)",
    "CREATE TEMPORARY TABLE t (id int)",
    "create global temporary table t (id int)",
    "CREATE LOCAL TEMP SEQUENCE s",
    "CREATE OR REPLACE TEMP VIEW v AS SELECT 1",
    "DECLARE c CURSOR WITH HOLD FOR SELECT 1",
    "SELECT * INTO TEMP t FROM x",
    "SELECT * INTO TEMPORARY TABLE t FROM x",
    "WITH a AS (SELECT 1) SELECT * INTO TEMP t FROM a",
    "SELECT pg_advisory_lock(1)",
    "SELECT pg_try_advisory_lock(1)",
    "SELECT pg_advisory_lock_shared(1)",
    "SELECT pg_try_advisory_lock_shared(1, 2)",
    // set_config: só `true` LITERAL como terceiro argumento é aceito.
    "SELECT set_config('app.account_id', $1, false)",
    "SELECT set_config('app.account_id', $1, $2)",
    "SELECT set_config('app.account_id', $1, 'true')",
    "SELECT set_config('app.account_id', $1)",
    "SELECT set_config('search_path', 'x', FALSE)",
    "SELECT pg_catalog.set_config('app.account_id', $1, false)",
    'SELECT "set_config"(\'app.account_id\', $1, false)',
    "SELECT SET_CONFIG ( 'app.account_id' , $1 , false )",
    "SELECT set_config('app.account_id', $1, true), set_config('app.tenant_id', $2, false)",
    "SELECT set_config('app.account_id', $1, (true))",
    "SELECT set_config('app.account_id', $1, NOT false)",
    "SELECT x FROM t WHERE set_config('a', 'b', false) IS NOT NULL",
  ])("recusa %j", (text) => rejected(text, "SESSION_STATE"));
});

describe("consultas normais e set_config(..., true) continuam permitidos", () => {
  it.each([
    "SELECT set_config('app.account_id', $1, true)",
    "SELECT set_config('app.tenant_id', $1, true)",
    "SELECT set_config('app.account_id', $1, TRUE);",
    "select set_config('app.account_id', $1, true), set_config('app.tenant_id', $2, true)",
    "SELECT set_config('app.account_id', $1::text, true)",
    "SELECT set_config('app.account_id', coalesce($1, ''), true)",
    "SELECT current_setting('app.account_id', true)",
    "SELECT pg_advisory_xact_lock(1)",
    "SELECT pg_try_advisory_xact_lock(1)",
    "SELECT * FROM iam.sessions WHERE token_hash = $1 FOR UPDATE",
    "UPDATE iam.sessions SET last_seen_at = now() WHERE id = $1",
    "UPDATE t SET note = 'SET x; COMMIT' WHERE id = 1",
    "INSERT INTO t (begin_at, \"end\") VALUES (now(), now()) RETURNING id",
    "INSERT INTO temp_log (id) VALUES (1)",
    "DELETE FROM t WHERE id = $1",
    "WITH old AS (UPDATE t SET x = 1 RETURNING *) INSERT INTO h SELECT * FROM old",
    "SELECT 'COMMIT', 'SET search_path', 'DO'",
    "SELECT \"commit\" FROM t",
    "LOCK TABLE iam.sessions IN SHARE ROW EXCLUSIVE MODE",
    "DECLARE c CURSOR FOR SELECT 1",
    "SELECT $1::int + $2::int",
    "SELECT a$b FROM t",
    "SELECT 1 FROM t WHERE x = $1 AND y <> $2",
    "\n  -- comentário inicial\n  SELECT 1",
    "(SELECT 1) UNION (SELECT 2)",
    "SELECT 1 - -1",
    "SELECT 4 / 2",
    "SELECT '\\' AS barra",
  ])("aceita %j", ok);
});

describe("neutralizeSql", () => {
  it("troca strings por '', comentários por espaço e preserva o resto", () => {
    expect(neutralizeSql("SELECT 'a;b' /* c */ -- d\nFROM t")).toBe("SELECT ''    FROM t");
    expect(neutralizeSql("SELECT $q$x$q$, $1")).toBe("SELECT '', $1");
    expect(neutralizeSql('SELECT "Nome Composto", "set_config"')).toBe('SELECT "q",  set_config ');
  });

  it("$1 e identificadores com $ não iniciam string com cifrão", () => {
    expect(neutralizeSql("SELECT $1, $2 FROM a$b")).toBe("SELECT $1, $2 FROM a$b");
  });
});

describe("set_config dentro da transação: só app.account_id e app.tenant_id (P1.3.4C.2)", () => {
  it.each([
    "SELECT set_config('app.account_id', $1, true)",
    "SELECT set_config('app.tenant_id', $1, true)",
    "SELECT set_config( 'app.account_id' , $1 , TRUE )",
    "SELECT pg_catalog.set_config('app.tenant_id', $1, true)",
    "SELECT set_config('app.account_id', $1, true), set_config('app.tenant_id', $2, true)",
    "SELECT 'texto antes', set_config('app.tenant_id', $1, true)",
    "SELECT set_config(/* nome */ 'app.account_id', $1, true)",
    "SELECT set_config('app.account_id', 'valor; com '' aspas', true)",
  ])("aceita %j", (text) => expect(inspectStatement(text, "transaction"), text).toBeNull());

  it.each([
    // Outros nomes, inclusive parâmetros sensíveis do servidor.
    "SELECT set_config('role', $1, true)",
    "SELECT set_config('search_path', 'public', true)",
    "SELECT set_config('session_authorization', $1, true)",
    "SELECT set_config('statement_timeout', '0', true)",
    "SELECT set_config('app.outro', $1, true)",
    "SELECT set_config('app.account_id_x', $1, true)",
    "SELECT set_config('APP.ACCOUNT_ID', $1, true)",
    "SELECT set_config(' app.account_id', $1, true)",
    "SELECT set_config('', $1, true)",
    // Nome dinâmico ou por expressão.
    "SELECT set_config($1, $2, true)",
    "SELECT set_config('app.' || 'account_id', $1, true)",
    "SELECT set_config('app.' 'account_id', $1, true)",
    "SELECT set_config('app.account_id'::text, $1, true)",
    "SELECT set_config(lower('APP.ACCOUNT_ID'), $1, true)",
    "SELECT set_config(E'app.account_id', $1, true)",
    "SELECT set_config(U&'app.account_id', $1, true)",
    "SELECT set_config($$app.account_id$$, $1, true)",
    "SELECT set_config(\"app.account_id\", $1, true)",
    "SELECT set_config(name, $1, true) FROM t",
    // Um permitido não libera outro proibido na mesma instrução.
    "SELECT set_config('app.account_id', $1, true), set_config('role', $2, true)",
    "SELECT pg_catalog.set_config('search_path', $1, true)",
    // Escopo e aridade continuam exigidos.
    "SELECT set_config('app.account_id', $1, false)",
    "SELECT set_config('app.tenant_id', $1)",
    "SELECT set_config('app.tenant_id', $1, true, 1)",
  ])("recusa %j", (text) => expect(inspectStatement(text, "transaction"), text).toBe("SESSION_STATE"));
});

describe("escopo pool (db.query) — P1.3.4C.2", () => {
  const pool = (text: string) => inspectStatement(text, "pool");

  it.each([
    "SELECT set_config('app.account_id', $1, true)",
    "SELECT set_config('app.tenant_id', $1, true)",
    "SELECT pg_catalog.set_config('app.account_id', $1, true)",
    "SELECT set_config('search_path', 'x', false)",
    "SELECT x FROM t WHERE set_config('app.account_id', 'a', true) IS NOT NULL",
  ])("set_config sempre recusado: %j", (text) => expect(pool(text), text).toBe("SESSION_STATE"));

  it.each([
    "SET search_path = public",
    "SET LOCAL statement_timeout = 0",
    "RESET ALL",
    "DISCARD ALL",
    "PREPARE p AS SELECT 1",
    "DEALLOCATE ALL",
    "LISTEN canal",
    "UNLISTEN *",
    "LOAD 'lib'",
    "DO $$ BEGIN END $$",
    "CREATE TEMP TABLE t (id int)",
    "SELECT pg_advisory_lock(1)",
    "DECLARE c CURSOR WITH HOLD FOR SELECT 1",
  ])("estado de sessão recusado: %j", (text) => expect(pool(text), text).toBe("SESSION_STATE"));

  it.each(["BEGIN", "COMMIT", "ROLLBACK", "START TRANSACTION", "SAVEPOINT s", "RELEASE s", "END", "ABORT"])(
    "controle de transação recusado: %j",
    (text) => expect(pool(text), text).toBe("CONTROL"),
  );

  it.each(["SELECT 1; SELECT 2", "SELECT 1; COMMIT", "UPDATE t SET x = 1 /* a */ ; -- b\n SET role x"])(
    "várias instruções recusadas: %j",
    (text) => expect(pool(text), text).toBe("MULTIPLE_STATEMENTS"),
  );

  it.each([
    "SELECT 1",
    "SELECT version() AS version",
    "SELECT pg_sleep(1.2)",
    "SELECT current_setting('app.account_id', true)",
    "INSERT INTO iam.accounts (id, email) VALUES ($1, $2)",
    "UPDATE iam.accounts SET status = 'disabled' WHERE id = $1",
    "UPDATE iam.sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1",
    "DELETE FROM t WHERE id = $1",
    "WITH old AS (UPDATE t SET x = 1 RETURNING *) INSERT INTO h SELECT * FROM old",
    "SELECT 1 FROM iam.accounts WHERE email LIKE 'check-%@exemplo.test'",
    "SELECT 'SET role x; COMMIT' AS texto",
    "SELECT 1;",
  ])("consulta normal permitida: %j", (text) => expect(pool(text), text).toBeNull());
});

describe("SQL real dos repositórios passa nos dois escopos", () => {
  const REPOSITORY_SQL = {
    CREATE_SESSION_SQL,
    FIND_SESSION_BY_HASH_SQL,
    FIND_ACTIVE_SESSION_SQL,
    TOUCH_SESSION_SQL,
    ROTATE_SESSION_SQL,
    REVOKE_SESSION_SQL,
    REVOKE_ACCOUNT_SESSIONS_SQL,
    REVOKE_FAMILY_SQL,
  };

  it.each(Object.entries(REPOSITORY_SQL))("%s", (_name, sql) => {
    expect(inspectStatement(sql, "pool")).toBeNull();
    expect(inspectStatement(sql, "transaction")).toBeNull();
  });
});
