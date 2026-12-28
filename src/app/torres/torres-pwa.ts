import { registerSW } from "virtual:pwa-register";

/**
 * Service worker do build de produção Torres: o mesmo do aplicativo (só o shell; `/api/` nunca entra em cache).
 * Carregado sob demanda por `main-torres.tsx` e só em produção: no desenvolvimento ele não existe.
 */
export function registerTorresServiceWorker(): void {
  registerSW({ immediate: true });
}
