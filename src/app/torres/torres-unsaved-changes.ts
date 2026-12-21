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

/**
 * Perda sem confirmação (P1.6.4.6): uma tela com alterações não salvas foi desmontada sem que a pessoa decidisse,
 * porque a sessão terminou ou mudou (no servidor ou em outra aba). Guarda só ESTE fato, em memória: nenhum dado do
 * formulário, da vistoria ou da conta, e nada no armazenamento do navegador. Some ao recarregar a página.
 */
let unsavedLoss = false;
const lossListeners = new Set<() => void>();
const notifyLoss = () => {
  for (const listener of lossListeners) listener();
};

export function noteUnsavedLoss(): void {
  unsavedLoss = true;
  notifyLoss();
}
export function dismissUnsavedLoss(): void {
  if (!unsavedLoss) return;
  unsavedLoss = false;
  notifyLoss();
}
export const hasUnsavedLoss = (): boolean => unsavedLoss;
/** Para `useSyncExternalStore`. */
export function subscribeUnsavedLoss(listener: () => void): () => void {
  lossListeners.add(listener);
  return () => void lossListeners.delete(listener);
}
