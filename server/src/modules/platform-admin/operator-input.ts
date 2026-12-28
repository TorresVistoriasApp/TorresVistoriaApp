import { MAX_PASSWORD_BYTES } from "../auth/password/password-hasher.ts";

/**
 * Entrada do operador em comandos administrativos: terminal interativo, leitura oculta da senha e validações. Usado
 * pelo seed de desenvolvimento e pelos comandos remotos; cada um mantém as próprias guardas, mensagens e erros.
 */

export interface TerminalInput {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface TerminalOutput {
  readonly isTTY?: boolean;
  write(text: string): unknown;
}

export function isInteractiveTerminal(input: TerminalInput, output: TerminalOutput): boolean {
  return input.isTTY === true && typeof input.setRawMode === "function" && output.isTTY === true;
}

/** Opções que parecem trazer a senha: recusadas sem repetir o valor. */
export const PASSWORD_LIKE_OPTION = /^-{1,2}(p|pw|pass|passwd|password|senha|secret|segredo)(=|$)/i;

/** Lê uma linha em modo bruto. `hidden`: nada do que é digitado é escrito na saída. Ctrl+C/Ctrl+D → `onCancel()`. */
export function readLine(input: TerminalInput, output: TerminalOutput, prompt: string, options: { hidden: boolean; onCancel: () => Error }): Promise<string> {
  const { hidden, onCancel } = options;
  output.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (settle: () => void) => {
      input.removeListener("data", onData);
      input.setRawMode!(false);
      input.pause();
      output.write("\n");
      settle();
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const char of text) {
        if (char === "\r" || char === "\n") return finish(() => resolve(value));
        if (char === "\u0003" || char === "\u0004") {
          value = "";
          return finish(() => reject(onCancel()));
        }
        if (char === "\u007f" || char === "\b") {
          value = Array.from(value).slice(0, -1).join("");
          if (!hidden) output.write("\b \b");
          continue;
        }
        if (char === "\u001b") break; // sequência de escape (setas etc.): ignora o resto do bloco
        if (char < " ") continue;
        value += char;
        if (!hidden) output.write(char);
      }
    };
    input.setRawMode!(true);
    input.resume();
    input.on("data", onData);
  });
}

/** Política de senha do servidor (não vazia, até MAX_PASSWORD_BYTES em UTF-8) e confirmação igual. Sem citar a senha. */
export function passwordPairProblem(password: string, confirmation: string): string | null {
  if (password.length === 0) return "Senha vazia; nada foi gravado.";
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) return `Senha acima de ${MAX_PASSWORD_BYTES} bytes UTF-8; nada foi gravado.`;
  if (password !== confirmation) return "A confirmação não confere com a senha; nada foi gravado.";
  return null;
}

/**
 * Política de senha NOVA dos cadastros existentes (src/core/auth/password-policy.ts), que o backend não pode importar.
 * tests/server/remote-admin.test.ts confere que as duas regras continuam iguais.
 */
const NEW_PASSWORD_RULES: readonly RegExp[] = [/[A-Z]/, /[^A-Za-z0-9]/, /[a-z]/, /[0-9]/];
export function isStrongNewPassword(password: string): boolean {
  return password.length >= 8 && NEW_PASSWORD_RULES.every((rule) => rule.test(password));
}

/** Mesmas regras de `tenancy.tenants.display_name`: sem espaços nas pontas, 1 a 200, sem controle. `null` se inválido. */
export function normalizeTenantDisplayName(raw: string): string | null {
  const name = raw.trim();
  // eslint-disable-next-line no-control-regex
  return name.length < 1 || name.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(name) ? null : name;
}

/** Texto livre do operador (nome, motivo), com as mesmas regras de iam.admin_operations. `null` se inválido. */
export function normalizeOperatorText(raw: string, min: number, max: number): string | null {
  const text = raw.trim();
  const length = Array.from(text).length;
  return length < min || length > max || /\p{Cc}/u.test(text) ? null : text;
}
