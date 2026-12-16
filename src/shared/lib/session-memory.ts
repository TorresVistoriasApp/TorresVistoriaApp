/**
 * Caches em memória com dados da sessão, fora do React Query (ex.: fotos já
 * incorporadas a um laudo). Cada módulo registra o seu; a camada de sessão de cada
 * provedor esvazia todos em todo fim de sessão, pedido ou não, e a cada troca de
 * conta ou empresa.
 */
const memory = new Set<() => void>();

export function registerSessionMemory(clear: () => void): () => void {
  memory.add(clear);
  return () => memory.delete(clear);
}

export function clearSessionMemory(): void {
  for (const clear of memory) clear();
}
