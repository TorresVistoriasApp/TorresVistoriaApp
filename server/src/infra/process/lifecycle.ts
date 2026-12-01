import { serializeError } from "../logging/sanitize.ts";

/**
 * Ciclo de vida do processo: encerramento gracioso com prazo e falhas fatais.
 *
 * Dependências injetadas (processo, saída, timer) para testar sem derrubar o
 * processo do runner. Em produção, `main.ts` passa `process`, `process.exit`
 * e `setTimeout` reais.
 */

export interface LifecycleLogger {
  info(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
  fatal(object: Record<string, unknown>, message: string): void;
}

export interface ClosableApp {
  close(): Promise<unknown>;
  log: LifecycleLogger;
}

export type ShutdownReason =
  | { kind: "signal"; signal: string }
  | { kind: "fatal"; event: "uncaughtException" | "unhandledRejection"; error: unknown };

export interface LifecycleDeps {
  app: ClosableApp;
  exit: (code: number) => void;
  timeoutMs: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface ShutdownController {
  shutdown(reason: ShutdownReason): Promise<void>;
  readonly isShuttingDown: boolean;
}

export function createShutdownController(deps: LifecycleDeps): ShutdownController {
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  let inFlight: Promise<void> | null = null;
  let exited = false;

  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    deps.exit(code);
  };

  function shutdown(reason: ShutdownReason): Promise<void> {
    if (inFlight) {
      // Segundo sinal ou nova falha durante o encerramento: não inicia outro
      // fechamento concorrente. Sinal repetido força a saída imediata.
      if (reason.kind === "signal") {
        deps.app.log.error({ signal: reason.signal }, "repeated signal during shutdown; forcing exit");
        exitOnce(1);
      } else {
        deps.app.log.fatal({ event: reason.event, err: serializeError(reason.error) }, "fatal error during shutdown");
      }
      return inFlight;
    }

    const exitCode = reason.kind === "signal" ? 0 : 1;
    if (reason.kind === "signal") {
      deps.app.log.info({ signal: reason.signal, timeoutMs: deps.timeoutMs }, "shutting down");
    } else {
      deps.app.log.fatal(
        { event: reason.event, err: serializeError(reason.error), timeoutMs: deps.timeoutMs },
        "fatal error; shutting down",
      );
    }

    const timer = setTimer(() => {
      deps.app.log.error({ timeoutMs: deps.timeoutMs }, "graceful shutdown timed out; forcing exit");
      exitOnce(1);
    }, deps.timeoutMs);

    inFlight = deps.app.close().then(
      () => {
        clearTimer(timer);
        exitOnce(exitCode);
      },
      (error: unknown) => {
        clearTimer(timer);
        deps.app.log.error({ err: serializeError(error) }, "shutdown failed");
        exitOnce(1);
      },
    );
    return inFlight;
  }

  return {
    shutdown,
    get isShuttingDown() {
      return inFlight !== null;
    },
  };
}

export interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

const installed = new WeakSet<object>();

/**
 * Registra sinais e falhas fatais uma única vez por processo.
 * Retorna uma função que remove os handlers (usada em testes).
 */
export function installProcessHandlers(proc: ProcessLike, controller: ShutdownController): () => void {
  if (installed.has(proc)) {
    throw new Error("Handlers de processo já instalados.");
  }
  installed.add(proc);

  const onSignal = (signal: unknown) => {
    void controller.shutdown({ kind: "signal", signal: String(signal) });
  };
  const onUncaught = (error: unknown) => {
    void controller.shutdown({ kind: "fatal", event: "uncaughtException", error });
  };
  const onRejection = (reason: unknown) => {
    void controller.shutdown({ kind: "fatal", event: "unhandledRejection", error: reason });
  };

  proc.on("SIGINT", onSignal);
  proc.on("SIGTERM", onSignal);
  proc.on("uncaughtException", onUncaught);
  proc.on("unhandledRejection", onRejection);

  return () => {
    proc.off("SIGINT", onSignal);
    proc.off("SIGTERM", onSignal);
    proc.off("uncaughtException", onUncaught);
    proc.off("unhandledRejection", onRejection);
    installed.delete(proc);
  };
}
