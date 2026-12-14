import { describe, expect, it } from "vitest";
import {
  TEMPORARY_DATABASE_CONNECTIONS_SQL,
  TemporaryDatabaseDropError,
  dropTemporaryDatabase,
  type TemporaryDatabaseAdmin,
} from "./support/test-database.ts";

/**
 * Limpeza dos bancos temporários (P1.5.2.5.2), sem banco real: a conexão administrativa é um dublê que
 * registra os comandos e responde de forma roteirizada. Regra: DROP sem FORCE primeiro; FORCE só quando as
 * conexões restantes são TODAS clientes do papel de login dos testes; autovacuum nunca justifica FORCE;
 * conexão de outro papel nunca é encerrada.
 */

const NAME = "torres_pwtest_0123456789ab";
const PLAIN = `DROP DATABASE IF EXISTS ${NAME}`;
const FORCE = `DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`;
const SECRET = "senha-ficticia-que-nunca-aparece";

const pgError = (code: string) => Object.assign(new Error(`erro com ${SECRET} na mensagem do servidor`), { code });

type Step = { ok: true; rows?: Array<Record<string, unknown>> } | { ok: false; code: string };

/** Dublê: cada comando consome a próxima resposta roteirizada daquele texto. */
function scriptedAdmin(script: { plain?: Step[]; force?: Step[]; connections?: Array<Record<string, unknown>> }) {
  const calls: string[] = [];
  const plain = [...(script.plain ?? [{ ok: true }])];
  const force = [...(script.force ?? [{ ok: true }])];
  const admin: TemporaryDatabaseAdmin = {
    async query(text, values) {
      calls.push(text);
      if (text === TEMPORARY_DATABASE_CONNECTIONS_SQL) {
        expect(values).toEqual([NAME]);
        return { rows: script.connections ?? [] };
      }
      const queue = text === PLAIN ? plain : text === FORCE ? force : null;
      if (!queue) throw new Error(`comando inesperado: ${text}`);
      const step = queue.shift() ?? { ok: true };
      if (!step.ok) throw pgError(step.code);
      return { rows: step.rows ?? [] };
    },
  };
  return { admin, calls };
}

const client = (role: string, extra: Record<string, unknown> = {}) => ({
  role,
  backend_type: "client backend",
  application_name: "torres-integration-tests",
  state: "idle",
  ...extra,
});
const autovacuum = { role: "", backend_type: "autovacuum worker", application_name: "", state: "" };
const options = { loginRole: "torres_test", retryDelayMs: 0 };

async function failure(promise: Promise<unknown>): Promise<TemporaryDatabaseDropError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(TemporaryDatabaseDropError);
  return error as TemporaryDatabaseDropError;
}

