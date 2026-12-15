import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";
import { REVOKE_BOOTSTRAP_SQL } from "../../server/src/modules/auth/mfa/mfa-bootstrap.ts";

/**
 * P1.5.2.5.5 (etapa 1) — migration require-proof-for-bootstrap-revocation, pelo TEXTO, sem banco: identidade da
 * transação (prova e consumo do passo), prova nunca órfã, vínculo, exceção do dono, evento automático e único,
 * privilégios e Down.
 * Nada aqui prova que o SQL executa: gatilho, RLS, FKs adiadas e privilégios efetivos só se comprovam no PostgreSQL,
 * numa etapa posterior.
 */

const NAME = "20261215110000000_require-proof-for-bootstrap-revocation";
const PREVIOUS = "20261215090000000_create-mfa-operation-proofs";
/** As 23 migrations anteriores (até a P1.5.2.5.4), conteúdo com fim de linha LF. */
const PREVIOUS_COUNT = 23;
const PREVIOUS_SHA256 = "011a258e7fe80fb42dbf52c8f2b9b1e91bb3f800bf71cdfeda34d0b2b18deb12";
const PROOF_COLUMNS = "account_id, session_id, operation, target_id, transaction_id";

/** Sem comentários e com espaços simples. Nenhum texto do SQL contém `--`. */
const executable = (sql: string) => sql.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim();
const read = (name: string) => readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8");

let up = "";
let down = "";
beforeAll(() => {
  const sql = read(NAME);
  const downAt = sql.search(/^-- Down Migration$/m);
  expect(sql.startsWith("-- Up Migration")).toBe(true);
  expect(downAt).toBeGreaterThan(0);
  up = executable(sql.slice(0, downAt));
  down = executable(sql.slice(downAt));
});

const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  expect(start, from).toBeGreaterThan(-1);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end);
};
/** Corpo de uma função do Up, até o gatilho que a usa. */
const fn = (name: string) => between(up, `CREATE FUNCTION iam.${name}()`, `TRIGGER ${name} `);
const trigger = () => fn("mfa_bootstrap_authorizations_revocation_proof");
/** Todos os gatilhos novos, na ordem de criação. As funções têm o mesmo nome. */
const TRIGGERS: [name: string, table: string][] = [
  ["mfa_totp_factors_step_transaction", "mfa_totp_factors"],
  ["mfa_operation_proofs_transaction", "mfa_operation_proofs"],
  ["mfa_bootstrap_authorizations_revocation_proof", "mfa_bootstrap_authorizations"],
  ["auth_events_bootstrap_revoked_guard", "auth_events"],
  ["mfa_bootstrap_authorizations_revocation_event", "mfa_bootstrap_authorizations"],
  ["mfa_operation_proofs_completed", "mfa_operation_proofs"],
];
/** Gatilhos BEFORE da tabela criados até esta migration, na ordem em que o PostgreSQL os dispara (por nome). */
async function beforeTriggers(table: string, operation: "INSERT" | "UPDATE") {
  const files = (await listMigrationFiles()).filter((file) => file <= NAME);
  const names = files.flatMap((file) => {
    const sql = executable(read(file).split(/^-- Down Migration$/m)[0]!);
    return [...sql.matchAll(/CREATE TRIGGER ([a-z_]+) BEFORE ([A-Z][A-Za-z_, ]*?) ON iam\.([a-z_]+) /g)]
      .filter((m) => m[3] === table && new RegExp(`\\b${operation}\\b`).test(m[2]!))
      .map((m) => m[1]!);
  });
  return names.sort();
}
const policy = () => between(up, "CREATE POLICY auth_events_runtime_bootstrap_revoked", "CREATE FUNCTION");
const grantsOf = (text: string) => [...text.matchAll(/GRANT ([^;]+) TO ([a-z_]+);/g)].map((m) => `${m[1]} -> ${m[2]}`);

