/**
 * Semáforo com fila limitada para operações caras de senha (Argon2id).
 *
 * Motivo: `crypto.argon2` roda no threadpool do libuv (4 threads por padrão),
 * compartilhado com `fs`, `dns` e `zlib`. Sem limite, uma rajada de logins
 * ocupa todas as threads e multiplica a memória (`m` KiB por operação).
 *
 * - No máximo `maxConcurrent` operações em execução.
 * - No máximo `maxQueued` aguardando; além disso, rejeita na hora com
 *   `PasswordHashOverloadedError` (503), sem enfileirar.
 * - A vaga é liberada em `finally`: sucesso, rejeição ou exceção síncrona.
 */

export class PasswordHashOverloadedError extends Error {
  readonly statusCode = 503;
  readonly code = "PASSWORD_HASH_OVERLOADED";

  constructor() {
    super("Serviço de senhas sobrecarregado; tente novamente.");
    this.name = "PasswordHashOverloadedError";
  }
}

export interface OperationLimiterOptions {
  maxConcurrent: number;
  maxQueued: number;
}

export interface OperationLimiter {
  run<T>(operation: () => Promise<T>): Promise<T>;
  /** Contadores atuais (observabilidade e testes). */
  stats(): { active: number; queued: number };
}

export function createOperationLimiter(options: OperationLimiterOptions): OperationLimiter {
  const { maxConcurrent, maxQueued } = options;
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RangeError("maxConcurrent deve ser um inteiro >= 1.");
  }
  if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) {
    throw new RangeError("maxQueued deve ser um inteiro >= 0.");
  }

  let active = 0;
  const waiting: Array<() => void> = [];

  function acquire(): Promise<void> {
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    if (waiting.length >= maxQueued) return Promise.reject(new PasswordHashOverloadedError());
    // A vaga é transferida diretamente por `release` (active não muda na passagem).
    return new Promise((resolve) => waiting.push(resolve));
  }

  function release(): void {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }

  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await operation();
      } finally {
        release();
      }
    },
    stats: () => ({ active, queued: waiting.length }),
  };
}
