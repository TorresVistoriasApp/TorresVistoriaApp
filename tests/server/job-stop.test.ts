import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installJobStop, JOB_MAX_RUNTIME_MS, JOB_STOP_GRACE_MS } from "../../server/src/infra/process/job-stop.ts";

/** Parada dos processos periódicos: sinal ou prazo pedem o encerramento, e um processo travado sai à força com 2. */
describe("installJobStop", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup() {
    const proc = new EventEmitter();
    const onStop = vi.fn();
    const exit = vi.fn();
    const stop = installJobStop({ onStop, exit, proc: proc as unknown as NodeJS.Process });
    return { proc, onStop, exit, stop };
  }

  it.each(["SIGTERM", "SIGINT"])("%s pede a parada uma única vez", (signal) => {
    const { proc, onStop, exit, stop } = setup();
    expect(stop.requested()).toBe(false);
    proc.emit(signal);
    proc.emit(signal);
    expect(stop.requested()).toBe(true);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(signal);
    expect(exit).not.toHaveBeenCalled();
  });

  it("prazo máximo também pede a parada; sem terminar na tolerância, sai à força com 2", () => {
    const { onStop, exit } = setup();
    vi.advanceTimersByTime(JOB_MAX_RUNTIME_MS);
    expect(onStop).toHaveBeenCalledExactlyOnceWith("deadline");
    vi.advanceTimersByTime(JOB_STOP_GRACE_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("terminou a tempo: nenhum ouvinte, prazo ou saída forçada sobra", () => {
    const { proc, onStop, exit, stop } = setup();
    proc.emit("SIGTERM");
    stop.dispose();
    vi.advanceTimersByTime(JOB_MAX_RUNTIME_MS * 2);
    expect(exit).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(proc.listenerCount("SIGTERM") + proc.listenerCount("SIGINT")).toBe(0);
  });
});
