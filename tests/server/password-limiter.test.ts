import { describe, expect, it } from "vitest";
import {
  createOperationLimiter,
  PasswordHashOverloadedError,
} from "../../server/src/modules/auth/password/operation-limiter.ts";

/** P1.3.2B — semáforo com fila limitada das operações de senha. */

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("createOperationLimiter", () => {
  it("valida as opções", () => {
    expect(() => createOperationLimiter({ maxConcurrent: 0, maxQueued: 1 })).toThrow(RangeError);
    expect(() => createOperationLimiter({ maxConcurrent: 1.5, maxQueued: 1 })).toThrow(RangeError);
    expect(() => createOperationLimiter({ maxConcurrent: 1, maxQueued: -1 })).toThrow(RangeError);
    expect(() => createOperationLimiter({ maxConcurrent: 1, maxQueued: 0 })).not.toThrow();
  });

  it("limita operações simultâneas e enfileira o excedente em ordem (FIFO)", async () => {
    const limiter = createOperationLimiter({ maxConcurrent: 2, maxQueued: 10 });
    const gates = Array.from({ length: 5 }, () => deferred());
    const started: number[] = [];
    const runs = gates.map((gate, index) =>
      limiter.run(async () => {
        started.push(index);
        await gate.promise;
        return index;
      }),
    );
    await tick();
    expect(started).toEqual([0, 1]);
    expect(limiter.stats()).toEqual({ active: 2, queued: 3 });

    gates[1]!.resolve();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    expect(limiter.stats()).toEqual({ active: 2, queued: 2 });

    for (const gate of gates) gate.resolve();
    await expect(Promise.all(runs)).resolves.toEqual([0, 1, 2, 3, 4]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(limiter.stats()).toEqual({ active: 0, queued: 0 });
  });

  it("fila cheia: rejeita imediatamente, sem executar a operação", async () => {
    const limiter = createOperationLimiter({ maxConcurrent: 1, maxQueued: 2 });
    const gate = deferred();
    const running = [0, 1, 2].map(() => limiter.run(() => gate.promise));
    await tick();
    expect(limiter.stats()).toEqual({ active: 1, queued: 2 });

    let executed = false;
    const rejected = limiter.run(async () => {
      executed = true;
    });
    await expect(rejected).rejects.toBeInstanceOf(PasswordHashOverloadedError);
    await expect(rejected).rejects.toMatchObject({ statusCode: 503, code: "PASSWORD_HASH_OVERLOADED" });
    expect(executed).toBe(false);
    expect(limiter.stats()).toEqual({ active: 1, queued: 2 });

    gate.resolve();
    await Promise.all(running);
    expect(limiter.stats()).toEqual({ active: 0, queued: 0 });
  });

  it("maxQueued 0: só executa até o limite, sem fila", async () => {
    const limiter = createOperationLimiter({ maxConcurrent: 1, maxQueued: 0 });
    const gate = deferred();
    const first = limiter.run(() => gate.promise);
    await expect(limiter.run(async () => undefined)).rejects.toBeInstanceOf(PasswordHashOverloadedError);
    gate.resolve();
    await first;
  });

  it("libera a vaga após sucesso, rejeição e exceção síncrona", async () => {
    const limiter = createOperationLimiter({ maxConcurrent: 1, maxQueued: 0 });
    await expect(limiter.run(async () => "ok")).resolves.toBe("ok");
    expect(limiter.stats()).toEqual({ active: 0, queued: 0 });

    await expect(limiter.run(async () => Promise.reject(new Error("falha")))).rejects.toThrow("falha");
    expect(limiter.stats()).toEqual({ active: 0, queued: 0 });

    await expect(
      limiter.run(() => {
        throw new Error("síncrona");
      }),
    ).rejects.toThrow("síncrona");
    expect(limiter.stats()).toEqual({ active: 0, queued: 0 });

    // Nunca fica travado: segue aceitando depois das falhas.
    await expect(limiter.run(async () => 42)).resolves.toBe(42);
  });

  it("falha de uma operação em execução repassa a vaga para a fila", async () => {
    const limiter = createOperationLimiter({ maxConcurrent: 1, maxQueued: 5 });
    const gate = deferred();
    const failing = limiter.run(() => gate.promise);
    const queued = limiter.run(async () => "seguinte");
    await tick();
    expect(limiter.stats()).toEqual({ active: 1, queued: 1 });
    gate.reject(new Error("erro criptográfico"));
    await expect(failing).rejects.toThrow("erro criptográfico");
    await expect(queued).resolves.toBe("seguinte");
    expect(limiter.stats()).toEqual({ active: 0, queued: 0 });
  });
});
