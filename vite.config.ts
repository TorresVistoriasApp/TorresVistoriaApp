// Tipos de `import.meta.env` para o módulo compartilhado src/config/auth-mode.ts, que esta
// configuração importa (P1.4.3.4a). Só tipos: nada do cliente é executado no Node.
/// <reference types="vite/client" />
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { AUTH_PROVIDER_ENV, resolveAuthProvider } from "./src/config/auth-mode";

/** Chunks pesados: só baixam sob demanda; não entram no precache do SW. */
const HEAVY_CHUNK_IGNORE = [
  "**/pdfmake-*.js",
  "**/pdf-lib-*.js",
  "**/exceljs-*.js",
  "**/heic2any-*.js",
  "**/charts-*.js",
];

const stagingDev = process.env.TORRES_STAGING_DEV === "1";

/** Configuração comum a todos os comandos (dev, build, preview). */
const sharedConfig = defineConfig({
  /** Com dev:staging, não carrega .env.local do disco — só variáveis injetadas pelo script. */
  envDir: stagingDev
    ? path.resolve(import.meta.dirname, "scripts/vite-staging-envdir")
    : process.cwd(),
  server: {
    port: 3000,
    strictPort: true,
    // Topologia A1 (P1.3.3B): front e API na mesma origem. Em desenvolvimento, o
    // Vite repassa /api ao backend local; cookies e Origin ficam em localhost:3000.
    // Produção: o proxy depende da hospedagem definitiva da API (ainda não definida).
    proxy: {
      "/api": { target: "http://127.0.0.1:3333", changeOrigin: false },
    },
  },
  preview: {
    port: 3000,
    strictPort: true,
  },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      includeAssets: [
        "images/favicon/favicon.ico",
        "images/favicon/favicon-16x16.png",
        "images/favicon/favicon-32x32.png",
        "images/favicon/apple-touch-icon.png",
        "images/favicon/android-chrome-192x192.png",
        "images/favicon/android-chrome-512x512.png",
        "images/favicon/site.webmanifest",
      ],
      workbox: {
        cleanupOutdatedCaches: true,
        // Shell + rotas comuns cabem abaixo disso; libs de PDF/Excel ficam de fora.
        maximumFileSizeToCacheInBytes: 800 * 1024,
        globPatterns: ["**/*.{js,css,html,ico,png,svg,webp,woff2}"],
        globIgnores: ["**/node_modules/**", ...HEAVY_CHUNK_IGNORE],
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
        name: "Torres Vistoria",
        short_name: "Torres",
        description: "Sistema de vistoria cautelar veicular",
        theme_color: "#ea580c",
        background_color: "#ffffff",
        display: "standalone",
        start_url: "/",
        icons: [
          {
            src: "/images/favicon/android-chrome-192x192.png",
            sizes: "192x192",
            type: "image/png",
          },
          {
            src: "/images/favicon/android-chrome-512x512.png",
            sizes: "512x512",
            type: "image/png",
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
    target: "es2020",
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
 * P1.4.3.4a (regra B1): nenhum `vite build` pode sair com o modo de autenticação
 * Torres enquanto o corte não for autorizado. Vale para `npm run build` e para
 * `vite build` direto, em qualquer `--mode` (inclusive staging): todo build é
 * tratado como produção. O modo Torres só existe no servidor de desenvolvimento.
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
    resolveAuthProvider(env[AUTH_PROVIDER_ENV], { prod: true });
  }
  return sharedConfig;
});
