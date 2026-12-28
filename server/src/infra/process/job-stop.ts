/**
 * Encerramento dos processos periódicos (limpezas): SIGTERM/SIGINT ou prazo máximo pedem a parada, e a rotina termina
 * o item em andamento, solta a trava e sai com o código 2 (a próxima execução continua). Se ela não terminar em
 * `graceMs`, o processo sai à força com 2: transações abertas são desfeitas pelo banco, e a trava, liberada.
 */
export const JOB_MAX_RUNTIME_MS = 15 * 60_000;
export const JOB_STOP_GRACE_MS = 30_000;

export interface JobStop {
  requested(): boolean;
  dispose(): void;
}

export interface JobStopOptions {
  onStop: (reason: "SIGTERM" | "SIGINT" | "deadline") => void;
  maxRuntimeMs?: number;
  graceMs?: number;
  proc?: Pick<NodeJS.Process, "on" | "off">;
  exit?: (code: number) => void;
}

export function installJobStop(options: JobStopOptions): JobStop {
  const proc = options.proc ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let requested = false;
  let forced: NodeJS.Timeout | undefined;
  const stop = (reason: "SIGTERM" | "SIGINT" | "deadline") => {
    if (requested) return;
    requested = true;
    options.onStop(reason);
    forced = setTimeout(() => exit(2), options.graceMs ?? JOB_STOP_GRACE_MS);
    forced.unref();
  };
  const onTerm = () => stop("SIGTERM");
  const onInt = () => stop("SIGINT");
  const deadline = setTimeout(() => stop("deadline"), options.maxRuntimeMs ?? JOB_MAX_RUNTIME_MS);
  deadline.unref();
  proc.on("SIGTERM", onTerm);
  proc.on("SIGINT", onInt);
  return {
    requested: () => requested,
    dispose() {
      clearTimeout(deadline);
      clearTimeout(forced);
      proc.off("SIGTERM", onTerm);
      proc.off("SIGINT", onInt);
    },
  };
}
