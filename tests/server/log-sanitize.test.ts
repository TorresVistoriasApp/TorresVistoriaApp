import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import {
  REDACTED,
  isSensitiveKey,
  sanitizeValue,
  scrubString,
  serializeError,
} from "../../server/src/infra/logging/sanitize.ts";

/** Valores fictícios que nunca podem aparecer na saída de logs. */
const SECRETS = {
  cpf: "123.456.789-09",
  cpfDigits: "12345678909",
  cnpj: "12.345.678/0001-95",
  email: "cliente.ficticio@exemplo.test",
  password: "S3nh@Fict1c1a",
  accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaWN0aWNpbyJ9.assinaturaFicticia123",
  refreshToken: "rt_ficticio_0123456789abcdefghijklmnopqrstuv",
  cookie: "sessao=cookieFicticio987",
  sql: "SELECT * FROM consumer_profiles WHERE cpf = '12345678909'",
  dbUrl: "postgresql://usuario_ficticio:senhaBancoFicticia@db.exemplo.test:5432/torres",
};

function expectNoSecrets(output: string) {
  for (const [name, value] of Object.entries(SECRETS)) {
    expect(output, `vazou ${name}`).not.toContain(value);
  }
  expect(output).not.toContain("senhaBancoFicticia");
  expect(output).not.toContain("cookieFicticio987");
  expect(output).not.toContain("consumer_profiles WHERE");
}

/** Erro no formato do driver `pg`: propriedades extras com valores reais. */
function pgLikeError() {
  const error = new Error(`duplicate key value violates unique constraint "consumer_profiles_cpf_key"`);
  Object.assign(error, {
    code: "23505",
    detail: `Key (cpf)=(${SECRETS.cpfDigits}) already exists.`,
    query: SECRETS.sql,
    parameters: [SECRETS.cpfDigits, SECRETS.email],
    where: `SQL statement "${SECRETS.sql}"`,
    table: "consumer_profiles",
  });
  return error;
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function createLoggedApp(env: Record<string, string> = {}) {
  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "test", API_LOG_LEVEL: "trace", ...env }),
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);
  return { app, output: () => lines.join("") };
}

describe("A2 — logs pela aplicação real", () => {
  it("erro do PostgreSQL não vaza detail, query, parâmetros nem SQL", async () => {
    const { app, output } = await createLoggedApp();
    app.get("/__test/pg", async () => {
      throw pgLikeError();
    });
    await app.inject({ method: "GET", url: "/__test/pg" });

    const text = output();
    expectNoSecrets(text);
    const line = JSON.parse(text.trim().split("\n").find((l) => l.includes("unhandled error"))!);
    expect(line.err).toMatchObject({ type: "Error", code: "23505" });
    expect(Object.keys(line.err).sort()).toEqual(["code", "message", "stack", "type"]);
    expect(line.err.stack).not.toContain("duplicate key");
  });

  it("mensagem de erro com dados pessoais e tokens é mascarada e truncada", async () => {
    const { app, output } = await createLoggedApp();
    app.get("/__test/msg", async () => {
      throw new Error(
        `falha para ${SECRETS.email} cpf ${SECRETS.cpf} token=${SECRETS.refreshToken} ` +
          `Bearer ${SECRETS.accessToken} ${SECRETS.dbUrl} ${"palavra ".repeat(250)}`,
      );
    });
    await app.inject({ method: "GET", url: "/__test/msg" });
    const text = output();
    expectNoSecrets(text);
    expect(text).toContain("[truncated]");
    expect(text).not.toContain("palavra ".repeat(60));
  });

  it("objetos aninhados com corpo, credenciais e documentos são redigidos", async () => {
    const { app, output } = await createLoggedApp();
    // Rota de teste de logs, sem sessão: isenção explícita de CSRF (P1.3.3B).
    const csrfExempt = { reason: "teste de sanitização de logs, sem sessão" };
    app.post("/__test/nested", { config: { auth: { csrfExempt } } }, async (request) => {
      request.log.info(
        {
          body: request.body,
          context: {
            user: { password: SECRETS.password, cpf: SECRETS.cpf, profile: { email: SECRETS.email } },
            session: { accessToken: SECRETS.accessToken, refresh_token: SECRETS.refreshToken },
            headers: { authorization: `Bearer ${SECRETS.accessToken}`, cookie: SECRETS.cookie },
            documento: SECRETS.cnpj,
          },
          note: `consulta ${SECRETS.sql}`,
        },
        `tentativa de ${SECRETS.email}`,
      );
      return { ok: true };
    });
    await app.inject({
      method: "POST",
      url: "/__test/nested",
      payload: { user: { password: SECRETS.password, document: SECRETS.cpf, email: SECRETS.email } },
    });
    const text = output();
    expectNoSecrets(text);
    expect(text).toContain(REDACTED);
  });

  it("logar o próprio Error como primeiro argumento usa o serializador seguro", async () => {
    const { app, output } = await createLoggedApp();
    app.log.error(pgLikeError());
    expectNoSecrets(output());
  });

  it("cabeçalhos e query string da requisição nunca aparecem", async () => {
    const { app, output } = await createLoggedApp();
    await app.inject({
      method: "GET",
      url: `/health?cpf=${SECRETS.cpfDigits}&token=${SECRETS.refreshToken}`,
      headers: { authorization: `Bearer ${SECRETS.accessToken}`, cookie: SECRETS.cookie },
    });
    expectNoSecrets(output());
  });
});

