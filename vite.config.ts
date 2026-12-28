// Tipos de `import.meta.env` para o módulo compartilhado src/config/auth-mode.ts, que esta
// configuração importa (P1.4.3.4a). Só tipos: nada do cliente é executado no Node.
/// <reference types="vite/client" />
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { assertTorresProductionBuild, torresProductionBuildRequested } from "./scripts/lib/torres-build.mjs";
import { AUTH_PROVIDER_ENV, resolveAuthProvider } from "./src/config/auth-mode";

/** Chunks pesados: só baixam sob demanda; não entram no precache do SW. */
const HEAVY_CHUNK_IGNORE = [
  "**/pdfmake-*.js",
  "**/pdf-lib-*.js",
  "**/exceljs-*.js",
  "**/heic2any-*.js",
  "**/charts-*.js",
];

/** Únicos arquivos da identidade visual que o app usa: só eles entram no precache (as demais variações, não). */
const BRAND_PRECACHE = [
  "images/favicon/favicons/{B-laranja-e-branco,C-branco-e-preto}/{favicon.ico,favicon.svg,apple-touch-icon.png}",
  "images/favicon/logo/A-laranja-e-preto/{simbolo.svg,torres-consulta-horizontal.svg,torres-vistorias-empilhada.svg,torres-vistorias-empilhada.png}",
  "images/favicon/logo/B-laranja-e-branco/{torres-consulta-horizontal.svg,torres-vistorias-empilhada.svg}",
];

const stagingDev = process.env.TORRES_STAGING_DEV === "1";
/** Build de produção do modo Torres (`npm run build:torres`): regras em scripts/lib/torres-build.mjs. */
const torresBuild = torresProductionBuildRequested();

/** Entrada padrão (Supabase), referenciada por index.html. */
const SUPABASE_ENTRY = "/src/main.tsx";
/** Entrada isolada do modo Torres (P1.4.3.4c.2). */
const TORRES_ENTRY = "/src/main-torres.tsx";
const SCRIPT_OPEN_TAG = /<script\b[^>]*>/gi;
const ENTRY_SRC_ATTRIBUTE = /(\ssrc\s*=\s*)"\/src\/main\.tsx"/;
const MODULE_TYPE_ATTRIBUTE = /\stype\s*=\s*"module"/;

/**
 * Troca SOMENTE a tag `<script type="module" src="/src/main.tsx">` pela entrada
 * Torres. Qualquer outro script fica intacto. Se a tag não existir exatamente uma
 * vez, falha: nunca cai silenciosamente na entrada Supabase no modo Torres.
 */
function replaceEntryWithTorres(html: string): string {
  let found = 0;
  const result = html.replace(SCRIPT_OPEN_TAG, (tag) => {
    if (!MODULE_TYPE_ATTRIBUTE.test(tag) || !ENTRY_SRC_ATTRIBUTE.test(tag)) return tag;
    found += 1;
    return tag.replace(ENTRY_SRC_ATTRIBUTE, `$1"${TORRES_ENTRY}"`);
  });
  if (found !== 1) {
    throw new Error(
      `Modo Torres: esperado exatamente um <script type="module" src="${SUPABASE_ENTRY}"> no index.html; encontrados ${found}.`,
    );
  }
  return result;
}

/**
 * P1.4.3.4c.2 (regra B1): no servidor de desenvolvimento com
 * `VITE_AUTH_PROVIDER=torres`, o HTML carrega `src/main-torres.tsx` em vez de
 * `src/main.tsx`. A troca acontece no HTML, ANTES de o navegador pedir qualquer
 * módulo: nenhum módulo da entrada Supabase é carregado no modo Torres.
 *
 * - Em `serve` de desenvolvimento e no build Torres explícito (`apply`): fora do build
 *   padrão (qualquer mode) e de `preview`. A proteção de build abaixo continua intacta.
 * - Valor efetivo: `config.env` resolvido pelo Vite (arquivos do `envDir` + variáveis
 *   do processo, que têm precedência), o mesmo que o cliente recebe em `import.meta.env`.
 * - Regra de `resolveAuthProvider`: só o valor exato "torres" seleciona a entrada Torres.
 * - `order: "pre"`: roda antes do processamento interno de HTML do Vite.
 */
function torresAuthEntryPlugin(): Plugin {
  let torres = false;
  return {
    name: "torres:auth-entry",
    apply: (_config, env) => (env.command === "serve" ? !env.isPreview : torresBuild),
    configResolved(config) {
      torres = resolveAuthProvider(config.env[AUTH_PROVIDER_ENV], { prod: config.command === "build", torresBuild }) === "torres";
    },
    transformIndexHtml: {
      order: "pre",
      handler: (html) => (torres ? replaceEntryWithTorres(html) : html),
    },
  };
}

