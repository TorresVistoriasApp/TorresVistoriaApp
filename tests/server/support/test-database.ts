import { randomBytes } from "node:crypto";
import pg from "pg";

/**
 * Destino PostgreSQL dos testes de integração (P1.3.3C.1). SÓ PARA TESTES.
 *
 * Por que não repassar `TORRES_TEST_DATABASE_URL` ao `pg`:
 * o driver obedece parâmetros de consulta como `?host=` e `?hostaddr=`, que
 * trocam o destino real mesmo quando o hostname da URL parece local
 * (`postgresql://u@localhost/db?host=outro-servidor`). Olhar só o hostname não
 * basta. Aqui a URL é validada e DESMONTADA em campos explícitos:
 *
 * - esquema `postgres:`/`postgresql:`; sem fragmento;
 * - NENHUM parâmetro de consulta é aceito (nem `host`, `hostaddr`, `service`,
 *   nem desconhecidos, nem repetidos): nenhum é necessário para o PostgreSQL
 *   local de testes (TLS desligado de forma explícita, sem opções extras);
 * - hostname exatamente `localhost`, `127.0.0.1` ou `[::1]`; `localhost` vira
 *   `127.0.0.1` literal, sem passar pelo resolvedor nem pelo arquivo hosts;
 * - usuário obrigatório; banco com nome simples.
 *
 * As conexões recebem `{ host, port, user, password, database }` explícitos
 * (com host preenchido o `pg` não consulta PGHOST/PGPORT), e as URLs entregues
 * ao código da API (`DATABASE_URL`) são remontadas a partir desses campos,
 * sem parâmetros. Mensagens de recusa nunca contêm a URL nem credenciais.
 */

export interface LocalTestTarget {
  /** Endereço literal de loopback (nunca um nome a resolver). */
  host: "127.0.0.1" | "::1";
  port: number;
  user: string;
  password: string;
  /** Banco ao qual a conexão administrativa se liga (ex.: torres_dev). Os testes não escrevem nele. */
  database: string;
}

export type TestDatabaseResolution =
  | { status: "absent" }
  | { status: "rejected"; reason: string }
  | { status: "ok"; target: LocalTestTarget };

const LOOPBACK: ReadonlyMap<string, LocalTestTarget["host"]> = new Map([
  ["localhost", "127.0.0.1"],
  ["127.0.0.1", "127.0.0.1"],
  ["[::1]", "::1"],
]);
const REDIRECT_PARAMS = ["host", "hostaddr", "service"];
const DATABASE_NAME = /^[A-Za-z0-9_-]{1,63}$/;