describe("serializeError", () => {
  it("usa lista fechada de campos", () => {
    const serialized = serializeError(pgLikeError());
    expect(Object.keys(serialized).sort()).toEqual(["code", "message", "stack", "type"]);
    expectNoSecrets(JSON.stringify(serialized));
  });

  it("serializa causa com a mesma política e limita profundidade", () => {
    const outer = new Error("falha externa", { cause: pgLikeError() });
    const serialized = serializeError(outer);
    expect(serialized.cause?.code).toBe("23505");
    expectNoSecrets(JSON.stringify(serialized));
  });

  it("trata valores que não são erros sem serializá-los", () => {
    expect(serializeError(SECRETS.password)).toEqual({ type: "string", message: "[non-error value thrown]" });
    expect(serializeError({ password: SECRETS.password })).toEqual({
      type: "object",
      message: "[non-error value thrown]",
    });
  });

  it("descarta code e type fora do formato de identificador", () => {
    const error = Object.assign(new Error("x"), { code: `code ${SECRETS.email}` });
    expect(serializeError(error).code).toBeUndefined();
  });
});

describe("scrubString", () => {
  it.each([
    ["CPF formatado", `cpf ${SECRETS.cpf}`, SECRETS.cpf],
    ["CPF sem formatação", `cpf ${SECRETS.cpfDigits}`, SECRETS.cpfDigits],
    ["CNPJ", `cnpj ${SECRETS.cnpj}`, SECRETS.cnpj],
    ["e-mail", `de ${SECRETS.email}`, SECRETS.email],
    ["JWT", `token ${SECRETS.accessToken}`, SECRETS.accessToken],
    ["senha chave=valor", `password=${SECRETS.password}`, SECRETS.password],
    ["refresh token", `refresh_token: ${SECRETS.refreshToken}`, SECRETS.refreshToken],
    ["credencial em URL", SECRETS.dbUrl, "senhaBancoFicticia"],
    ["SQL", `erro ao executar ${SECRETS.sql}`, "consumer_profiles WHERE"],
  ])("mascara %s", (_name, input, secret) => {
    expect(scrubString(input)).not.toContain(secret);
  });

  it("preserva texto comum", () => {
    expect(scrubString("Rota não encontrada.")).toBe("Rota não encontrada.");
  });
});

describe("sanitizeValue", () => {
  it("redige chaves sensíveis em qualquer nível e variação de nome", () => {
    for (const key of ["password", "userPassword", "senha", "accessToken", "refresh_token", "Authorization",
      "set-cookie", "cpf", "cpfTitular", "document", "e-mail", "email", "body", "detail", "query"]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    expect(isSensitiveKey("statusCode")).toBe(false);
    expect(isSensitiveKey("method")).toBe(false);
  });

  it("limita profundidade, arrays e ciclos", () => {
    const cyclic: Record<string, unknown> = { name: "a" };
    cyclic.self = cyclic;
    const result = sanitizeValue({
      cyclic,
      deep: { a: { b: { c: { d: { e: "fundo" } } } } },
      list: Array.from({ length: 30 }, (_, i) => i),
    }) as Record<string, unknown>;
    expect(JSON.stringify(result)).toContain("[circular]");
    expect(JSON.stringify(result)).toContain("[depth limit]");
    expect((result.list as unknown[]).length).toBe(21);
  });

  it("não serializa binários", () => {
    expect(sanitizeValue(Buffer.from(SECRETS.password))).toBe("[binary]");
  });
});
