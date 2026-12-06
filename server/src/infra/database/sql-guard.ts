/**
 * Inspeção do texto SQL enviado por `tx.query` (P1.3.4C.1) e por `db.query`
 * (P1.3.4C.2), com as mesmas regras; ver `StatementScope` para a diferença.
 *
 * Objetivo: a conexão reservada de uma transação nunca pode
 * - encerrar/abrir transações ou savepoints por fora da API;
 * - executar mais de uma instrução por chamada;
 * - sair com estado de SESSÃO alterado (que sobreviveria ao COMMIT/ROLLBACK e
 *   contaminaria a próxima requisição que pegar a mesma conexão do pool).
 *
 * Como funciona: um analisador léxico percorre o texto INTEIRO reconhecendo
 * strings ('...', E'...', U&'...', B'...', X'...'), strings com cifrão
 * ($$...$$, $tag$...$tag$), identificadores entre aspas ("..."), comentários
 * de linha (-- ...) e de bloco (/* ... *\/, aninhados como no PostgreSQL).
 * O resultado é uma versão "neutralizada" do texto: comentários viram espaço,
 * strings viram '' e identificadores entre aspas viram um marcador (ou o
 * próprio nome, quando é um nome simples em minúsculas, para que
 * "set_config"(...) não escape da verificação). Só nessa versão os `;` e as
 * palavras-chave são procurados; nada dentro de strings, identificadores ou
 * comentários conta. Texto que o analisador não consegue fechar (string,
 * identificador ou comentário sem fim) é recusado (falha fechada).
 *
 * Limite conhecido: só o TEXTO é inspecionado. Funções do servidor chamadas
 * pela consulta (criadas por migrations) podem alterar estado internamente;
 * elas são código confiável, revisado junto com as migrations.
 */

export type StatementRejection =
  /** Mais de uma instrução (`;` fora de strings/comentários, exceto um único `;` final). */
  | "MULTIPLE_STATEMENTS"
  /** Texto vazio ou string/identificador/comentário sem fechamento. */
  | "MALFORMED"
  /** BEGIN, COMMIT, ROLLBACK, SAVEPOINT, RELEASE, PREPARE TRANSACTION... */
  | "CONTROL"
  /** Altera estado da sessão que sobreviveria ao fim da transação. */
  | "SESSION_STATE";

const isIdentifierChar = (char: string | undefined) => char !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(char);
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/;
const SIMPLE_LOWERCASE_NAME = /^[a-z_][a-z0-9_]*$/;
const QUOTED_PLACEHOLDER = '"q"';

/**
 * Resultado do analisador léxico. Toda string do texto vira exatamente `''` em
 * `neutral` (e nenhum outro `'` sobra), na mesma ordem de `strings`; assim a
 * n-ésima ocorrência de `''` em `neutral` é `strings[n]`.
 */
interface LexedSql {
  neutral: string;
  /** Conteúdo das strings SIMPLES ('...', sem prefixo E/U&/B/X/N); `null` para as demais e para $$...$$. */
  strings: Array<string | null>;
}

/** Texto neutralizado, ou `null` se algum elemento não foi fechado. */
export function neutralizeSql(text: string): string | null {
  return lexSql(text)?.neutral ?? null;
}

