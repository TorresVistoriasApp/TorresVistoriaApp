import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createShutdownController,
  installProcessHandlers,
  type ClosableApp,
} from "../../server/src/infra/process/lifecycle.ts";

function fakeApp(close: () => Promise<unknown> = () => Promise.resolve()) {
  const entries: { level: string; object: Record<string, unknown>; message: string }[] = [];
  const log = {
    info: (object: Record<string, unknown>, message: string) => entries.push({ level: "info", object, message }),
    error: (object: Record<string, unknown>, message: string) => entries.push({ level: "error", object, message }),
    fatal: (object: Record<string, unknown>, message: string) => entries.push({ level: "fatal", object, message }),
  };
  const app: ClosableApp = { close: vi.fn(close), log };
  return { app, entries };
}

function manualTimer() {
  const callbacks: (() => void)[] = [];
  return {
    setTimer: vi.fn((callback: () => void) => {
      callbacks.push(callback);
      return callbacks.length;
    }),
    clearTimer: vi.fn(),
    fire: () => callbacks.forEach((callback) => callback()),
  };
}

describe("encerramento gracioso", () => {
  it("sinal fecha a aplicação e sai com 0", async () => {
    const { app } = fakeApp();
    const exit = vi.fn();
    const timer = manualTimer();
    const controller = createShutdownController({ app, exit, timeoutMs: 10_000, ...timer });

    await controller.shutdown({ kind: "signal", signal: "SIGTERM" });

    expect(app.close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(timer.setTimer).toHaveBeenCalledWith(expect.any(Function), 10_000);
    expect(timer.clearTimer).toHaveBeenCalledTimes(1);
  });

  it("força saída com 1 quando o fechamento passa do prazo", async () => {
    const { app, entries } = fakeApp(() => new Promise(() => {}));
    const exit = vi.fn();
    const timer = manualTimer();
    const controller = createShutdownController({ app, exit, timeoutMs: 10_000, ...timer });

    void controller.shutdown({ kind: "signal", signal: "SIGTERM" });
    timer.fire();

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(entries.some((entry) => entry.message.includes("timed out"))).toBe(true);
  });

  it("falha no close sai com 1 e registra erro sanitizado", async () => {
    const { app, entries } = fakeApp(() =>
      Promise.reject(Object.assign(new Error("close falhou"), { detail: "cpf 12345678909" })),
    );
    const exit = vi.fn();
    const controller = createShutdownController({ app, exit, timeoutMs: 10_000, ...manualTimer() });

    await controller.shutdown({ kind: "signal", signal: "SIGINT" });

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(JSON.stringify(entries)).not.toContain("12345678909");
  });

  it("não inicia encerramentos concorrentes; sinal repetido força saída", async () => {
    let release!: () => void;
    const { app } = fakeApp(() => new Promise<void>((resolve) => (release = resolve)));
    const exit = vi.fn();
    const controller = createShutdownController({ app, exit, timeoutMs: 10_000, ...manualTimer() });

    const first = controller.shutdown({ kind: "signal", signal: "SIGTERM" });
    expect(controller.isShuttingDown).toBe(true);
    void controller.shutdown({ kind: "fatal", event: "uncaughtException", error: new Error("outra") });
    expect(app.close).toHaveBeenCalledTimes(1);

    void controller.shutdown({ kind: "signal", signal: "SIGTERM" });
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);

    release();
    await first;
    expect(exit).toHaveBeenCalledTimes(1);
  });
});

describe("falhas fatais", () => {
  it("uncaughtException encerra com código 1 sem expor segredos", async () => {
    const { app, entries } = fakeApp();
    const exit = vi.fn();
    const controller = createShutdownController({ app, exit, timeoutMs: 10_000, ...manualTimer() });
    const proc = new EventEmitter();
    const uninstall = installProcessHandlers(proc, controller);

    proc.emit(
      "uncaughtException",
      Object.assign(new Error("boom senha=S3nh@Fict1c1a"), { query: "SELECT * FROM x WHERE a=1" }),
    );
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    const output = JSON.stringify(entries);
    expect(entries[0]).toMatchObject({ level: "fatal" });
    expect(output).not.toContain("S3nh@Fict1c1a");
    expect(output).not.toContain("SELECT");
    uninstall();
  });

  it("unhandledRejection encerra com código 1", async () => {
    const { app } = fakeApp();
    const exit = vi.fn();
    const controller = createShutdownController({ app, exit, timeoutMs: 10_000, ...manualTimer() });
    const proc = new EventEmitter();
    const uninstall = installProcessHandlers(proc, controller);

    proc.emit("unhandledRejection", new Error("rejeitada"));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    uninstall();
  });

  it("SIGTERM pelo processo sai com 0", async () => {
    const { app } = fakeApp();
    const exit = vi.fn();
    const controller = createShutdownController({ app, exit, timeoutMs: 10_000, ...manualTimer() });
    const proc = new EventEmitter();
    const uninstall = installProcessHandlers(proc, controller);

    proc.emit("SIGTERM", "SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    uninstall();
  });

  it("recusa instalar handlers duas vezes no mesmo processo", () => {
    const { app } = fakeApp();
    const controller = createShutdownController({ app, exit: vi.fn(), timeoutMs: 1000, ...manualTimer() });
    const proc = new EventEmitter();
    const uninstall = installProcessHandlers(proc, controller);
    expect(() => installProcessHandlers(proc, controller)).toThrow("já instalados");
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    uninstall();
    expect(proc.listenerCount("SIGTERM")).toBe(0);
  });
});
