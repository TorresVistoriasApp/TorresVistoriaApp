import pg from "pg";
import { toDatabaseError } from "./postgres.ts";

/**
 * Trava consultiva de SESSÃO do PostgreSQL (P1.6.8), para impedir duas execuções simultâneas de uma rotina
 * (ex.: a manutenção das fotos), mesmo em máquinas diferentes.
 *
 * Por que fora do `Database`: a guarda de SQL recusa travas de sessão no pool e nas transações (elas
 * sobreviveriam à devolução da conexão). Aqui a trava vive numa conexão PRÓPRIA, usada só para isso:
 * `pg_try_advisory_lock` (sem espera) ao começar e `pg_advisory_unlock` + encerramento ao terminar. Se o
 * processo cair ou a conexão se perder, o servidor libera a trava sozinho; `isLost()` avisa o chamador para
 * parar de começar trabalho novo.
 *
 * Nenhuma credencial ou URL sai daqui: erros viram `DatabaseUnavailableError`/`DatabaseQueryError` (só SQLSTATE).
 */

export interface SessionAdvisoryLock {
  /** `true` se obteve a trava; `false` se outra sessão a tem. Lança se o banco não responder. */
  tryAcquire(): Promise<boolean>;
  /** A conexão que segura a trava caiu: a trava pode já estar com outra execução. */
  isLost(): boolean;
  /** Libera e encerra a conexão. Idempotente; nunca lança. */
  release(): Promise<void>;
}

/** Cliente mínimo (o `pg.Client` real ou um substituto de teste). */
export interface AdvisoryLockClient {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
  on(event: "error" | "end", listener: (...args: unknown[]) => void): unknown;
}

/** Chave de 64 bits (texto decimal, para não perder precisão no JavaScript). */
const LOCK_KEY_PATTERN = /^-?[1-9][0-9]{0,18}$/;

export function createSessionAdvisoryLock(options: {
  key: string;
  clientConfig: pg.ClientConfig;
  createClient?: (config: pg.ClientConfig) => AdvisoryLockClient;
}): SessionAdvisoryLock {
  if (!LOCK_KEY_PATTERN.test(options.key)) throw new RangeError("Chave de trava consultiva inválida.");
  const create = options.createClient ?? ((config: pg.ClientConfig) => new pg.Client(config) as unknown as AdvisoryLockClient);
  let client: AdvisoryLockClient | null = null;
  let lost = false;

  async function close(target: AdvisoryLockClient): Promise<void> {
    await target.end().catch(() => undefined);
  }

  return {
    async tryAcquire() {
      if (client) throw new Error("Trava consultiva já obtida por esta instância.");
      lost = false;
      const candidate = create(options.clientConfig);
      // Sem listener, um erro na conexão ociosa derrubaria o processo.
      candidate.on("error", () => {
        if (client === candidate) lost = true;
      });
      candidate.on("end", () => {
        if (client === candidate) lost = true;
      });
      try {
        await candidate.connect();
      } catch (error) {
        await close(candidate);
        throw toDatabaseError(error);
      }
      try {
        const result = await candidate.query("SELECT pg_try_advisory_lock($1::bigint) AS locked", [options.key]);
        if (result.rows[0]?.locked === true) {
          client = candidate;
          return true;
        }
        await close(candidate);
        return false;
      } catch (error) {
        await close(candidate);
        throw toDatabaseError(error);
      }
    },
    isLost: () => lost,
    async release() {
      const held = client;
      client = null;
      if (!held) return;
      try {
        await held.query("SELECT pg_advisory_unlock($1::bigint)", [options.key]);
      } catch {
        // Encerrar a conexão libera a trava de qualquer forma.
      }
      await close(held);
    },
  };
}