/** Configuração comum a todos os comandos (dev, build, preview). */
const sharedConfig = defineConfig({
  /** Com dev:staging, não carrega .env.local do disco — só variáveis injetadas pelo script. */
  envDir: torresBuild
    ? path.resolve(import.meta.dirname, "scripts/vite-torres-envdir")
    : stagingDev
      ? path.resolve(import.meta.dirname, "scripts/vite-staging-envdir")
      : process.cwd(),
  define: { __TORRES_PRODUCTION_BUILD__: JSON.stringify(torresBuild) },
  server: {
    port: 3000,
    strictPort: true,
    // Topologia A1 (P1.3.3B): front e API na mesma origem. Em desenvolvimento, o
    // Vite repassa /api ao backend local; cookies e Origin ficam em localhost:3000.
    // Produção: o mesmo papel é do Caddy (infra/production/caddy).
    proxy: {
      "/api": { target: "http://127.0.0.1:3333", changeOrigin: false },
    },
  },
  preview: {
    port: 3000,
    strictPort: true,
  },
  plugins: [
    torresAuthEntryPlugin(),
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      includeAssets: BRAND_PRECACHE,
      workbox: {
        cleanupOutdatedCaches: true,
        // Shell + rotas comuns cabem abaixo disso; libs de PDF/Excel ficam de fora.
        maximumFileSizeToCacheInBytes: 800 * 1024,
        globPatterns: ["**/*.{js,css,html,ico,png,svg,webp,woff2}"],
        globIgnores: ["**/node_modules/**", "images/favicon/**", ...HEAVY_CHUNK_IGNORE],
        navigateFallback: "index.html",
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            // API própria (mesma origem, cookie de sessão): nunca em cache do SW.
            urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith("/api/"),
            handler: "NetworkOnly",
          },
          {
            // URL assinada é por sessão. CacheFirst vazaria foto/laudo após logout.
            urlPattern: ({ url }) =>
              url.pathname.includes("/storage/v1/object/sign/") ||
              url.pathname.includes("/storage/v1/object/public/"),
            handler: "NetworkOnly",
          },
          {
            urlPattern: ({ url }) => url.pathname.startsWith("/images/consultations/"),
            handler: "NetworkFirst",
            options: {
              cacheName: "consultation-images",
              expiration: {
                maxEntries: 20,
                maxAgeSeconds: 60 * 60,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
              networkTimeoutSeconds: 5,
            },
          },
          {
            urlPattern: ({ request }) => request.destination === "image",
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "images",
              expiration: {
                maxEntries: 80,
                maxAgeSeconds: 60 * 60 * 24 * 7,
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.(googleapis|gstatic)\.com\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts",
              expiration: {
                maxEntries: 20,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
            },
          },
        ],
      },
      manifest: {
        // Mesmo valor que o navegador deduz de `start_url`: explícito para nunca virar outro app para quem já instalou.
        id: "/",
        name: "Torres Vistoria",
        short_name: "Torres Vistoria",
        lang: "pt-BR",
        description: "Sistema de vistoria cautelar veicular",
        theme_color: "#F05A2C",
        background_color: "#ffffff",
        display: "standalone",
        start_url: "/",
        icons: [
          {
            src: "/images/favicon/favicons/B-laranja-e-branco/favicon-192x192.png",
            sizes: "192x192",
            type: "image/png",
          },
          {
            src: "/images/favicon/favicons/B-laranja-e-branco/favicon-512x512.png",
            sizes: "512x512",
            type: "image/png",
          },
          {
            src: "/images/favicon/favicons/B-laranja-e-branco/icone-maskable-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    // A entrada Torres usa `await` no nível do módulo (Chrome/Edge 89+, Safari 15+, Firefox 89+).
    target: torresBuild ? "es2022" : "es2020",
    sourcemap: false,
    cssCodeSplit: true,
    // pdfmake/heic2any/exceljs já são chunks sob demanda e ficam fora do SW.
    chunkSizeWarningLimit: 2300,
    modulePreload: {
      resolveDependencies(_filename, deps) {
        // Landing/marketing não precisa pré-carregar charts/compress no first paint.
        return deps.filter(
          (dep) => !dep.includes("charts-") && !dep.includes("compress-image-"),
        );
      },
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/pdfmake")) return "pdfmake";
          if (id.includes("node_modules/pdf-lib")) return "pdf-lib";
          if (id.includes("node_modules/exceljs")) return "exceljs";
          if (id.includes("node_modules/heic2any")) return "heic2any";
          if (id.includes("node_modules/recharts") || id.includes("node_modules/d3-")) return "charts";
          if (id.includes("node_modules/@supabase")) return "api";
          if (id.includes("node_modules/@tanstack/react-query")) return "query";
          if (id.includes("node_modules/browser-image-compression")) return "compress-image";
        },
      },
    },
  },
});

/**
 * P1.4.3.4a (regra B1): nenhum `vite build` padrão pode sair com o modo de autenticação
 * Torres; só o build próprio, com `TORRES_PRODUCTION_BUILD=1` (Bloco 4A). Vale para `npm run build` e para
 * `vite build` direto, em qualquer `--mode` (inclusive staging): todo build é
 * tratado como produção.
 *
 * - Variáveis pelo mecanismo nativo do Vite (`loadEnv`), no MESMO `envDir` da
 *   configuração (inclusive o de staging); as do processo têm precedência sobre
 *   os arquivos, como no próprio Vite.
 * - Só a chave `VITE_AUTH_PROVIDER` é carregada (prefixo exato), e nenhum valor é
 *   impresso.
 * - A regra é a de `resolveAuthProvider`: só o valor exato "torres" é recusado;
 *   ausente ou qualquer outro valor segue `supabase`, sem mudar o build atual.
 */
export default defineConfig(({ command, mode }) => {
  if (command === "build") {
    const env = loadEnv(mode, sharedConfig.envDir || process.cwd(), AUTH_PROVIDER_ENV);
    resolveAuthProvider(env[AUTH_PROVIDER_ENV], { prod: true, torresBuild });
    if (torresBuild) assertTorresProductionBuild({ mode, viteEnv: loadEnv(mode, sharedConfig.envDir || process.cwd(), "VITE_") });
  }
  return sharedConfig;
});
