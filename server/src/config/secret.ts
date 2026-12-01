import { inspect } from "node:util";

const MASK = "[REDACTED]";

/**
 * Valor sigiloso (ex.: URL do banco com senha).
 *
 * O valor fica num campo privado de runtime: `JSON.stringify`, template strings,
 * `console.log`, `util.inspect` e o logger veem apenas `[REDACTED]`. O uso
 * legítimo (ex.: criar o pool do `pg`) precisa chamar `reveal()` explicitamente,
 * o que deixa cada acesso visível em revisão de código.
 */
export class Secret<T = string> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  reveal(): T {
    return this.#value;
  }

  toJSON(): string {
    return MASK;
  }

  toString(): string {
    return MASK;
  }

  [inspect.custom](): string {
    return MASK;
  }
}