function lexSql(text: string): LexedSql | null {
  const strings: Array<string | null> = [];
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    const next = text[i + 1];

    // Comentário de linha.
    if (char === "-" && next === "-") {
      const end = text.indexOf("\n", i + 2);
      out += " ";
      i = end === -1 ? text.length : end + 1;
      continue;
    }

    // Comentário de bloco (aninhável).
    if (char === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === "/" && text[j + 1] === "*") {
          depth += 1;
          j += 2;
        } else if (text[j] === "*" && text[j + 1] === "/") {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (depth > 0) return null;
      out += " ";
      i = j;
      continue;
    }

    // String: '...' com '' como escape; E'...' também aceita barra invertida.
    if (char === "'") {
      const prefix = text[i - 1];
      const escapes = (prefix === "e" || prefix === "E") && !isIdentifierChar(text[i - 2]);
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        if (escapes && text[j] === "\\") {
          j += 2;
        } else if (text[j] === "'") {
          if (text[j + 1] === "'") {
            j += 2;
          } else {
            closed = true;
            j += 1;
            break;
          }
        } else {
          j += 1;
        }
      }
      if (!closed) return null;
      // Simples: sem prefixo (E, B, X, N, U&...) colado à aspa.
      const plain = !isIdentifierChar(prefix) && prefix !== "&";
      strings.push(plain ? text.slice(i + 1, j - 1).replaceAll("''", "'") : null);
      out += "''";
      i = j;
      continue;
    }

    // Identificador entre aspas: "..." com "" como escape.
    if (char === '"') {
      let j = i + 1;
      let name = "";
      let closed = false;
      while (j < text.length) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            name += '"';
            j += 2;
          } else {
            closed = true;
            j += 1;
            break;
          }
        } else {
          name += text[j];
          j += 1;
        }
      }
      if (!closed) return null;
      out += SIMPLE_LOWERCASE_NAME.test(name) ? ` ${name} ` : QUOTED_PLACEHOLDER;
      i = j;
      continue;
    }

    // String com cifrão: $$...$$ ou $tag$...$tag$ (não confundir com $1 nem com a$b).
    if (char === "$" && !isIdentifierChar(text[i - 1])) {
      const tag = DOLLAR_TAG.exec(text.slice(i))?.[0];
      if (tag) {
        const end = text.indexOf(tag, i + tag.length);
        if (end === -1) return null;
        strings.push(null);
        out += "''";
        i = end + tag.length;
        continue;
      }
    }

    out += char;
    i += 1;
  }
  return { neutral: out, strings };
}

const CONTROL_KEYWORDS = new Set(["BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE"]);

/**
 * Comandos cujo efeito persiste na SESSÃO depois do fim da transação.
 * SET é recusado em todas as formas (inclusive SET LOCAL/SET TRANSACTION):
 * regra simples; o contexto por transação usa `set_config(..., true)`.
 * PREPARE cobre tanto prepared statements (sessão) quanto PREPARE TRANSACTION.
 */
const SESSION_KEYWORDS = new Set(["SET", "RESET", "DISCARD", "PREPARE", "DEALLOCATE", "LISTEN", "UNLISTEN", "LOAD", "DO"]);

