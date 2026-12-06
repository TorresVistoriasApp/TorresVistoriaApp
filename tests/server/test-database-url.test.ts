import { describe, expect, it } from "vitest";
import {
  assertTemporaryDatabaseName,
  requireTestTarget,
  resolveTestDatabaseUrl,
  temporaryDatabaseName,
  testClientConfig,
  testDatabaseUrl,
  TEMP_DATABASE_PREFIXES,
} from "./support/test-database.ts";

/**
 * P1.3.3C.1 — validação do destino dos testes de integração. Só URLs
 * SINTÉTICAS; nenhuma conexão é aberta.
 */

const SECRET = "senha-sintetica-nao-real";
const base = (rest: string, host = "localhost:55432") => `postgresql://usuario_teste:${SECRET}@${host}/torres_dev${rest}`;

const rejectedReason = (raw: string) => {
  const resolution = resolveTestDatabaseUrl(raw);
  expect(resolution.status, raw).toBe("rejected");
  return resolution.status === "rejected" ? resolution.reason : "";
};

describe("resolveTestDatabaseUrl: recusas", () => {
  it.each([
    ["localhost com ?host= para outro servidor", base("?host=servidor-remoto.exemplo.test")],
    ["localhost com ?host= codificado", base("?%68ost=servidor-remoto.exemplo.test")],
    ["localhost com ?HOST= em maiúsculas", base("?HOST=servidor-remoto.exemplo.test")],
    ["localhost com ?hostaddr= para outro IP", base("?hostaddr=203.0.113.10")],
    ["127.0.0.1 com ?hostaddr=", base("?hostaddr=198.51.100.7", "127.0.0.1:55432")],
    ["parâmetro service", base("?service=producao")],
    ["host junto com outro parâmetro", base("?sslmode=disable&host=servidor-remoto.exemplo.test")],
  ])("%s → recusada por redirecionamento", (_label, raw) => {
    expect(rejectedReason(raw)).toBe(
      "TORRES_TEST_DATABASE_URL: contém parâmetro que pode redirecionar o destino (host, hostaddr ou service).",
    );
  });

  it.each([
    ["parâmetro desconhecido", base("?application_name=x")],
    ["sslmode (desnecessário: TLS desligado explicitamente)", base("?sslmode=disable")],
    ["options (poderia alterar a sessão)", base("?options=-c%20search_path%3Dpublic")],
    ["port na consulta", base("?port=5433")],
    ["parâmetros duplicados", base("?sslmode=disable&sslmode=require")],
    ["consulta vazia com separador", base("?&")],
    ["user/password na consulta", base("?user=outro&password=x")],
  ])("%s → recusada", (_label, raw) => {
    expect(rejectedReason(raw)).toBe("TORRES_TEST_DATABASE_URL: parâmetros de consulta não são aceitos.");
  });

  it.each([
    ["hostname externo", base("", "db.exemplo.test:5432")],
    ["Supabase", base("", "db.projeto.supabase.co:5432")],
    ["IP privado", base("", "10.0.0.5:5432")],
    ["outro loopback IPv4", base("", "127.0.0.2:5432")],
    ["127.1 abreviado", base("", "127.1:5432")],
    ["IPv4 mapeado em IPv6", base("", "[::ffff:127.0.0.1]:5432")],
    ["localhost com ponto final", base("", "localhost.:5432")],
    ["subdomínio parecido", base("", "localhost.exemplo.test:5432")],
    ["hostname codificado", base("", "%6Cocalhost:5432")],
    ["socket Unix", base("", "%2Fvar%2Frun%2Fpostgresql")],
  ])("%s → recusada (não local)", (_label, raw) => {
    expect(rejectedReason(raw)).toBe("TORRES_TEST_DATABASE_URL: o destino não é local (aceitos: localhost, 127.0.0.1 ou [::1]).");
  });

  it.each([
    ["esquema http", "http://usuario@localhost:5432/torres_dev", "não é uma URL PostgreSQL."],
    ["texto qualquer", "não é url", "URL inválida."],
    ["fragmento", base("#x"), "fragmento (#) não é aceito."],
    ["sem usuário", `postgresql://localhost:5432/torres_dev`, "usuário ausente ou mal codificado."],
    ["sem banco", `postgresql://usuario@localhost:5432/`, "nome de banco ausente ou inválido."],
    ["banco com barra", `postgresql://usuario@localhost:5432/a/b`, "nome de banco ausente ou inválido."],
    ["banco com aspas", `postgresql://usuario@localhost:5432/a%22b`, "nome de banco ausente ou inválido."],
    // O próprio parser WHATWG recusa porta acima de 65535.
    ["porta fora do intervalo", `postgresql://usuario@localhost:70000/torres_dev`, "URL inválida."],
  ])("%s → recusada", (_label, raw, reason) => {
    expect(rejectedReason(raw)).toBe(`TORRES_TEST_DATABASE_URL: ${reason}`);
  });

  it("mensagens nunca contêm a URL, a senha ou o destino recusado", () => {
    for (const raw of [
      base("?host=servidor-remoto.exemplo.test"),
      base("?hostaddr=203.0.113.10"),
      base("", "db.exemplo.test:5432"),
      base("?application_name=x"),
    ]) {
      const reason = rejectedReason(raw);
      for (const fragment of [SECRET, "usuario_teste", "servidor-remoto", "203.0.113.10", "db.exemplo.test", raw]) {
        expect(reason).not.toContain(fragment);
      }
    }
  });

  it("requireTestTarget falha (não pula) quando a variável existe mas é recusada", () => {
    expect(() => requireTestTarget(resolveTestDatabaseUrl(base("?host=servidor-remoto.exemplo.test")))).toThrow(
      /^TORRES_TEST_DATABASE_URL: contém parâmetro/,
    );
  });
});

