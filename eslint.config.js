import js from "@eslint/js";
import globals from "globals";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";

/**
 * As camadas só podem enxergar para "dentro": modules -> infra -> core -> shared -> config.
 * O script `npm run lint:architecture` aplica as mesmas regras no CI.
 */
const MODULES = ["torres-vistoria", "torres-consulta", "admin"];

/** Um módulo enxerga os outros apenas pelo barrel `@/modules/<nome>`. */
function crossModuleRestriction(owner) {
  return MODULES.filter((name) => name !== owner).map((name) => ({
    group: [`@/modules/${name}/*`],
    message: `Importe apenas de "@/modules/${name}" (API pública do módulo).`,
  }));
}

export default tseslint.config(
  {
    ignores: [
      "dist",
      "dist-torres",
      "coverage",
      "playwright-report",
      "test-results",
      "src/infra/supabase/database.types.ts",
    ],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    plugins: {
      "jsx-a11y": jsxA11y,
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      // A11y: recomendações em warn para não bloquear o fluxo, mas guiar o código novo.
      ...Object.fromEntries(
        Object.entries(jsxA11y.configs.recommended.rules ?? {}).map(([rule, severity]) => [
          rule,
          severity === "error" ? "warn" : severity,
        ]),
      ),
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "warn",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
    },
  },
  {
    files: ["src/shared/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/core/*", "@/infra/*", "@/modules/*", "@/layouts/*", "@/routes/*", "@/providers/*"],
              message:
                "`shared` é a camada mais reutilizável: só pode depender de `@/config` e dela mesma.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/core/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/modules/*", "@/layouts/*", "@/providers/*"],
              message:
                "`core` define as regras do negócio para todos os produtos; conhecer um módulo específico inverte a dependência.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/infra/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/modules/*", "@/layouts/*", "@/routes/*"],
              message:
                "`infra` só entrega acesso técnico (Supabase, storage, cache). Escrita com formato de produto pertence ao repositório do módulo.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["scripts/**/*.mjs", "*.config.{js,ts}"],
    languageOptions: { globals: globals.node },
  },
  {
    // Backend próprio: Node, independente do Supabase e do código do frontend.
    files: ["server/**/*.ts", "tests/server/**/*.ts"],
    languageOptions: { globals: globals.node },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@supabase/*", "supabase"],
              message: "O backend próprio não depende do Supabase (SDK, PostgREST ou Edge Functions).",
            },
            {
              group: ["@/*"],
              message: "O backend não importa código do frontend (`src/`).",
            },
            {
              regex: "^(\\.\\./)+src(/|$)",
              message: "O backend não importa código do frontend (`src/`).",
            },
          ],
        },
      ],
    },
  },
  {
    // Variáveis de ambiente só em server/src/config (validação) e nos pontos de entrada
    // server/src/main.ts (API), server/src/migrate.ts (CLI de migrations),
    // server/src/migrate-remote.ts (migrations em production),
    // server/src/admin-remote.ts (administração inicial em production),
    // server/src/photo-maintenance.ts (manutenção das fotos, P1.6.8) e
    // server/src/auth-cleanup.ts (limpeza da autenticação), server/src/file-backup.ts (cópia dos arquivos) e
    // server/src/recovery.ts (recuperação).
    files: ["server/src/**/*.ts"],
    ignores: ["server/src/config/**", "server/src/main.ts", "server/src/migrate.ts", "server/src/migrate-remote.ts", "server/src/admin-remote.ts", "server/src/photo-maintenance.ts", "server/src/auth-cleanup.ts", "server/src/file-backup.ts", "server/src/recovery.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        { object: "process", property: "env", message: "Use o ApiConfig validado em server/src/config." },
      ],
    },
  },
  ...MODULES.map((owner) => ({
    files: [`src/modules/${owner}/**/*.{ts,tsx}`],
    rules: {
      "no-restricted-imports": ["error", { patterns: crossModuleRestriction(owner) }],
    },
  })),
);
