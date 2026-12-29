/** Raios do shell e dos primitivos (variáveis do `@theme` em globals.css). */
export const radiusTokens = {
  sm: "var(--radius-sm)",
  md: "var(--radius-md)",
  lg: "var(--radius-lg)",
  xl: "var(--radius-xl)",
  "2xl": "var(--radius-2xl)",
  full: "9999px",
} as const;

export type RadiusToken = keyof typeof radiusTokens;
