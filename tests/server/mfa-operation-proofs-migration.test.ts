import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.5.2.5.4 (etapa 1) — migration create-mfa-operation-proofs (prova N5), pelo TEXTO, sem banco.
 * O efeito real (gatilhos, travas, cascatas, privilégios, rollback) só se comprova no PostgreSQL, numa etapa
 * posterior: nada aqui prova que o SQL executa.
 */

const NAME = "20261215090000000_create-mfa-operation-proofs";
const COLUMNS = ["account_id", "session_id", "factor_id", "totp_step", "operation", "target_id"];
/** As 22 migrations anteriores (até a P1.5.2.5.2), conteúdo com fim de linha LF. */
const PREVIOUS_COUNT = 22;
const PREVIOUS_SHA256 = "ffd65efcad1d59e723b22d0b6ed8fa248fc05c10aa5b89eaa87f7d3b5a9987cc";

/** Sem comentários (de linha inteira e de fim de linha) e com espaços simples. Nenhum texto do SQL contém `--`. */
const executable = (sql: string) => sql.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim();

let up = "";
let down = "";
beforeAll(() => {
  const sql = readFileSync(path.join(MIGRATIONS_DIR, `${NAME}.sql`), "utf8");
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
const elevationStep = () => between(up, "CREATE FUNCTION iam.session_mfa_elevations_exclusive_step()", "CREATE TRIGGER session_mfa_elevations_exclusive_step");
const sessionStep = () => between(up, "CREATE FUNCTION iam.sessions_mfa_step_exclusive()", "CREATE TRIGGER sessions_mfa_step_exclusive");
const guard = () => between(up, "CREATE FUNCTION iam.mfa_operation_proofs_guard()", "CREATE TRIGGER mfa_operation_proofs_guard");
const appendOnly = () => between(up, "CREATE FUNCTION iam.mfa_operation_proofs_append_only()", "CREATE TRIGGER mfa_operation_proofs_append_only");
const table = () => between(up, "CREATE TABLE iam.mfa_operation_proofs (", "COMMENT ON TABLE");

describe("identificação e migrations anteriores", () => {
  it("vem logo depois da P1.5.2.5.2, com carimbo único e sem data futura", async () => {
    const files = await listMigrationFiles();
    expect(files.filter((file) => file.endsWith("_create-mfa-operation-proofs"))).toEqual([NAME]);
    expect(files[files.indexOf(NAME) - 1]).toBe("20261214180000000_bind-session-mfa-elevation-proofs");
    expect(files.filter((file) => file.startsWith(NAME.slice(0, 17)))).toHaveLength(1);
    // Prefixo de 17 dígitos em UTC (docs/backend-migrations.md).
    const [, y, mo, d, h, mi, sec, ms] = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})_/.exec(NAME)!.map(Number) as number[];
    expect(Date.UTC(y!, mo! - 1, d!, h!, mi!, sec!, ms!)).toBeLessThanOrEqual(Date.now());
  });

  it("nenhuma migration anterior foi alterada (hash fixado, fim de linha normalizado)", async () => {
    const files = (await listMigrationFiles()).filter((file) => file < NAME);
    expect(files).toHaveLength(PREVIOUS_COUNT);
    const hash = createHash("sha256");
    for (const file of files) {
      hash.update(`${file}.sql\n`);
      hash.update(readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8").replace(/\r\n/g, "\n"));
      hash.update("\n");
    }
    expect(hash.digest("hex")).toBe(PREVIOUS_SHA256);
  });

  it("só ACRESCENTA: nenhuma tabela, função, política ou gatilho existente é alterado ou substituído", () => {
    expect(up).not.toMatch(/\b(ALTER|DROP)\s+(TABLE|FUNCTION|TRIGGER|POLICY|INDEX)\b|CREATE OR REPLACE|\bUPDATE iam\.|\bDELETE FROM\b|\bINSERT INTO\b/);
    expect([...up.matchAll(/CREATE (TABLE|FUNCTION) (iam\.[a-z_]+)/g)].map((m) => `${m[1]} ${m[2]}`)).toEqual([
      "TABLE iam.mfa_operation_proofs",
      "FUNCTION iam.mfa_operation_proofs_guard",
      "FUNCTION iam.session_mfa_elevations_exclusive_step",
      "FUNCTION iam.sessions_mfa_step_exclusive",
      "FUNCTION iam.mfa_operation_proofs_append_only",
    ]);
    expect([...up.matchAll(/CREATE TRIGGER ([a-z_]+) BEFORE ([A-Z ]+) ON (iam\.[a-z_]+)/g)].map((m) => [m[1], m[2], m[3]])).toEqual([
      ["mfa_operation_proofs_guard", "INSERT", "iam.mfa_operation_proofs"],
      ["session_mfa_elevations_exclusive_step", "INSERT", "iam.session_mfa_elevations"],
      ["sessions_mfa_step_exclusive", "INSERT", "iam.sessions"],
      ["mfa_operation_proofs_append_only", "UPDATE OR DELETE", "iam.mfa_operation_proofs"],
      ["mfa_operation_proofs_no_truncate", "TRUNCATE", "iam.mfa_operation_proofs"],
    ]);
  });
});

describe("tabela", () => {
  it("colunas esperadas, todas NOT NULL; nenhuma coluna para código de recuperação", () => {
    const columns = [...table().matchAll(/(?:\(|,) ([a-z_]+) (uuid|bigint|text|timestamptz) (PRIMARY KEY|NOT NULL)/g)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);
    expect(columns).toEqual([
      "id uuid PRIMARY KEY",
      "account_id uuid NOT NULL",
      "session_id uuid NOT NULL",
      "factor_id uuid NOT NULL",
      "totp_step bigint NOT NULL",
      "operation text NOT NULL",
      "target_id uuid NOT NULL",
      "created_at timestamptz NOT NULL",
    ]);
    expect(up).not.toMatch(/recovery/i);
  });

  it("operação: CHECK só com a revogação de bootstrap", () => {
    expect(table()).toContain("CONSTRAINT mfa_operation_proofs_operation_check CHECK (operation IN ('mfa_bootstrap_revoke'))");
    expect(table().match(/operation IN/g)).toHaveLength(1);
  });

  it("um passo TOTP por fator, uma operação; passo não negativo", () => {
    expect(table()).toContain("CONSTRAINT mfa_operation_proofs_totp_step_key UNIQUE (factor_id, totp_step)");
    expect(table()).toContain("CHECK (totp_step >= 0)");
  });

  it("FKs: cascata só pela conta; sessão e fator compostos pela MESMA conta, verificados no COMMIT", () => {
    const fks = [...table().matchAll(/FOREIGN KEY \(([^)]+)\) REFERENCES (iam\.[a-z_]+) \(([^)]+)\)([^,)]*)/g)].map((m) => [m[1], m[2], m[3], m[4]!.trim()]);
    expect(fks).toEqual([
      ["account_id", "iam.accounts", "id", "ON DELETE CASCADE"],
      ["session_id, account_id", "iam.sessions", "id, account_id", "DEFERRABLE INITIALLY DEFERRED"],
      ["account_id, factor_id", "iam.mfa_totp_factors", "account_id, id", "DEFERRABLE INITIALLY DEFERRED"],
    ]);
  });
});

