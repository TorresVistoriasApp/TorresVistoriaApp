import type { TorresLocalWork, TorresLocalWorkReport } from "@/app/torres/torres-local-data";
import { describeWork } from "@/app/torres/torres-local-work";

/**
 * Pergunta antes de "Sair" no modo Torres, sem React. Sair apaga o trabalho guardado da
 * conta em TODAS as empresas, inclusive as que não estão na tela.
 */

export type SignOutPrompt =
  | { kind: "discard"; work: readonly TorresLocalWork[] }
  /** Não deu para saber se há trabalho: não se sai às cegas. */
  | { kind: "unverified" };

/** `nameOf`: nome da empresa, se conhecido. */
export function describeSignOutPrompt(prompt: SignOutPrompt, nameOf: (tenantId: string) => string | null) {
  if (prompt.kind === "unverified") {
    return {
      title: "Não foi possível verificar os dados deste aparelho",
      description:
        "Não deu para confirmar se há vistorias ou fotos ainda não enviadas. Por isso a saída não foi feita: você continua conectado e nada foi apagado. Feche outras abas do sistema e tente novamente. Se continuar, atualize o navegador ou use outro.",
      confirmLabel: "Tentar novamente",
      destructive: false,
    };
  }
  const companies = prompt.work.map((item) => `${nameOf(item.tenantId) ?? "Outra empresa desta conta"}: ${describeWork(item)}`);
  return {
    title: "Sair e apagar o trabalho não enviado?",
    description: `Sair apaga deste aparelho o trabalho guardado desta conta em todas as empresas, e não é possível recuperá-lo. ${companies.join(". ")}. Para manter, continue conectado.`,
    confirmLabel: "Sair e apagar",
    destructive: true,
  };
}

export interface ConfirmSignOutDeps {
  readWork: () => Promise<TorresLocalWorkReport>;
  ask: (prompt: SignOutPrompt) => Promise<boolean>;
  /** A sessão que pediu para sair ainda é a desta aba? */
  isCurrent: () => boolean;
}

/** `true`: pode sair. Cancelar, ou a sessão mudar durante a pergunta, é não sair. */
export async function confirmSignOut({ readWork, ask, isCurrent }: ConfirmSignOutDeps): Promise<boolean> {
  for (;;) {
    const report = await readWork().catch((): TorresLocalWorkReport => ({ status: "unknown" }));
    if (!isCurrent()) return false;
    if (report.status === "empty") return true;
    const proceed = await ask(report.status === "unknown" ? { kind: "unverified" } : { kind: "discard", work: report.work });
    if (!proceed || !isCurrent()) return false;
    // Sem verificação, prosseguir é verificar de novo.
    if (report.status === "found") return true;
  }
}