const reject = (reason: string): TestDatabaseResolution => ({ status: "rejected", reason: `TORRES_TEST_DATABASE_URL: ${reason}` });

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Valida a variável de ambiente. Ausente → `absent` (testes pulados); inválida → `rejected` (testes falham). */
export function resolveTestDatabaseUrl(raw: string | undefined): TestDatabaseResolution {
  if (raw === undefined || raw.trim() === "") return { status: "absent" };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return reject("URL inválida.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return reject("não é uma URL PostgreSQL.");
  if (url.hash !== "") return reject("fragmento (#) não é aceito.");

  const params = [...url.searchParams.keys()].map((key) => key.toLowerCase());
  if (params.some((key) => REDIRECT_PARAMS.includes(key))) {
    return reject("contém parâmetro que pode redirecionar o destino (host, hostaddr ou service).");
  }
  if (params.length > 0 || url.search !== "") return reject("parâmetros de consulta não são aceitos.");

  const host = LOOPBACK.get(url.hostname.toLowerCase());
  if (!host) return reject("o destino não é local (aceitos: localhost, 127.0.0.1 ou [::1]).");

  if (url.port !== "" && !/^\d{1,5}$/.test(url.port)) return reject("porta inválida.");
  const port = url.port === "" ? 5432 : Number(url.port);
  if (port < 1 || port > 65_535) return reject("porta inválida.");

  const user = decode(url.username);
  const password = decode(url.password);
  if (!user || password === null) return reject("usuário ausente ou mal codificado.");

  const database = decode(url.pathname.replace(/^\//, ""));
  if (!database || !DATABASE_NAME.test(database)) return reject("nome de banco ausente ou inválido.");

  return { status: "ok", target: { host, port, user, password, database } };
}

/** Exige destino válido; usado no `beforeAll` (a variável presente mas recusada faz o teste FALHAR, não pular). */
export function requireTestTarget(resolution: TestDatabaseResolution): LocalTestTarget {
  if (resolution.status === "ok") return resolution.target;
  throw new Error(resolution.status === "absent" ? "TORRES_TEST_DATABASE_URL ausente." : resolution.reason);
}

/** Configuração explícita do `pg` (sem connectionString: o driver não reinterpreta nada). */
export function testClientConfig(target: LocalTestTarget, database = target.database): pg.ClientConfig {
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database,
    ssl: false,
    application_name: "torres-integration-tests",
  };
}

/** URL limpa (sem parâmetros) para o código da API, que lê `DATABASE_URL`. */
export function testDatabaseUrl(target: LocalTestTarget, database = target.database): string {
  const host = target.host === "::1" ? "[::1]" : target.host;
  const credentials = `${encodeURIComponent(target.user)}${target.password ? `:${encodeURIComponent(target.password)}` : ""}`;
  return `postgresql://${credentials}@${host}:${target.port}/${encodeURIComponent(database)}`;
}

// ---------------------------------------------------------------------------
// Bancos temporários (mesmos nomes e validações de antes: torres_<prefixo>test_<12 hex>)
// ---------------------------------------------------------------------------

export const TEMP_DATABASE_PREFIXES = ["mig", "pw", "sess", "fam", "ten", "tx", "prin", "act", "login", "tdn", "mfa", "stn", "ityp", "insp", "insl", "rrole", "mfas", "mfsv", "mfln"] as const;
export type TempDatabasePrefix = (typeof TEMP_DATABASE_PREFIXES)[number];

export function temporaryDatabaseName(prefix: TempDatabasePrefix): string {
  return `torres_${prefix}test_${randomBytes(6).toString("hex")}`;
}

/** Só nomes no padrão exato são criados ou removidos. */
export function assertTemporaryDatabaseName(name: string, prefix: TempDatabasePrefix): void {
  if (!new RegExp(`^torres_${prefix}test_[0-9a-f]{12}$`).test(name)) {
    throw new Error("Nome de banco temporário fora do padrão permitido; nada foi criado nem removido.");
  }
}

export interface TemporaryDatabase {
  name: string;
  /** URL limpa do banco temporário (para `loadConfig({ DATABASE_URL })`). */
  url: string;
  /** Configuração explícita do `pg` para o banco temporário. */
  clientConfig: pg.ClientConfig;
  /** Remove o banco (somente se o nome seguir o padrão) e encerra a conexão administrativa. */
  drop(): Promise<void>;
}

/**
 * Cria `torres_<prefixo>test_<aleatório>` pela conexão administrativa local.
 * Se a criação falhar, a conexão é encerrada antes de propagar o erro.
 */
export async function createTemporaryDatabase(target: LocalTestTarget, prefix: TempDatabasePrefix): Promise<TemporaryDatabase> {
  const name = temporaryDatabaseName(prefix);
  assertTemporaryDatabaseName(name, prefix);
  const admin = new pg.Client(testClientConfig(target));
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  let dropped = false;
  return {
    name,
    url: testDatabaseUrl(target, name),
    clientConfig: testClientConfig(target, name),
    async drop() {
      if (dropped) return;
      dropped = true;
      try {
        assertTemporaryDatabaseName(name, prefix);
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    },
  };
}
