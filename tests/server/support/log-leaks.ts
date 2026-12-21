/**
 * Detector de valores sensíveis no log da API, usado pelo teste de sigilo da homologação do MFA
 * (`torres-mfa-homologation.integration.test.ts`) e testado, sem banco, em `log-leaks.test.ts`.
 */

/** Linhas do log (JSON do pino). Linha que não é JSON é preservada inteira em `naoJson`. */
export function parseLogEntries(logs: string): Record<string, unknown>[] {
  return logs
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { naoJson: line };
      }
    });
}

/**
 * Valores sensíveis encontrados no log. Quem chama nunca deve imprimi-los, só a quantidade.
 *
 * - Não numéricos (senha, tokens, segredo, códigos de recuperação): buscados no log bruto, sem diferenciar maiúsculas.
 * - Numéricos (TOTP): contam sozinhos ou colados a texto comum ("codigo123456"). Não contam dentro de um número maior
 *   nem dentro de um identificador hexadecimal maior (UUID, hash, horário em milissegundos).
 *
 * LIMITAÇÃO CONHECIDA: um código colado só a letras de "a" a "f" ("abc123456") não é detectado, porque não se distingue
 * de um identificador hexadecimal.
 */
export function findLeakedValues(logs: string, secrets: Iterable<string>): string[] {
  // Só para a busca NUMÉRICA: saem o pid e a duração, números do próprio processo que poderiam coincidir com um
  // código. Texto nunca sai.
  const numericText = parseLogEntries(logs)
    .map((entry) => JSON.stringify(entry, (key, value: unknown) => ((key === "pid" || key === "responseTimeMs") && typeof value === "number" ? undefined : value)))
    .join("\n");
  const runs = numericText.match(/[0-9a-z]+/gi) ?? [];
  const numericLeak = (code: string) =>
    runs.some((run) => run === code || (!/^[0-9a-f]+$/i.test(run) && new RegExp(`(?<![0-9])${code}(?![0-9])`).test(run)));

  const haystack = logs.toLowerCase();
  return [...new Set(secrets)].filter((secret) => (/^\d+$/.test(secret) ? numericLeak(secret) : haystack.includes(secret.toLowerCase())));
}