describe("identificação e migrations anteriores", () => {
  it("vem logo depois da prova N5, com carimbo único e sem data futura (UTC)", async () => {
    const files = await listMigrationFiles();
    expect(files.filter((file) => file.endsWith("_require-proof-for-bootstrap-revocation"))).toEqual([NAME]);
    expect(files[files.indexOf(NAME) - 1]).toBe(PREVIOUS);
    expect(files.filter((file) => file.startsWith(NAME.slice(0, 17)))).toHaveLength(1);
    const [, y, mo, d, h, mi, s, ms] = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})_/.exec(NAME)!.map(Number) as number[];
    expect(Date.UTC(y!, mo! - 1, d!, h!, mi!, s!, ms!)).toBeLessThanOrEqual(Date.now());
  });

  it("nenhuma migration anterior foi alterada (hash fixado, fim de linha normalizado)", async () => {
    const files = (await listMigrationFiles()).filter((file) => file < NAME);
    expect(files).toHaveLength(PREVIOUS_COUNT);
    const hash = createHash("sha256");
    for (const file of files) {
      hash.update(`${file}.sql\n`);
      hash.update(read(file).replace(/\r\n/g, "\n"));
      hash.update("\n");
    }
    expect(hash.digest("hex")).toBe(PREVIOUS_SHA256);
  });

  it("só acrescenta: nada existente é substituído ou removido; a única escrita é a do evento, no gatilho", () => {
    expect(up).not.toMatch(/CREATE OR REPLACE|\bDROP\b|\bDISABLE\b|\bUPDATE iam\.|\bDELETE FROM\b|ALTER POLICY|NOT VALID|SECURITY DEFINER/);
    expect(up.match(/INSERT INTO [a-z_.]+/g)).toEqual(["INSERT INTO iam.auth_events"]);
    expect(fn("mfa_bootstrap_authorizations_revocation_event")).toContain("INSERT INTO iam.auth_events");
    expect([...up.matchAll(/ALTER TABLE (iam\.[a-z_]+)/g)].map((m) => m[1])).toEqual([
      "iam.mfa_totp_factors",
      "iam.mfa_operation_proofs",
      "iam.mfa_bootstrap_authorizations",
      "iam.auth_events",
    ]);
    expect([...up.matchAll(/CREATE FUNCTION iam\.([a-z_]+)\(\)/g)].map((m) => m[1])).toEqual(TRIGGERS.map(([name]) => name));
    expect([...up.matchAll(/CREATE (?:CONSTRAINT )?TRIGGER ([a-z_]+) .*? ON iam\.([a-z_]+) /g)].map((m) => [m[1], m[2]])).toEqual(TRIGGERS);
    expect(up.match(/CREATE POLICY|CREATE (UNIQUE )?INDEX|CREATE TABLE/g)).toEqual(["CREATE UNIQUE INDEX", "CREATE POLICY"]);
  });

  it("todas as funções: SECURITY INVOKER com search_path fixo, e todo RAISE delas é check_violation", () => {
    for (const [name] of TRIGGERS) {
      expect(fn(name), name).toContain("RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS");
      expect(fn(name).match(/RAISE EXCEPTION/g)?.length ?? 0, name).toBe(fn(name).match(/USING ERRCODE = 'check_violation'/g)?.length ?? 0);
    }
  });

  it("não usa relógio para identificar a transação", () => {
    expect(up).not.toMatch(/\bnow\(\)|clock_timestamp|created_at|\bxmin\b|current_setting/);
  });

  it("papel, travas e recusa com provas existentes vêm antes de qualquer alteração", () => {
    const positions = [
      "rolname = 'torres_runtime'",
      "LOCK TABLE iam.mfa_totp_factors, iam.mfa_bootstrap_authorizations, iam.mfa_operation_proofs, iam.auth_events IN ACCESS EXCLUSIVE MODE;",
      "IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs) THEN RAISE EXCEPTION",
      "ALTER TABLE",
    ].map((step) => up.indexOf(step));
    expect(positions.every((position) => position > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("usa só colunas e restrições que já existem", () => {
    const proofs = executable(read(PREVIOUS));
    for (const column of ["account_id uuid NOT NULL", "session_id uuid NOT NULL", "operation text NOT NULL", "target_id uuid NOT NULL"]) {
      expect(proofs).toContain(column);
    }
    expect(proofs).toContain("CHECK (operation IN ('mfa_bootstrap_revoke'))");
    expect(executable(read("20261211180000000_create-iam-mfa"))).toContain("CREATE TABLE iam.mfa_bootstrap_authorizations ( id uuid PRIMARY KEY");
    expect(executable(read("20261214120400000_harden-mfa-bootstrap-issuer-and-revoker"))).toContain("ADD COLUMN revoked_by_account_id uuid");
    expect(executable(read("20261204150000000_add-tenant-switch-audit"))).toMatch(/ADD COLUMN session_id uuid/);
  });
});

describe("ordem dos gatilhos (alfabética)", () => {
  it.each([
    ["mfa_totp_factors", "UPDATE", ["mfa_totp_factors_guard", "mfa_totp_factors_step_guard", "mfa_totp_factors_step_transaction"]],
    ["mfa_operation_proofs", "INSERT", ["mfa_operation_proofs_guard", "mfa_operation_proofs_transaction"]],
    [
      "mfa_bootstrap_authorizations",
      "UPDATE",
      [
        "mfa_bootstrap_authorizations_eligibility",
        "mfa_bootstrap_authorizations_guard",
        "mfa_bootstrap_authorizations_origin",
        "mfa_bootstrap_authorizations_revocation_proof",
        "mfa_bootstrap_authorizations_revoker",
      ],
    ],
    ["auth_events", "INSERT", ["auth_events_bootstrap_revoked_guard"]],
  ] as const)("%s, BEFORE %s", async (table, operation, expected) => {
    expect(await beforeTriggers(table, operation)).toEqual(expected);
  });
});

describe("consumo do TOTP ligado à transação", () => {
  it("coluna anulável, sem preencher fatores existentes", () => {
    expect(up).toContain("ALTER TABLE iam.mfa_totp_factors ADD COLUMN last_used_transaction_id xid8;");
  });

  it("carimba só quando o passo muda num fator já ativo; INSERT e ativação ficam NULL; o resto preserva o valor", () => {
    expect(fn("mfa_totp_factors_step_transaction")).toContain(
      "IF TG_OP = 'INSERT' THEN NEW.last_used_transaction_id := NULL; ELSIF NEW.last_used_step IS NOT DISTINCT FROM OLD.last_used_step THEN NEW.last_used_transaction_id := OLD.last_used_transaction_id; ELSIF OLD.status = 'active' THEN NEW.last_used_transaction_id := pg_current_xact_id(); ELSE NEW.last_used_transaction_id := NULL; END IF; RETURN NEW;",
    );
    // Sem lista de colunas: um valor informado em qualquer UPDATE é sobrescrito.
    expect(up).toContain("CREATE TRIGGER mfa_totp_factors_step_transaction BEFORE INSERT OR UPDATE ON iam.mfa_totp_factors FOR EACH ROW EXECUTE");
  });
});

describe("prova presa à transação", () => {
  it("transaction_id obrigatório e único por transação, operação e alvo", () => {
    expect(up).toContain("ADD COLUMN transaction_id xid8 NOT NULL,");
    expect(up).toContain("ADD CONSTRAINT mfa_operation_proofs_transaction_operation_target_key UNIQUE (transaction_id, operation, target_id)");
  });

  it("o gatilho sobrescreve o valor e exige o passo consumido nesta transação (NULL recusa)", () => {
    const body = fn("mfa_operation_proofs_transaction");
    expect(body).toContain("BEGIN NEW.transaction_id := pg_current_xact_id(); SELECT f.last_used_transaction_id INTO consumed_in");
    expect(body).toContain("WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id; IF consumed_in IS DISTINCT FROM NEW.transaction_id THEN RAISE EXCEPTION");
    expect(up).toContain("CREATE TRIGGER mfa_operation_proofs_transaction BEFORE INSERT ON iam.mfa_operation_proofs FOR EACH ROW EXECUTE");
  });

  it("prova órfã: conferida no COMMIT; operação sem regra também falha; prova já excluída é ignorada", () => {
    expect(up).toContain(
      "CREATE CONSTRAINT TRIGGER mfa_operation_proofs_completed AFTER INSERT ON iam.mfa_operation_proofs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION iam.mfa_operation_proofs_completed();",
    );
    const body = fn("mfa_operation_proofs_completed");
    expect(body).toContain("IF NOT EXISTS (SELECT 1 FROM iam.mfa_operation_proofs p WHERE p.id = NEW.id) THEN RETURN NULL; END IF;");
    expect(body).toContain(
      "IF NEW.operation = 'mfa_bootstrap_revoke' AND EXISTS ( SELECT 1 FROM iam.mfa_bootstrap_authorizations b WHERE b.id = NEW.target_id AND b.revocation_proof_id = NEW.id AND b.revoked_at IS NOT NULL ) THEN RETURN NULL; END IF; RAISE EXCEPTION",
    );
  });

  it("nenhuma FK nova sai da prova: a exclusão da conta alvo continua possível", () => {
    expect(up.match(/FOREIGN KEY/g)).toHaveLength(1);
    expect(up).not.toMatch(/REFERENCES iam\.mfa_bootstrap_authorizations/);
  });
});

describe("vínculo autorização → prova", () => {
  it("coluna única, só com a autorização revogada", () => {
    expect(up).toContain("ADD COLUMN revocation_proof_id uuid,");
    expect(up).toContain("ADD CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_key UNIQUE (revocation_proof_id)");
    expect(up).toContain("CHECK (revocation_proof_id IS NULL OR revoked_at IS NOT NULL)");
  });

  it("FK composta: mesma prova, mesmo AUTOR e esta AUTORIZAÇÃO como alvo, conferida no COMMIT; alvo da FK é único", () => {
    expect(up).toContain(
      "FOREIGN KEY (revocation_proof_id, revoked_by_account_id, id) REFERENCES iam.mfa_operation_proofs (id, account_id, target_id) DEFERRABLE INITIALLY DEFERRED",
    );
    expect(up).toContain("ADD CONSTRAINT mfa_operation_proofs_id_account_id_target_id_key UNIQUE (id, account_id, target_id);");
    expect(up).not.toMatch(/ON DELETE|ON UPDATE/);
  });
});

describe("gatilho da revogação", () => {
  it("dispara em todo INSERT e UPDATE (sem lista de colunas)", () => {
    expect(up).toContain(
      "CREATE TRIGGER mfa_bootstrap_authorizations_revocation_proof BEFORE INSERT OR UPDATE ON iam.mfa_bootstrap_authorizations FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_revocation_proof();",
    );
  });

  it("ninguém informa nem altera o vínculo: recusado no INSERT e em qualquer UPDATE, ANTES da revogação, sem exceção para o dono", () => {
    const body = trigger();
    expect(body).toContain("IF TG_OP = 'INSERT' THEN IF NEW.revocation_proof_id IS NOT NULL THEN RAISE EXCEPTION");
    const immutable = body.indexOf("IF NEW.revocation_proof_id IS DISTINCT FROM OLD.revocation_proof_id THEN RAISE EXCEPTION");
    expect(immutable).toBeGreaterThan(-1);
    expect(immutable).toBeLessThan(body.indexOf("IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN"));
    expect(immutable).toBeLessThan(body.indexOf("pg_has_role"));
    expect([...body.matchAll(/NEW\.([a-z_]+) :=/g)].map((m) => m[1])).toEqual(["revocation_proof_id"]);
  });

  it("a prova é desta operação, desta autorização, deste autor e desta transação", () => {
    expect(trigger()).toContain(
      "SELECT p.id INTO proof_id FROM iam.mfa_operation_proofs p WHERE p.transaction_id = pg_current_xact_id() AND p.operation = 'mfa_bootstrap_revoke' AND p.target_id = OLD.id AND p.account_id = NEW.revoked_by_account_id;",
    );
  });

  it("sem prova, só o DONO da tabela passa; dúvida (NULL) conta como não ser dono", () => {
    expect(trigger()).toContain(
      "IF proof_id IS NULL AND (SELECT pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid = TG_RELID) IS NOT TRUE THEN RAISE EXCEPTION",
    );
    // Nenhuma exceção por nome de papel nem por origem: administrator e emergency seguem a mesma regra.
    expect(trigger()).not.toMatch(/torres_|session_user|origin|emergency|administrator/);
  });

  it("uma revogação por autorização: a guarda anterior (revogada não muda mais) continua em vigor", () => {
    expect(executable(read("20261211180000000_create-iam-mfa"))).toContain(
      "IF (OLD.consumed_at IS NOT NULL OR OLD.revoked_at IS NOT NULL) AND (NEW.consumed_at, NEW.revoked_at) IS DISTINCT FROM (OLD.consumed_at, OLD.revoked_at) THEN RAISE EXCEPTION",
    );
    expect(up + down).not.toMatch(/mfa_bootstrap_authorizations_(guard|revoker|origin|eligibility)\b/);
  });
});

describe("auditoria automática e única", () => {
  it("identificadores só neste evento; evento antigo sem eles continua válido; sem FK", () => {
    expect(up).toContain("ADD COLUMN bootstrap_authorization_id uuid, ADD COLUMN operation_proof_id uuid,");
    expect(up).toContain(
      "CHECK ( (bootstrap_authorization_id IS NULL AND operation_proof_id IS NULL) OR (event = 'mfa_bootstrap_revoked' AND bootstrap_authorization_id IS NOT NULL) )",
    );
  });

  it("no máximo um evento por autorização, com ou sem prova", () => {
    expect(up).toContain(
      "CREATE UNIQUE INDEX auth_events_bootstrap_authorization_key ON iam.auth_events (bootstrap_authorization_id) WHERE bootstrap_authorization_id IS NOT NULL;",
    );
  });

  it("o banco grava o evento em toda revogação, sem distinguir papel: alvo, sessão da prova, autorização e prova", () => {
    expect(up).toContain(
      "CREATE TRIGGER mfa_bootstrap_authorizations_revocation_event AFTER UPDATE ON iam.mfa_bootstrap_authorizations FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE",
    );
    const body = fn("mfa_bootstrap_authorizations_revocation_event");
    expect(body).toContain(
      "INSERT INTO iam.auth_events (account_id, event, session_id, bootstrap_authorization_id, operation_proof_id) VALUES ( NEW.account_id, 'mfa_bootstrap_revoked', (SELECT p.session_id FROM iam.mfa_operation_proofs p WHERE p.id = NEW.revocation_proof_id), NEW.id, NEW.revocation_proof_id );",
    );
    expect(body).not.toMatch(/\bIF\b|current_user|EXCEPTION|ON CONFLICT/);
  });

  it("gravação direta recusada para qualquer papel; os dados precisam ser os da revogação", () => {
    expect(up).toContain(
      "CREATE TRIGGER auth_events_bootstrap_revoked_guard BEFORE INSERT ON iam.auth_events FOR EACH ROW WHEN (NEW.event = 'mfa_bootstrap_revoked') EXECUTE",
    );
    const body = fn("auth_events_bootstrap_revoked_guard");
    expect(body).toContain("IF pg_trigger_depth() < 2 OR NOT EXISTS (");
    expect(body).toContain(
      "WHERE b.id = NEW.bootstrap_authorization_id AND b.account_id = NEW.account_id AND b.revoked_at IS NOT NULL AND b.revocation_proof_id IS NOT DISTINCT FROM NEW.operation_proof_id AND p.session_id IS NOT DISTINCT FROM NEW.session_id )",
    );
    expect(body).not.toMatch(/pg_has_role|current_user/);
  });

  it("política própria, só INSERT, só torres_runtime, só este evento; a dos 14 eventos não é tocada", () => {
    expect(policy()).toMatch(/^CREATE POLICY auth_events_runtime_bootstrap_revoked ON iam\.auth_events FOR INSERT TO torres_runtime WITH CHECK \( event = 'mfa_bootstrap_revoked' AND EXISTS \(/);
    expect(policy()).not.toMatch(/ OR /);
    expect(up + down).not.toMatch(/auth_events_runtime_(insert|returning)|ROW LEVEL SECURITY/);
  });

  it("a política exige autorização, conta, prova, sessão e transação atuais", () => {
    expect(policy()).toContain(
      "JOIN iam.mfa_operation_proofs p ON p.id = b.revocation_proof_id AND p.target_id = b.id WHERE b.id = auth_events.bootstrap_authorization_id AND b.account_id = auth_events.account_id AND b.revoked_at IS NOT NULL AND p.id = auth_events.operation_proof_id AND p.operation = 'mfa_bootstrap_revoke' AND p.session_id = auth_events.session_id AND p.transaction_id = pg_current_xact_id()",
    );
  });

  it("o evento já existe no CHECK vigente", () => {
    expect(executable(read("20261214170100000_allow-session-management-events"))).toContain("'mfa_bootstrap_revoked'");
  });

  it("REVOKE_BOOTSTRAP_SQL não grava o evento e falha sem a coluna desta migration", () => {
    expect(REVOKE_BOOTSTRAP_SQL).not.toMatch(/INSERT|auth_events/);
    expect(REVOKE_BOOTSTRAP_SQL).toContain("RETURNING b.id, b.revocation_proof_id");
  });
});

describe("privilégios", () => {
  it("exatamente quatro concessões, por coluna e só para torres_runtime", () => {
    expect(grantsOf(up)).toEqual([
      "SELECT (last_used_transaction_id) ON iam.mfa_totp_factors -> torres_runtime",
      `SELECT (${PROOF_COLUMNS}) ON iam.mfa_operation_proofs -> torres_runtime`,
      "SELECT (revocation_proof_id) ON iam.mfa_bootstrap_authorizations -> torres_runtime",
      "UPDATE (revoked_at, revoked_by_account_id) ON iam.mfa_bootstrap_authorizations -> torres_runtime",
    ]);
  });

  it("nada de UPDATE no vínculo, em origem, emissor ou prova; nada de INSERT ou DELETE", () => {
    for (const grant of grantsOf(up).filter((item) => /^(UPDATE|INSERT|DELETE)/.test(item))) {
      expect(grant).not.toMatch(/transaction_id|revocation_proof_id|origin|issued_by|token_hash|mfa_operation_proofs|^(INSERT|DELETE)/);
    }
    expect(up).not.toMatch(/torres_app|\bPUBLIC\b|GRANT ALL|GRANT OPTION/);
  });

  it("a API não grava transaction_id: o INSERT da prova continua com as seis colunas anteriores", () => {
    expect(executable(read(PREVIOUS))).toContain(
      "GRANT INSERT (account_id, session_id, factor_id, totp_step, operation, target_id) ON iam.mfa_operation_proofs TO torres_runtime;",
    );
  });
});

describe("Down", () => {
  it("trava, recusa com prova, vínculo ou evento identificado e só depois altera", () => {
    const lock = "LOCK TABLE iam.mfa_totp_factors, iam.mfa_bootstrap_authorizations, iam.mfa_operation_proofs, iam.auth_events IN ACCESS EXCLUSIVE MODE;";
    const refusal =
      "IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs) OR EXISTS (SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE revocation_proof_id IS NOT NULL) OR EXISTS (SELECT 1 FROM iam.auth_events WHERE bootstrap_authorization_id IS NOT NULL) THEN RAISE EXCEPTION";
    expect(down.startsWith(lock)).toBe(true);
    expect(down.indexOf(refusal)).toBeGreaterThan(-1);
    expect(down.indexOf(refusal)).toBeLessThan(down.search(/\b(REVOKE|DROP|ALTER) /));
  });

  it("revoga exatamente o que o Up concedeu", () => {
    const revoked = [...down.matchAll(/REVOKE ([^;]+) FROM ([a-z_]+);/g)].map((m) => `${m[1]} -> ${m[2]}`);
    expect(revoked.sort()).toEqual(grantsOf(up).sort());
  });

  it("remove exatamente o que o Up criou: gatilhos, funções, política, índice, restrições e colunas", () => {
    const names = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]!).sort();
    const functions = TRIGGERS.map(([name]) => name).sort();
    expect(names(down, /DROP FUNCTION iam\.([a-z_]+)\(\);/g)).toEqual(functions);
    expect(names(down, /DROP TRIGGER ([a-z_]+) ON/g)).toEqual(functions);
    for (const [name, table] of TRIGGERS) expect(down).toContain(`DROP TRIGGER ${name} ON iam.${table}; DROP FUNCTION iam.${name}();`);
    expect(down.match(/DROP POLICY [a-z_]+/g)).toEqual(["DROP POLICY auth_events_runtime_bootstrap_revoked"]);
    expect(down.match(/DROP INDEX [a-z_.]+/g)).toEqual(["DROP INDEX iam.auth_events_bootstrap_authorization_key"]);
    expect(names(up, /ADD CONSTRAINT ([a-z_]+)/g)).toHaveLength(6);
    expect(names(down, /DROP CONSTRAINT ([a-z_]+)/g)).toEqual(names(up, /ADD CONSTRAINT ([a-z_]+)/g));
    expect(names(up, /ADD COLUMN ([a-z_]+)/g)).toHaveLength(5);
    expect(names(down, /DROP COLUMN ([a-z_]+)/g)).toEqual(names(up, /ADD COLUMN ([a-z_]+)/g));
    expect(down).not.toMatch(/REVOKE ALL|CASCADE|\bCREATE\b|DELETE FROM|DISABLE TRIGGER|DROP TABLE|IF EXISTS iam/);
  });

  it("solta a FK antes da chave única que ela referencia", () => {
    const fk = down.indexOf("DROP CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_fkey");
    expect(fk).toBeGreaterThan(-1);
    expect(fk).toBeLessThan(down.indexOf("DROP CONSTRAINT mfa_operation_proofs_id_account_id_target_id_key"));
  });
});