const CREATE_TEMPORARY = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP|TEMPORARY)\b/i;
const CURSOR_WITH_HOLD = /\bWITH\s+HOLD\b/i;
const SELECT_INTO_TEMPORARY = /\bINTO\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP|TEMPORARY)\b/i;
/** Travas consultivas de SESSÃO (as `_xact_` acabam com a transação e são permitidas). */
const SESSION_ADVISORY_LOCK = /\bpg_(?:try_)?advisory_lock(?:_shared)?\s*\(/i;
const SET_CONFIG_CALL = /\bset_config\s*\(/gi;

/**
 * Únicos parâmetros que `set_config` pode alterar, e só dentro de
 * `db.transaction`, com escopo da transação (`true`). Contexto futuro de RLS.
 */
export const ALLOWED_TRANSACTION_SETTINGS: ReadonlySet<string> = new Set(["app.account_id", "app.tenant_id"]);

/**
 * Onde a instrução vai rodar:
 * - `transaction`: conexão reservada de `db.transaction` (`tx.query`);
 * - `pool`: pool global (`db.query`), em modo autocommit.
 * As regras são as mesmas, exceto `set_config`: proibido no pool; na transação,
 * só para os nomes de `ALLOWED_TRANSACTION_SETTINGS`.
 */
export type StatementScope = "transaction" | "pool";

interface CallArgument {
  /** Texto neutralizado do argumento, sem espaços nas pontas. */
  text: string;
  /** Posição (no texto neutralizado) onde o argumento começa. */
  start: number;
}

/** Argumentos de nível superior de uma chamada, a partir do índice logo após `(`. */
function callArguments(sql: string, start: number): CallArgument[] | null {
  const args: CallArgument[] = [];
  let depth = 0;
  let argStart = start;
  const push = (end: number) => {
    const raw = sql.slice(argStart, end);
    args.push({ text: raw.trim(), start: argStart + (raw.length - raw.trimStart().length) });
  };
  for (let i = start; i < sql.length; i += 1) {
    const char = sql[i]!;
    if (char === "(" || char === "[") depth += 1;
    if (char === ")" || char === "]") {
      if (depth === 0) {
        push(i);
        return args;
      }
      depth -= 1;
    }
    if (char === "," && depth === 0) {
      push(i);
      argStart = i + 1;
    }
  }
  return null;
}

/** Quantas strings (`''` no texto neutralizado) aparecem antes de `position`. */
const stringIndexAt = (sql: string, position: number) => sql.slice(0, position).split("''").length - 1;

/**
 * Cada chamada a set_config precisa ter EXATAMENTE 3 argumentos: o nome como
 * string simples literal (sem expressão, concatenação, cast ou prefixo) igual a
 * um nome permitido, um valor qualquer e `true` LITERAL. No pool, nenhuma.
 */
function hasForbiddenSetConfig(lexed: { sql: string; strings: Array<string | null> }, scope: StatementScope): boolean {
  for (const match of lexed.sql.matchAll(SET_CONFIG_CALL)) {
    if (scope === "pool") return true;
    const args = callArguments(lexed.sql, match.index + match[0].length);
    if (!args || args.length !== 3) return true;
    const [name, , isLocal] = args as [CallArgument, CallArgument, CallArgument];
    if (isLocal.text.toLowerCase() !== "true") return true;
    if (name.text !== "''") return true;
    const literal = lexed.strings[stringIndexAt(lexed.sql, name.start)];
    if (literal === null || literal === undefined || !ALLOWED_TRANSACTION_SETTINGS.has(literal)) return true;
  }
  return false;
}

/** `null` quando a instrução pode ir para a conexão da transação. */
export function inspectTransactionStatement(text: string): StatementRejection | null {
  return inspectStatement(text, "transaction");
}

/** `null` quando a instrução pode ir ao banco no escopo indicado. */
export function inspectStatement(text: string, scope: StatementScope): StatementRejection | null {
  const lexed = lexSql(text);
  if (lexed === null) return "MALFORMED";
  const { neutral } = lexed;

  const [statement = "", ...rest] = neutral.split(";");
  // Um único `;` final (seguido só de espaços/comentários) é aceito; qualquer outro, não.
  if (rest.length > 1 || (rest.length === 1 && rest[0]!.trim() !== "")) return "MULTIPLE_STATEMENTS";

  // Sem `trimStart`: as posições continuam alinhadas com `neutral` (para achar as strings).
  const body = statement.trimEnd();
  if (body.trim() === "") return "MALFORMED";

  const keyword = /^[(\s]*([A-Za-z_]+)/.exec(body)?.[1]?.toUpperCase();
  if (keyword && CONTROL_KEYWORDS.has(keyword)) return "CONTROL";
  if (keyword && SESSION_KEYWORDS.has(keyword)) return "SESSION_STATE";

  if (CREATE_TEMPORARY.test(body.trimStart())) return "SESSION_STATE";
  if (keyword === "DECLARE" && CURSOR_WITH_HOLD.test(body)) return "SESSION_STATE";
  if ((keyword === "SELECT" || keyword === "WITH") && SELECT_INTO_TEMPORARY.test(body)) return "SESSION_STATE";
  if (SESSION_ADVISORY_LOCK.test(body)) return "SESSION_STATE";
  if (hasForbiddenSetConfig({ sql: body, strings: lexed.strings }, scope)) return "SESSION_STATE";

  return null;
}
