import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useBlocker } from "react-router-dom";
import { noteUnsavedLoss, registerDiscardGuard } from "@/app/torres/torres-unsaved-changes";
import { ConfirmDialog } from "@/shared/components/confirm-dialog";

/**
 * Pergunta antes de descartar um formulário preenchido (P1.6.4.3): navegação no aplicativo, "voltar" do
 * navegador, "Sair" e, com o aviso do próprio navegador, fechar ou recarregar a página.
 *
 * Depois de `release`, a proteção volta sozinha se a tela continuar aberta: basta o formulário ficar sem alterações
 * (`active` falso) e ser alterado de novo.
 *
 * Não cobre o fim da sessão decidido pelo servidor ou por outra aba: aí a tela é desmontada sem perguntar. Nesse
 * caso (P1.6.4.6) a desmontagem com alterações registra só o fato (`noteUnsavedLoss`), para a tela seguinte avisar.
 * Saída confirmada pela pessoa ou decidida pela própria tela (`release`) não é perda.
 */
export function useDiscardGuard(
  active: boolean,
  description: string,
  { title, cancelLabel } = { title: "Descartar o que foi preenchido?", cancelLabel: "Continuar preenchendo" },
): { dialog: ReactNode; release: () => void } {
  const released = useRef(false);
  /** A pessoa confirmou sair: a desmontagem que vier é a saída que ela pediu. */
  const exiting = useRef(false);
  /** Último `active`, para a desmontagem. */
  const armed = useRef(false);
  const [asking, setAsking] = useState(false);
  const pending = useRef<((proceed: boolean) => void) | null>(null);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => active && !released.current && currentLocation.pathname !== nextLocation.pathname);

  const settle = useCallback((proceed: boolean) => {
    pending.current?.(proceed);
    pending.current = null;
    setAsking(false);
  }, []);

  useEffect(() => {
    armed.current = active;
    if (!active) {
      released.current = false;
      return;
    }
    const warn = (event: BeforeUnloadEvent) => {
      if (!released.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    const unregister = registerDiscardGuard(() => {
      if (released.current) return Promise.resolve(true);
      pending.current?.(false);
      return new Promise((resolve) => {
        pending.current = resolve;
        setAsking(true);
      });
    });
    return () => {
      window.removeEventListener("beforeunload", warn);
      unregister();
    };
  }, [active]);
  useEffect(
    () => () => {
      // A tela acabou com a pergunta aberta: ninguém confirmou.
      pending.current?.(false);
      if (armed.current && !released.current && !exiting.current) noteUnsavedLoss();
    },
    [],
  );

  /** Saída já decidida pela própria tela (ex.: depois de salvar): não pergunta mais. */
  const release = useCallback(() => void (released.current = true), []);
  const answer = (proceed: boolean) => {
    if (proceed) exiting.current = true;
    if (blocker.state === "blocked") {
      if (proceed) blocker.proceed();
      else blocker.reset();
    }
    settle(proceed);
  };

  return {
    release,
    dialog: (
      <ConfirmDialog
        open={blocker.state === "blocked" || asking}
        onOpenChange={(open) => {
          if (!open) answer(false);
        }}
        title={title}
        description={description}
        confirmLabel="Descartar"
        cancelLabel={cancelLabel}
        destructive
        onConfirm={() => answer(true)}
      />
    ),
  };
}
