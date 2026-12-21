/**
 * Formulário aberto com dados não salvos (P1.6.4.3): quem encerra a sessão a pedido do usuário pergunta a ele
 * antes. Guarda só a função da tela aberta, nunca os dados.
 */
type DiscardGuard = () => Promise<boolean>;

let current: DiscardGuard | null = null;

/** Devolve a função que retira o registro. */
export function registerDiscardGuard(guard: DiscardGuard): () => void {
  current = guard;
  return () => {
    if (current === guard) current = null;
  };
}

/** `true`: nada a perder, ou o usuário aceitou descartar. */
export const confirmDiscard = (): Promise<boolean> => (current ? current() : Promise.resolve(true));
