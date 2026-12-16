import { getAuthProvider, type AuthProvider } from "@/config/auth-mode";

/**
 * Nome de armazenamento local (IndexedDB, localStorage) do provedor ativo.
 *
 * Os dois modos rodam na mesma origem (`localhost:3000`) e o navegador não os
 * separa. O Supabase mantém os nomes de sempre (nada a migrar); o modo Torres usa
 * um prefixo próprio. Assim nenhuma limpeza de um modo alcança os dados do outro.
 * Todo dado novo guardado no navegador deve passar por aqui.
 */
export function providerStorageName(name: string, provider: AuthProvider = getAuthProvider()): string {
  return provider === "torres" ? `torres-api:${name}` : name;
}