describe("resolveTestDatabaseUrl: aceitos", () => {
  it("ausente ou vazia → absent (testes pulados, como no CI)", () => {
    expect(resolveTestDatabaseUrl(undefined)).toEqual({ status: "absent" });
    expect(resolveTestDatabaseUrl("  ")).toEqual({ status: "absent" });
  });

  it.each([
    ["localhost (vira 127.0.0.1 literal, sem resolvedor)", base(""), "127.0.0.1", 55432],
    ["LOCALHOST em maiúsculas", base("", "LOCALHOST:55432"), "127.0.0.1", 55432],
    ["127.0.0.1", base("", "127.0.0.1:55432"), "127.0.0.1", 55432],
    ["[::1]", base("", "[::1]:55432"), "::1", 55432],
    ["porta padrão", base("", "localhost"), "127.0.0.1", 5432],
    ["esquema postgres:", `postgres://usuario_teste:${SECRET}@127.0.0.1:55432/torres_dev`, "127.0.0.1", 55432],
    ["'?' sem parâmetros", base("?"), "127.0.0.1", 55432],
  ])("%s", (_label, raw, host, port) => {
    expect(resolveTestDatabaseUrl(raw)).toEqual({
      status: "ok",
      target: { host, port, user: "usuario_teste", password: SECRET, database: "torres_dev" },
    });
  });

  it("credenciais codificadas são decodificadas; sem senha é aceito", () => {
    const resolution = resolveTestDatabaseUrl("postgresql://us%40er:p%3As%2Fw@127.0.0.1:55432/torres_dev");
    expect(resolution).toMatchObject({ status: "ok", target: { user: "us@er", password: "p:s/w" } });
    expect(resolveTestDatabaseUrl("postgresql://usuario@127.0.0.1/torres_dev")).toMatchObject({
      status: "ok",
      target: { password: "" },
    });
  });
});

describe("configuração entregue ao pg e à API", () => {
  const target = requireTestTarget(resolveTestDatabaseUrl(base("")));

  it("conexão com campos explícitos, sem connectionString e com host literal", () => {
    const config = testClientConfig(target, "torres_sesstest_0123456789ab");
    expect(config).toEqual({
      host: "127.0.0.1",
      port: 55432,
      user: "usuario_teste",
      password: SECRET,
      database: "torres_sesstest_0123456789ab",
      ssl: false,
      application_name: "torres-integration-tests",
    });
    expect(config).not.toHaveProperty("connectionString");
  });

  it("URL remontada para a API: sem parâmetros e revalidável para o mesmo destino", () => {
    for (const raw of [base(""), base("", "[::1]:55432"), "postgresql://us%40er:p%3As%2Fw@127.0.0.1:55432/torres_dev"]) {
      const original = requireTestTarget(resolveTestDatabaseUrl(raw));
      const rebuilt = testDatabaseUrl(original, "torres_famtest_0123456789ab");
      expect(rebuilt).not.toContain("?");
      expect(resolveTestDatabaseUrl(rebuilt)).toEqual({
        status: "ok",
        target: { ...original, database: "torres_famtest_0123456789ab" },
      });
    }
  });
});

describe("bancos temporários", () => {
  it("nomes gerados seguem o padrão de cada prefixo", () => {
    for (const prefix of TEMP_DATABASE_PREFIXES) {
      const name = temporaryDatabaseName(prefix);
      expect(name).toMatch(new RegExp(`^torres_${prefix}test_[0-9a-f]{12}$`));
      expect(() => assertTemporaryDatabaseName(name, prefix)).not.toThrow();
    }
  });

  it.each([
    ["torres_dev", "sess"],
    ["postgres", "sess"],
    ["torres_sesstest_0123456789ab; DROP DATABASE torres_dev", "sess"],
    ["torres_sesstest_0123456789AB", "sess"],
    ["torres_sesstest_0123456789a", "sess"],
    ["torres_pwtest_0123456789ab", "sess"],
  ] as const)("%s não é aceito como temporário de %s", (name, prefix) => {
    expect(() => assertTemporaryDatabaseName(name, prefix)).toThrow(/fora do padrão permitido/);
  });
});
