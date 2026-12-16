import { logger } from "@/core/observability/logger";
import { currentStorageContext, type StorageContext } from "@/shared/lib/session-storage";
import { withDeadline } from "@/shared/lib/with-deadline";

/** Recebe o contexto da conta a limpar: nunca deduza a conta do estado atual. */
type CleanupTask = (context: StorageContext) => void | Promise<void>;
type PendingWorkCounter = (context: StorageContext) => number | Promise<number>;

/** Leitura local: passar disso é sinal de IndexedDB travado, não de lentidão. */
const PENDING_WORK_TIMEOUT_MS = 5_000;

const tasks = new Set<CleanupTask>();
const pendingWork = new Set<PendingWorkCounter>();

/**
 * Registra uma limpeza a executar no logout.
 *
 * Existe para inverter a dependência: o núcleo de autenticação não pode saber
 * que existe um armazenamento offline de vistorias. Cada subsistema que guarda
 * dados do usuário se inscreve aqui, e adicionar um novo produto não altera o
 * fluxo de logout.
 *
 * Registre na inicialização do aplicativo (`src/app/bootstrap.tsx`), NUNCA num
 * componente: o fim da sessão desmonta a área protegida antes de a limpeza
 * rodar, e um registro preso ao componente já teria sumido.
 *
 * Devolve a função para cancelar o registro.
 */
export function registerSessionCleanup(task: CleanupTask): () => void {
  tasks.add(task);
  return () => tasks.delete(task);
}

/**
 * Executa todas as limpezas registradas. Uma falha não impede as outras, mas é
 * propagada no final: quem chama não pode dar a sessão como limpa.
 */
export async function runSessionCleanup(context: StorageContext): Promise<void> {
  const results = await Promise.allSettled([...tasks].map(async (task) => task(context)));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length === 0) return;
  logger.warn("Falha ao limpar dados da sessão", { failures: failures.length });
  throw new Error("Falha ao limpar dados da sessão.");
}

/** Registra quem sabe contar trabalho local ainda não enviado (o logout o apagaria). */
export function registerPendingWork(counter: PendingWorkCounter): () => void {
  pendingWork.add(counter);
  return () => pendingWork.delete(counter);
}

/** `unverified`: não foi possível saber. NUNCA equivale a `none`. */
export type PendingWork = "none" | "pending" | "unverified";

/**
 * Há trabalho local não enviado na conta atual? Termina sempre: erro, prazo
 * esgotado ou sessão trocada no meio → `unverified`. Só lê; uma resposta que
 * chegue depois do prazo é descartada.
 */
export async function checkPendingWork(): Promise<PendingWork> {
  const context = currentStorageContext();
  try {
    const counts = await withDeadline(PENDING_WORK_TIMEOUT_MS, () =>
      Promise.all([...pendingWork].map(async (counter) => counter(context))),
    );
    if (!context.isCurrent()) return "unverified";
    return counts.some((count) => count > 0) ? "pending" : "none";
  } catch {
    logger.warn("Não foi possível verificar o trabalho local não enviado");
    return "unverified";
  }
}
