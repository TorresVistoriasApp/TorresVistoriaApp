import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { attemptElevation, createWithElevation, TorresElevationContext } from "@/app/torres/torres-mfa";
import { TorresMfaForm } from "@/app/torres/torres-mfa-form";
import type { TorresMfaProof } from "@/core/auth/torres";
import { currentTorresSession } from "@/infra/torres-api";
import { useToast } from "@/shared/hooks/use-toast";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/shared/ui/dialog";

/**
 * Pergunta do segundo fator para operações privilegiadas (regras em torres-mfa.ts).
 * Vive dentro da árvore da sessão: sair, trocar de empresa ou de conta a desmonta e
 * responde "não" à pergunta aberta.
 */
export function TorresElevationProvider({ children }: { children: ReactNode }) {
  const { elevateMfa, revalidate } = useTorresAuth();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answerPrompt = useRef<((confirmed: boolean) => void) | null>(null);
  const verifying = useRef(false);

  const answer = useCallback((confirmed: boolean) => {
    answerPrompt.current?.(confirmed);
    answerPrompt.current = null;
    setOpen(false);
  }, []);
  useEffect(() => () => answerPrompt.current?.(false), []);

  const withElevation = useMemo(
    () =>
      createWithElevation({
        currentSession: currentTorresSession,
        ask: () =>
          new Promise<boolean>((resolve) => {
            answerPrompt.current = resolve;
            setError(null);
            setOpen(true);
          }),
      }),
    [],
  );

  const submit = async (proof: TorresMfaProof) => {
    setError(null);
    verifying.current = true;
    const result = await attemptElevation(elevateMfa, proof);
    verifying.current = false;
    switch (result.status) {
      case "elevated":
        if (result.recoveryCodesRemaining !== null) {
          toast({ title: `Código de recuperação usado. Restam ${result.recoveryCodesRemaining}.`, type: "default" });
        }
        return answer(true);
      case "refused":
        return setError(result.message);
      case "session_lost":
        answer(false);
        // O servidor diz qual é a sessão agora (leva ao login, se não houver).
        return void revalidate();
    }
  };

  return (
    <TorresElevationContext.Provider value={withElevation}>
      {children}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !verifying.current) answer(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirme que é você</DialogTitle>
            <DialogDescription>Esta operação exige a verificação em duas etapas. Ela só é feita depois da confirmação.</DialogDescription>
          </DialogHeader>
          <TorresMfaForm error={error} cancelLabel="Cancelar operação" onSubmit={submit} onCancel={() => answer(false)} />
        </DialogContent>
      </Dialog>
    </TorresElevationContext.Provider>
  );
}