describe("dropTemporaryDatabase: limpeza dos bancos temporários", () => {
  it("remoção normal: um DROP sem FORCE, nada mais (nem a listagem de conexões)", async () => {
    const { admin, calls } = scriptedAdmin({});
    await dropTemporaryDatabase(admin, NAME, "pw", options);
    expect(calls).toEqual([PLAIN]);
  });

  it("nome fora do padrão (inclusive torres_dev): recusado antes de qualquer comando", async () => {
    for (const [name, prefix] of [
      ["torres_dev", "pw"],
      ["postgres", "pw"],
      ["torres_pwtest_0123456789ab; DROP DATABASE torres_dev", "pw"],
      [NAME, "sess"],
    ] as const) {
      const { admin, calls } = scriptedAdmin({});
      await expect(dropTemporaryDatabase(admin, name, prefix, options)).rejects.toThrow(/fora do padrão/);
      expect(calls).toEqual([]);
    }
  });

  it("falha seguida de conexões SÓ do papel de login dos testes: lista as conexões e usa FORCE uma vez", async () => {
    const { admin, calls } = scriptedAdmin({
      plain: [{ ok: false, code: "55006" }],
      connections: [client("torres_test"), client("torres_test", { state: "idle in transaction" })],
    });
    await dropTemporaryDatabase(admin, NAME, "pw", options);
    expect(calls).toEqual([PLAIN, TEMPORARY_DATABASE_CONNECTIONS_SQL, FORCE]);
  });

  it("conexão de OUTRO papel: nada é encerrado (sem FORCE) e o erro identifica papel, tipo, aplicação e estado", async () => {
    const { admin, calls } = scriptedAdmin({
      plain: [{ ok: false, code: "55006" }],
      connections: [client("torres_test"), client("outro_papel", { application_name: "psql", state: "active" })],
    });
    const error = await failure(dropTemporaryDatabase(admin, NAME, "pw", options));
    expect(calls).toEqual([PLAIN, TEMPORARY_DATABASE_CONNECTIONS_SQL]);
    expect(calls).not.toContain(FORCE);
    expect(error.message).toContain("papel=outro_papel tipo=client backend aplicação=psql estado=active");
    expect(error.message).toContain("SQLSTATE 55006");
    expect(error.connections).toHaveLength(2);
  });

  it("autovacuum não justifica FORCE: só processo interno → nova tentativa SEM FORCE (que resolve)", async () => {
    const { admin, calls } = scriptedAdmin({ plain: [{ ok: false, code: "55006" }, { ok: true }], connections: [autovacuum] });
    await dropTemporaryDatabase(admin, NAME, "pw", options);
    expect(calls).toEqual([PLAIN, TEMPORARY_DATABASE_CONNECTIONS_SQL, PLAIN]);
  });

  it("cliente do papel de testes JUNTO com processo interno: sem FORCE (o FORCE recusaria encerrar o processo de outro papel)", async () => {
    const { admin, calls } = scriptedAdmin({ plain: [{ ok: false, code: "55006" }], connections: [client("torres_test"), autovacuum] });
    const error = await failure(dropTemporaryDatabase(admin, NAME, "pw", options));
    expect(calls).not.toContain(FORCE);
    expect(error.message).toContain("tipo=autovacuum worker");
  });

  it("papel de login diferente de torres_test: nunca usa FORCE, mesmo com conexões só desse papel", async () => {
    const { admin, calls } = scriptedAdmin({ plain: [{ ok: false, code: "55006" }], connections: [client("outro_login")] });
    await failure(dropTemporaryDatabase(admin, NAME, "pw", { ...options, loginRole: "outro_login" }));
    expect(calls).not.toContain(FORCE);
  });

  it("falha persistente: sem cliente, o segundo DROP sem FORCE também falha → erro com os dois SQLSTATE", async () => {
    const { admin } = scriptedAdmin({ plain: [{ ok: false, code: "55006" }, { ok: false, code: "55006" }], connections: [autovacuum] });
    const error = await failure(dropTemporaryDatabase(admin, NAME, "pw", options));
    expect(error.message).toContain("DROP sem FORCE falhou duas vezes (SQLSTATE 55006, 55006)");
  });

  it("falha persistente: o FORCE (permitido) também falha → erro com os dois SQLSTATE, sem nova tentativa", async () => {
    const { admin, calls } = scriptedAdmin({ plain: [{ ok: false, code: "55006" }], force: [{ ok: false, code: "42501" }], connections: [client("torres_test")] });
    const error = await failure(dropTemporaryDatabase(admin, NAME, "pw", options));
    expect(error.message).toContain("(SQLSTATE 55006) e com FORCE também (SQLSTATE 42501)");
    expect(calls.filter((call) => call === FORCE)).toHaveLength(1);
  });

  it("sem dados sensíveis: só papel, tipo, aplicação e estado (saneados); nunca a mensagem do servidor, SQL, endereço ou pid", async () => {
    const { admin } = scriptedAdmin({
      plain: [{ ok: false, code: "55006" }],
      connections: [
        client("outro\npapel", {
          application_name: `x`.repeat(200),
          query: `SELECT '${SECRET}'`,
          client_addr: "203.0.113.9",
          pid: 4242,
          usesysid: 99,
        }),
      ],
    });
    const error = await failure(dropTemporaryDatabase(admin, NAME, "pw", options));
    for (const forbidden of [SECRET, "203.0.113.9", "4242", "SELECT", "\n"]) expect(error.message).not.toContain(forbidden);
    expect(error.message).toContain("papel=outro?papel");
    expect(error.connections[0]!.applicationName).toHaveLength(64);
    expect(Object.keys(error.connections[0]!).sort()).toEqual(["applicationName", "backendType", "role", "state"]);
    // A consulta de diagnóstico não pede texto de consulta, endereço, pid nem horário.
    expect(TEMPORARY_DATABASE_CONNECTIONS_SQL).not.toMatch(/\bquery\b|client_addr|\bpid\s+AS|backend_start|xact_start/);
  });
});