describe("gatilho de consistência", () => {
  it("BEFORE INSERT por linha, SECURITY INVOKER, search_path fixo", () => {
    expect(up).toContain("CREATE TRIGGER mfa_operation_proofs_guard BEFORE INSERT ON iam.mfa_operation_proofs FOR EACH ROW EXECUTE FUNCTION iam.mfa_operation_proofs_guard();");
    expect(up).not.toMatch(/SECURITY DEFINER/);
    expect(up.match(/LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS/g)).toHaveLength(4);
  });

  it("fator ATIVO da mesma conta, travado ANTES da sessão", () => {
    const body = guard();
    expect(body).toContain("FROM iam.mfa_totp_factors f WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id FOR NO KEY UPDATE; IF factor_status IS DISTINCT FROM 'active' THEN RAISE EXCEPTION");
    expect(body.match(/FOR (SHARE|UPDATE|NO KEY UPDATE)( OF s)?/g)).toEqual(["FOR NO KEY UPDATE", "FOR SHARE OF s"]);
  });

  it("passo = último gravado, depois do início da transação e há até 30 s; NULL nunca passa", () => {
    const body = guard();
    expect(body).toContain("started timestamptz := now();");
    expect(body).toContain(
      "IF (factor_step = NEW.totp_step AND factor_used_at >= started AND factor_used_at >= clock_timestamp() - interval '30 seconds') IS NOT TRUE THEN RAISE EXCEPTION",
    );
  });

  it("sessão da mesma conta, ativa nos dois prazos, com conta ativa e NASCIDA do login com MFA", () => {
    expect(guard()).toContain(
      "WHERE s.id = NEW.session_id AND s.account_id = NEW.account_id AND s.revoked_at IS NULL AND s.idle_expires_at > clock_timestamp() AND s.absolute_expires_at > clock_timestamp() AND s.mfa_verified_at IS NOT NULL AND s.mfa_challenge_id IS NOT NULL AND a.status = 'active' FOR SHARE OF s; IF NOT FOUND THEN RAISE EXCEPTION",
    );
  });

  it("passo já usado em login ou elevação é recusado", () => {
    expect(guard()).toContain(
      "IF EXISTS (SELECT 1 FROM iam.sessions s WHERE s.mfa_factor_id = NEW.factor_id AND s.mfa_totp_step = NEW.totp_step) OR EXISTS (SELECT 1 FROM iam.session_mfa_elevations e WHERE e.factor_id = NEW.factor_id AND e.totp_step = NEW.totp_step) THEN RAISE EXCEPTION",
    );
  });

  it("quatro recusas: três check_violation e o passo repetido unique_violation; created_at é do relógio do banco e só ele é atribuído", () => {
    const body = guard();
    expect(body.match(/RAISE EXCEPTION/g)).toHaveLength(4);
    expect([...body.matchAll(/USING ERRCODE = '([a-z_]+)'/g)].map((m) => m[1])).toEqual(["check_violation", "check_violation", "check_violation", "unique_violation"]);
    expect([...body.matchAll(/NEW\.([a-z_]+) :=/g)].map((m) => m[1])).toEqual(["created_at"]);
    expect(body).toContain("NEW.created_at := clock_timestamp();");
  });

  it("usa só colunas que existem nas migrations anteriores", () => {
    const before = (name: string) => executable(readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8"));
    const mfa = before("20261211180000000_create-iam-mfa");
    const bind = before("20261214180000000_bind-session-mfa-elevation-proofs");
    const elevations = before("20261214170000000_create-session-mfa-elevations");
    for (const fragment of ["last_used_step bigint", "last_used_at timestamptz", "CONSTRAINT mfa_totp_factors_account_id_id_key UNIQUE (account_id, id)"]) expect(mfa).toContain(fragment);
    for (const fragment of ["ADD COLUMN mfa_challenge_id uuid", "ADD COLUMN mfa_factor_id uuid", "ADD COLUMN mfa_totp_step bigint", "ADD COLUMN factor_id uuid NOT NULL", "ADD COLUMN totp_step bigint"]) {
      expect(bind).toContain(fragment);
    }
    expect(elevations).toContain("ADD CONSTRAINT sessions_id_account_id_key UNIQUE (id, account_id)");
  });
});

describe("exclusividade do passo TOTP em qualquer ordem (login, elevação, operação)", () => {
  it("cada um dos três gatilhos confere as OUTRAS duas tabelas (a própria tem UNIQUE)", () => {
    const tables = (body: string) => [...body.matchAll(/FROM iam\.(sessions|session_mfa_elevations|mfa_operation_proofs) [a-z] WHERE [a-z]\.(?:mfa_)?factor_id = NEW/g)].map((m) => m[1]).sort();
    expect(tables(guard())).toEqual(["session_mfa_elevations", "sessions"]);
    expect(tables(elevationStep())).toEqual(["mfa_operation_proofs", "sessions"]);
    expect(tables(sessionStep())).toEqual(["mfa_operation_proofs", "session_mfa_elevations"]);
    for (const body of [elevationStep(), sessionStep()]) expect(body).toContain("USING ERRCODE = 'unique_violation'");
  });

  it("elevação: recusa passo de operação em QUALQUER fonte; passo de sessão só fora da fonte login (a mesma prova)", () => {
    expect(elevationStep()).toContain(
      "IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs p WHERE p.factor_id = NEW.factor_id AND p.totp_step = NEW.totp_step) OR (NEW.source <> 'login' AND EXISTS (SELECT 1 FROM iam.sessions s WHERE s.mfa_factor_id = NEW.factor_id AND s.mfa_totp_step = NEW.totp_step)) THEN RAISE EXCEPTION",
    );
  });

  it("concorrência: o fator é travado ANTES da conferência, e os modos conflitam entre tabelas diferentes", () => {
    const lock = (body: string) => {
      const at = body.search(/FOR (SHARE|NO KEY UPDATE)/);
      expect(at).toBeGreaterThan(body.indexOf("FROM iam.mfa_totp_factors f"));
      const check = body.indexOf("IF EXISTS");
      expect(check).toBeGreaterThan(at);
      return /FOR (SHARE|NO KEY UPDATE)/.exec(body)![1]!;
    };
    const modes = { prova: lock(guard()), elevacao: lock(elevationStep()), sessao: lock(sessionStep()) };
    expect(modes).toEqual({ prova: "NO KEY UPDATE", elevacao: "SHARE", sessao: "NO KEY UPDATE" });
    // FOR SHARE só é compatível com outro FOR SHARE: no máximo uma das três tabelas pode usá-lo.
    expect(Object.values(modes).filter((mode) => mode === "SHARE")).toHaveLength(1);
  });

  it("ordem dos gatilhos (alfabética) = ordem global de travas: desafio → fator → sessão", () => {
    const others = (table: string) =>
      ["20261214170000000_create-session-mfa-elevations", "20261214180000000_bind-session-mfa-elevation-proofs"].flatMap((name) =>
        [...executable(readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8")).matchAll(new RegExp(`CREATE TRIGGER ([a-z_]+) BEFORE INSERT[^;]* ON iam\\.${table} `, "g"))].map((m) => m[1]!),
      );
    expect([...others("session_mfa_elevations"), "session_mfa_elevations_exclusive_step"].sort()).toEqual([
      "session_mfa_elevations_exclusive_step", // fator
      "session_mfa_elevations_guard", // sessão
      "session_mfa_elevations_proof",
    ]);
    expect([...others("sessions"), "sessions_mfa_step_exclusive"].sort()).toEqual([
      "sessions_mfa_proof", // desafio
      "sessions_mfa_step_exclusive", // fator
    ]);
  });

  it("só disparam com passo TOTP (login e elevação por código de recuperação não mudam)", () => {
    expect(up).toContain("ON iam.session_mfa_elevations FOR EACH ROW WHEN (NEW.totp_step IS NOT NULL) EXECUTE FUNCTION iam.session_mfa_elevations_exclusive_step();");
    expect(up).toContain("ON iam.sessions FOR EACH ROW WHEN (NEW.mfa_totp_step IS NOT NULL) EXECUTE FUNCTION iam.sessions_mfa_step_exclusive();");
  });
});

describe("só acréscimo", () => {
  it("UPDATE, DELETE e TRUNCATE recusados para qualquer papel", () => {
    expect(up).toContain("CREATE TRIGGER mfa_operation_proofs_append_only BEFORE UPDATE OR DELETE ON iam.mfa_operation_proofs FOR EACH ROW EXECUTE FUNCTION iam.mfa_operation_proofs_append_only();");
    expect(up).toContain("CREATE TRIGGER mfa_operation_proofs_no_truncate BEFORE TRUNCATE ON iam.mfa_operation_proofs FOR EACH STATEMENT EXECUTE FUNCTION iam.mfa_operation_proofs_append_only();");
  });

  it("única exceção: DELETE aninhado E com a conta já excluída (cascata)", () => {
    const body = appendOnly();
    expect(body).toContain(
      "IF TG_OP = 'DELETE' THEN IF pg_trigger_depth() > 1 AND NOT EXISTS (SELECT 1 FROM iam.accounts a WHERE a.id = OLD.account_id) THEN RETURN OLD; END IF; END IF; RAISE EXCEPTION",
    );
    expect(body.match(/RETURN (OLD|NEW|NULL)/g)).toEqual(["RETURN OLD"]);
  });
});

describe("privilégios", () => {
  it("torres_runtime: só SELECT (id e o par do passo) e INSERT nas seis colunas da prova; nada mais, para ninguém mais", () => {
    const grants = [...up.matchAll(/GRANT ([^;]+);/g)].map((m) => m[1]);
    expect(grants).toEqual([
      "SELECT (id, factor_id, totp_step) ON iam.mfa_operation_proofs TO torres_runtime",
      `INSERT (${COLUMNS.join(", ")}) ON iam.mfa_operation_proofs TO torres_runtime`,
    ]);
    expect(up).not.toMatch(/torres_app|\bPUBLIC\b|POLICY|ROW LEVEL SECURITY/);
  });

  it("confere o papel antes de criar qualquer objeto", () => {
    expect(up.indexOf("rolname = 'torres_runtime'")).toBeLessThan(up.indexOf("CREATE TABLE"));
    expect(up.indexOf("rolname = 'torres_runtime'")).toBeGreaterThan(-1);
  });
});

describe("privilégios que as travas exigem", () => {
  it("toda tabela travada já tem UPDATE em alguma coluna para torres_runtime (exigência do PostgreSQL), descontados os REVOKEs", async () => {
    const locked = new Set([...up.matchAll(/FROM iam\.([a-z_]+) ([a-z])\b[^;]*?FOR (?:SHARE|NO KEY UPDATE)(?: OF \2)?;/g)].map((m) => m[1]!));
    expect([...locked].sort()).toEqual(["mfa_totp_factors", "sessions"]);
    for (const table of locked) {
      const columns = new Set<string>();
      for (const file of (await listMigrationFiles()).filter((name) => name < NAME)) {
        const text = executable(readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8").split(/^-- Down Migration/m)[0]!);
        for (const [, verb, list] of text.matchAll(new RegExp(`(GRANT|REVOKE) UPDATE \\(([^)]+)\\) ON iam\\.${table} (?:TO|FROM) torres_runtime`, "g"))) {
          for (const column of list!.split(",").map((item) => item.trim())) {
            if (verb === "GRANT") columns.add(column);
            else columns.delete(column);
          }
        }
      }
      expect(columns.size, table).toBeGreaterThan(0);
    }
  });
});

describe("Down", () => {
  it("trava, recusa com dados e só então revoga e remove", () => {
    const steps = ["LOCK TABLE iam.sessions, iam.session_mfa_elevations, iam.mfa_operation_proofs IN ACCESS EXCLUSIVE MODE;", "IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs) THEN RAISE EXCEPTION", "REVOKE ALL ON iam.mfa_operation_proofs FROM torres_runtime;", "DROP TRIGGER", "DROP FUNCTION", "DROP TABLE iam.mfa_operation_proofs;"];
    const positions = steps.map((step) => down.indexOf(step));
    expect(positions.every((position) => position > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("remove exatamente as funções, os gatilhos e a tabela do Up; sem CASCADE, sem recriar nem alterar objeto anterior", () => {
    const names = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]!).sort();
    expect(names(down, /DROP FUNCTION (iam\.[a-z_]+)\(\)/g)).toEqual(names(up, /CREATE FUNCTION (iam\.[a-z_]+)\(\)/g));
    expect(names(down, /DROP TRIGGER ([a-z_]+ ON iam\.[a-z_]+);/g)).toEqual(
      [...up.matchAll(/CREATE TRIGGER ([a-z_]+) BEFORE [A-Z ]+ (ON iam\.[a-z_]+)/g)].map((m) => `${m[1]} ${m[2]}`).sort(),
    );
    expect(names(down, /DROP TABLE (iam\.[a-z_]+)/g)).toEqual(names(up, /CREATE TABLE (iam\.[a-z_]+)/g));
    expect(down).not.toMatch(/CASCADE|IF EXISTS iam|ALTER TABLE|\bCREATE\b|DELETE FROM|DISABLE TRIGGER/);
    expect(names(down, /REVOKE [^;]+ ON (iam\.[a-z_]+)/g)).toEqual(["iam.mfa_operation_proofs"]);
  });
});
