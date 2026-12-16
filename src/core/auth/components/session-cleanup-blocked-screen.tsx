import { useState } from "react";
import { Button } from "@/shared/ui/button";

const TEXTS = {
  cleanup_failed: {
    title: "Não foi possível concluir a saída",
    description:
      "Sua conta foi desconectada, mas os dados guardados neste aparelho ainda não foram apagados. O acesso fica bloqueado até a limpeza terminar. Feche outras abas do sistema e tente novamente.",
    busy: "Limpando...",
  },
  unverified: {
    title: "Não foi possível verificar a sessão neste aparelho",
    description:
      "O navegador não permitiu ler os dados da sessão, então o acesso fica bloqueado por segurança. Nada foi apagado. Confira se o armazenamento do site está permitido, feche outras abas do sistema e tente novamente.",
    busy: "Verificando...",
  },
} as const;

/** Bloqueio total: os dados da sessão encerrada não foram apagados, ou não deu para saber se há uma saída pendente. */
export function SessionCleanupBlockedScreen({ reason, onRetry }: { reason: keyof typeof TEXTS; onRetry: () => Promise<void> }) {
  const text = TEXTS[reason];
  const [busy, setBusy] = useState(false);
  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas p-6">
      <div className="surface w-full max-w-md space-y-4 p-8 text-center">
        <h1 className="text-lg font-semibold text-foreground">{text.title}</h1>
        <p role="alert" className="text-sm text-muted-foreground">
          {text.description}
        </p>
        <Button
          type="button"
          className="w-full"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onRetry().finally(() => setBusy(false));
          }}
        >
          {busy ? text.busy : "Tentar novamente"}
        </Button>
      </div>
    </main>
  );
}
