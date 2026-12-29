import type { Config } from "tailwindcss";

/**
 * Tailwind v4 — config complementar, consumido apenas pelo CLI do shadcn/ui
 * (referenciado em components.json). A fonte de verdade dos tokens em runtime
 * é o bloco @theme de src/styles/globals.css; os valores abaixo apenas o espelham.
 */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "sans-serif"],
        display: ["Outfit", "Inter", "ui-sans-serif", "system-ui", "sans-serif"],
      },
      colors: {
        primary: "#f05a2c",
        background: "#f5f5f6",
        foreground: "#16171a",
        muted: "#eff0f1",
        border: "#e2e3e6",
        destructive: "#c21f3a",
      },
      borderRadius: {
        sm: "0.25rem",
        md: "0.5rem",
        lg: "0.625rem",
        xl: "0.875rem",
        "2xl": "1.125rem",
      },
    },
  },
} satisfies Config;
