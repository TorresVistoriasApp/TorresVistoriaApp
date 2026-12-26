import type { TerminalInput } from "../../../server/src/modules/platform-admin/operator-input.ts";

/** Terminal falso: cada pergunta recebe a próxima resposta da fila, seguida de Enter. Pergunta a mais é erro. */
export function fakeTerminal(answers: readonly string[], interactive = true) {
  const queue = [...answers];
  const writes: string[] = [];
  let listener: ((chunk: string) => void) | undefined;
  const input: TerminalInput = {
    isTTY: interactive,
    setRawMode: () => undefined,
    on: (_event, next) => {
      listener = next;
      const answer = queue.shift();
      if (answer === undefined) throw new Error("pergunta inesperada no terminal");
      queueMicrotask(() => listener!(`${answer}\r`));
    },
    removeListener: () => (listener = undefined),
    resume: () => undefined,
    pause: () => undefined,
  };
  return { input, output: { isTTY: interactive, write: (text: string) => writes.push(text) }, text: () => writes.join(""), left: queue };
}
