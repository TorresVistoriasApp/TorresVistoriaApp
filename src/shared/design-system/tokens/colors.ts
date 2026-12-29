/**
 * Tokens de cor: apontam para as variáveis do `@theme` em src/styles/globals.css.
 *
 * Módulos novos devem preferir estes nomes a hex literais.
 */
export const colorTokens = {
  primary: "var(--color-primary)",
  primaryForeground: "var(--color-primary-foreground)",
  /** Laranja legível como texto (muda sozinho dentro de `.on-dark`). */
  primaryText: "var(--text-color-primary)",
  background: "var(--color-background)",
  foreground: "var(--color-foreground)",
  muted: "var(--color-muted)",
  mutedForeground: "var(--color-muted-foreground)",
  border: "var(--color-border)",
  card: "var(--color-card)",
  ink: "var(--color-ink)",
  success: "var(--color-success)",
  warning: "var(--color-warning)",
  destructive: "var(--color-destructive)",
  ring: "var(--color-ring)",
} as const;

export type ColorToken = keyof typeof colorTokens;
