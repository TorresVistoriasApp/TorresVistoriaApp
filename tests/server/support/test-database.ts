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

export const TEMP_DATABASE_PREFIXES = ["mig", "pw", "sess", "fam", "ten", "tx", "prin", "act", "login", "tdn", "mfa", "stn", "ityp", "insp", "insl", "rrole", "mfas", "mfsv", "mfln", "selv", "sesm", "mfhm", "mfbe"] as const;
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

/**
 * Papel de LOGIN dos testes. Nenhum privilégio extra: o dono do banco temporário pode encerrar as próprias
 * conexões; as de outros papéis, nunca.
 */
export const TEST_LOGIN_ROLE = "torres_test";

/**
 * Papéis de login autorizados a encerrar as PRÓPRIAS conexões na limpeza: o de sempre e o papel temporário da
 * homologação do MFA (P1.5.3.7), que só existe enquanto ela durar. Nenhum outro nome.
 */
export const CLEANUP_LOGIN_ROLES: readonly string[] = Object.freeze([TEST_LOGIN_ROLE, "torres_homolog_mfa"]);

/** Conexão restante num banco temporário, só com campos não sensíveis (nunca SQL, endereço ou credencial). */
export interface TemporaryDatabaseConnection {
  role: string;
  backendType: string;
  applicationName: string;
  state: string;
}

export class TemporaryDatabaseDropError extends Error {
  readonly database: string;
  readonly connections: readonly TemporaryDatabaseConnection[];

  constructor(database: string, reason: string, connections: readonly TemporaryDatabaseConnection[]) {
    const summary = connections.length === 0 ? "nenhuma conexão restante" : connections.map(describeConnection).join("; ");
    super(`Banco temporário ${database} não removido: ${reason}. Conexões restantes: ${summary}. Nada foi encerrado à força.`);
    this.name = "TemporaryDatabaseDropError";
    this.database = database;
    this.connections = connections;
  }
}

/** Executor mínimo da limpeza (a conexão administrativa; nos testes unitários, um dublê). */
export interface TemporaryDatabaseAdmin {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Texto curto e sem caracteres de controle (nomes vindos do servidor). */
function sanitizeLabel(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 64);
  return clean === "" ? "-" : clean;
}

function describeConnection(connection: TemporaryDatabaseConnection): string {
  return `papel=${connection.role} tipo=${connection.backendType} aplicação=${connection.applicationName} estado=${connection.state}`;
}

/** Só o SQLSTATE (nunca a mensagem do servidor, que pode citar objetos). */
function sqlStateOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "desconhecido";
}

/**
 * Conexões restantes no banco, exceto a própria. Só papel, tipo de processo, aplicação e estado: nada de
 * texto de consulta, endereço, pid ou horário.
 */
export const TEMPORARY_DATABASE_CONNECTIONS_SQL = `SELECT coalesce(usename::text, '') AS role, coalesce(backend_type, '') AS backend_type,
       coalesce(application_name, '') AS application_name, coalesce(state, '') AS state
  FROM pg_catalog.pg_stat_activity
 WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()
 ORDER BY 1, 2, 3, 4`;

const CLIENT_BACKEND = "client backend";

/**
 * Remove um banco temporário (nome validado antes de qualquer comando):
 * 1. `DROP DATABASE` SEM `FORCE`: o caso normal. O próprio PostgreSQL encerra o autovacuum do banco.
 * 2. Se falhar, lista as conexões restantes (só campos não sensíveis).
 *    - Sem conexão de cliente (ex.: só autovacuum): nova tentativa SEM `FORCE`; autovacuum nunca justifica
 *      `FORCE` (que, aliás, recusa encerrar processos de outro papel com 42501).
 *    - Clientes, todos do papel de login dos testes e nenhum outro tipo de processo: `WITH (FORCE)` encerra
 *      só essas conexões (do próprio dono).
 *    - Qualquer conexão de outro papel ou de outro tipo: nada é encerrado; erro diagnóstico.
 * 3. Falha persistente: erro diagnóstico com os SQLSTATE e o resumo das conexões.
 */
export async function dropTemporaryDatabase(
  admin: TemporaryDatabaseAdmin,
  name: string,
  prefix: TempDatabasePrefix,
  options: { loginRole: string; retryDelayMs?: number },
): Promise<void> {
  assertTemporaryDatabaseName(name, prefix);
  const plain = `DROP DATABASE IF EXISTS ${name}`;
  let firstState: string;
  try {
    await admin.query(plain);
    return;
  } catch (error) {
    firstState = sqlStateOf(error);
  }

  const connections: TemporaryDatabaseConnection[] = (await admin.query(TEMPORARY_DATABASE_CONNECTIONS_SQL, [name])).rows.map((row) => ({
    role: sanitizeLabel(row.role),
    backendType: sanitizeLabel(row.backend_type),
    applicationName: sanitizeLabel(row.application_name),
    state: sanitizeLabel(row.state),
  }));
  const clients = connections.filter((connection) => connection.backendType === CLIENT_BACKEND);
  const others = connections.filter((connection) => connection.backendType !== CLIENT_BACKEND);

  if (clients.length === 0) {
    // Sem cliente (nenhuma conexão ou só processos internos): nova tentativa normal, sem FORCE.
    await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 500));
    try {
      await admin.query(plain);
      return;
    } catch (error) {
      throw new TemporaryDatabaseDropError(name, `DROP sem FORCE falhou duas vezes (SQLSTATE ${firstState}, ${sqlStateOf(error)})`, connections);
    }
  }

  // Só conexões do MESMO papel que está limpando, e só se ele for um dos autorizados.
  const ownOnly =
    CLEANUP_LOGIN_ROLES.includes(options.loginRole) && others.length === 0 && clients.every((client) => client.role === options.loginRole);
  if (!ownOnly) {
    throw new TemporaryDatabaseDropError(
      name,
      `DROP sem FORCE falhou (SQLSTATE ${firstState}) e há conexão de outro papel ou processo que a limpeza não pode encerrar`,
      connections,
    );
  }
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } catch (error) {
    throw new TemporaryDatabaseDropError(name, `DROP sem FORCE falhou (SQLSTATE ${firstState}) e com FORCE também (SQLSTATE ${sqlStateOf(error)})`, connections);
  }
}

export interface TemporaryDatabase {
  name: string;
  /** URL limpa do banco temporário (para `loadConfig({ DATABASE_URL })`). */
  url: string;
  /** Configuração explícita do `pg` para o banco temporário. */
  clientConfig: pg.ClientConfig;
  /**
   * Remove o banco (somente se o nome seguir o padrão) e encerra a conexão administrativa. Sem FORCE no caso
   * normal; ver `dropTemporaryDatabase`.
   */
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
        await dropTemporaryDatabase(admin, name, prefix, { loginRole: target.user });
      } finally {
        await admin.end();
      }
    },
  };
}
