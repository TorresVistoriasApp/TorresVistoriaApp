/**
 * Marca discreta do modo Torres no servidor de desenvolvimento: não aparece
 * no build de produção. Sem dados da sessão.
 */
export function TorresAuthDevStatus() {
  if (import.meta.env.PROD) return null;
  return (
    <p
      className="pointer-events-none fixed bottom-1 right-2 z-50 rounded bg-foreground/80 px-2 py-0.5 text-[10px] font-semibold text-background max-md:bottom-auto max-md:top-1"
      data-testid="torres-dev-mode"
    >
      Modo Torres (desenvolvimento)
    </p>
  );
}
