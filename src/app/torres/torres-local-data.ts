import { torresExitRegister, type TorresExit } from "@/app/torres/torres-exit-register";
import { clearLocalDraftsForExit, endLocalDraftSession, listTorresSpaces } from "@/modules/torres-vistoria/draft/lib/local-drafts";
import { offlineStoreFor, type LocalWorkSummary } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { closeTorresStorage, createTorresCleanupContext, currentStorageContext, type StorageContext } from "@/shared/lib/session-storage";
import { withDeadline } from "@/shared/lib/with-deadline";

/**
 * Dados locais do modo Torres no fim de cada sessão.
 *
 * Os dados pertencem a provedor + conta + empresa; a sessão só controla quem pode
 * operá-los agora. Nenhuma das funções alcança outra conta, o Supabase nem o espaço
 * Torres único de antes, que nenhum código abre mais. Preferências do aparelho
 * (ex.: consentimento LGPD) ficam.
 *
 * Falha é PROPAGADA: o controlador publica `cleanup_failed`, bloqueia a interface, e
 * nenhum espaço abre até a nova tentativa concluir.
 */

/** IndexedDB pode travar sem erro: sem prazo, a troca de empresa ou a saída esperaria para sempre. */
const TIMEOUT_MS = 15_000;
/** Leitura local: passar disso é sinal de banco travado, não de lentidão. */
const READ_TIMEOUT_MS = 5_000;

/** Saída desta aba que o servidor aceitou e cuja limpeza ainda não foi entregue a `clearTorresLocalData`. */
let acceptedExit: TorresExit | null = null;

/** Sem IndexedDB não existe rascunho nem fila, logo não há o que apagar nem o que retomar. */
const hasLocalWork = () => typeof indexedDB !== "undefined";

async function inSpace<T>(identity: { accountId: string; tenantId: string; sessionId: string | null }, work: (context: StorageContext) => Promise<T>): Promise<T> {
  const space = createTorresCleanupContext(identity);
  try {
    return await work(space.context);
  } finally {
    // Tentativa abandonada (prazo esgotado) não faz nada depois daqui.
    space.close();
  }
}

/**
 * Troca de empresa, sessão expirada ou revogada, login novo: PRESERVA rascunhos e
 * filas no espaço da conta e da empresa, e encerra a sessão nele. A mesma conta só
 * volta a vê-los depois de o servidor confirmar conta e empresa numa sessão nova.
 */
export function endTorresLocalSession(): Promise<void> {
  return closeTorresStorage(preserve);
}

// Sem empresa escolhida não havia espaço aberto.
const preserve = (context: StorageContext) =>
  context.tenantId === null ? Promise.resolve() : withDeadline(TIMEOUT_MS, () => endLocalDraftSession(context));

/** Executa `work` em cada espaço que a saída alcança, com um prazo para o conjunto. */
async function inEachSpace(exit: TorresExit, work: (context: StorageContext) => Promise<void>): Promise<void> {
  await withDeadline(TIMEOUT_MS, async (expired) => {
    for (const tenantId of exit.tenantIds) {
      if (expired()) return;
      await inSpace({ accountId: exit.accountId, tenantId, sessionId: exit.sessionId }, work);
    }
  });
}

/**
 * Limpeza de uma saída que o SERVIDOR confirmou. Cada espaço confere a autorização deste
 * pedido na transação que apaga: repetida, atrasada, ou depois de a conta entrar de novo,
 * a limpeza não apaga nada. Espaço que o pedido não alcançou não é aberto.
 */
async function finishExit(exit: TorresExit): Promise<void> {
  await inEachSpace(exit, (context) => clearLocalDraftsForExit(context, exit.id));
  await torresExitRegister.remove(exit.id);
}

/** Retira o pedido sem apagar nada. O registro sai antes: quem está pedindo confere por ele. */
async function withdrawExit(exit: TorresExit, options?: { endSession: boolean }): Promise<void> {
  await torresExitRegister.remove(exit.id);
  await inEachSpace(exit, (context) => offlineStoreFor(context).revokeExit(exit.id, options));
}

/**
 * Fim da sessão por "Sair". Apaga só com a saída desta aba aceita pelo servidor e ainda
 * válida; sem isso, encerra o espaço e preserva.
 */
export function clearTorresLocalData(): Promise<void> {
  const exit = acceptedExit;
  acceptedExit = null;
  return closeTorresStorage((context) =>
    exit !== null && exit.accountId === context.accountId && exit.sessionId === context.sessionId ? finishExit(exit) : preserve(context),
  );
}

/** A saída não pôde ser registrada no aparelho: não começa, porque recarregar escaparia da limpeza. */
export class TorresExitNotRecordedError extends Error {
  constructor() {
    super("Não foi possível registrar a saída neste aparelho.");
    this.name = "TorresExitNotRecordedError";
  }
}

/** Não dá para saber que trabalho existe neste aparelho: a saída não começa, porque apagaria às cegas. */
export class TorresLocalWorkUnknownError extends Error {
  constructor() {
    super("Não foi possível verificar o trabalho guardado neste aparelho.");
    this.name = "TorresLocalWorkUnknownError";
  }
}

/**
 * Registra o pedido e o autoriza em cada espaço da conta. `null`: a conta já entrou de
 * novo neste navegador, e esta aba não pode mais pedir que se apague nada.
 */
async function requestExit(accountId: string, sessionId: string, currentTenantId: string | null): Promise<TorresExit | null> {
  const spaces = await inspectSpaces(accountId, currentTenantId);
  if (spaces === "unknown") throw new TorresLocalWorkUnknownError();
  const exit: TorresExit = { id: crypto.randomUUID(), accountId, sessionId, tenantIds: spaces.tenantIds, at: Date.now() };
  try {
    if (!(await torresExitRegister.request(exit))) return null;
    await inEachSpace(exit, (context) => offlineStoreFor(context).authorizeExit(exit.id));
    // Um login novo pode ter retirado o pedido enquanto os espaços eram autorizados.
    if ((await torresExitRegister.read()).some(({ id }) => id === exit.id)) return exit;
  } catch {
    await withdrawExit(exit).catch(() => undefined);
    throw new TorresExitNotRecordedError();
  }
  await withdrawExit(exit).catch(() => undefined);
  return null;
}

/**
 * Saída no servidor, com registro durável: pedido ANTES, confirmação depois do aceite.
 * Recusa ou falha de rede retira o pedido, e nada é apagado.
 */
export async function recordTorresExit(logout: () => Promise<void>): Promise<void> {
  acceptedExit = null;
  const { provider, accountId, tenantId, sessionId } = currentStorageContext();
  if (provider !== "torres" || accountId === null || sessionId === null || !hasLocalWork()) return logout();
  const exit = await requestExit(accountId, sessionId, tenantId);
  if (exit === null) return logout();
  try {
    await logout();
  } catch (error) {
    await withdrawExit(exit).catch(() => undefined);
    throw error;
  }
  // Se a confirmação não gravar, esta aba ainda conclui; recarregada antes disso, os dados ficam.
  if (await torresExitRegister.confirm(exit.id).catch(() => true)) acceptedExit = exit;
}

export type TorresPresence =
  /** O servidor diz que não há sessão. */
  | { kind: "signed_out" }
  /** Há sessão, ainda sem saber de quem. */
  | { kind: "signed_in" }
  /** `askedAt`: quando o servidor foi consultado. */
  | { kind: "identified"; accountId: string; sessionId: string; askedAt: number };

/**
 * Trata as saídas interrompidas antes de qualquer espaço abrir.
 *
 * - Confirmada pelo servidor: a limpeza é feita, seja quem for que esteja entrando.
 * - Só pedida: NADA é apagado. Não haver sessão, ou ela ser de outra conta, não prova que
 *   o servidor aceitou aquela saída (a sessão pode ter expirado). O pedido fica à espera
 *   de quem recebeu a resposta; os dados continuam no espaço da conta, que só ela abre.
 * - Só pedida, e a mesma conta entrou de novo: o pedido perde o efeito, para uma aba
 *   atrasada não apagar o trabalho novo.
 *
 * Lança se a limpeza falhar, ou se houver sessão e o registro não puder ser lido.
 */
export async function settleTorresExits(presence: TorresPresence): Promise<void> {
  if (!hasLocalWork()) return;
  // Antes de ler: um pedido da sessão antiga feito depois daqui é recusado, e um feito antes aparece na leitura.
  if (presence.kind === "identified") {
    await torresExitRegister.recordSession({ accountId: presence.accountId, sessionId: presence.sessionId, at: presence.askedAt });
  }
  const exits = await torresExitRegister.read().catch((error: unknown) => {
    if (presence.kind !== "signed_out") throw error;
    return [];
  });
  for (const exit of exits) {
    if (exit.confirmed) await finishExit(exit);
    else if (presence.kind === "identified" && presence.accountId === exit.accountId && presence.sessionId !== exit.sessionId && exit.at <= presence.askedAt) {
      await withdrawExit(exit, { endSession: true });
    }
  }
}

/** Trabalho guardado da conta, por empresa. Só contagens e datas: o conteúdo continua bloqueado. */
export interface TorresLocalWork extends LocalWorkSummary {
  tenantId: string;
}

export type TorresLocalWorkReport =
  | { readonly status: "empty" }
  | { readonly status: "found"; readonly work: readonly TorresLocalWork[] }
  /** Não deu para verificar tudo: "não sei" nunca vale como "não há". */
  | { readonly status: "unknown" };

/** Espaços da conta neste aparelho, mais o da empresa atual, e o trabalho em cada um. */
async function inspectSpaces(accountId: string, currentTenantId: string | null): Promise<{ tenantIds: string[]; work: TorresLocalWork[] } | "unknown"> {
  return withDeadline(READ_TIMEOUT_MS, async () => {
    const spaces = await listTorresSpaces(accountId);
    if (spaces.status === "unknown") return "unknown";
    const tenantIds = [...new Set([...spaces.tenantIds, ...(currentTenantId === null ? [] : [currentTenantId])])];
    const work: TorresLocalWork[] = [];
    for (const tenantId of tenantIds) {
      const summary = await inSpace({ accountId, tenantId, sessionId: null }, (space) => offlineStoreFor(space).summary());
      if (summary.updates + summary.photos + summary.drafts === 0) continue;
      // A consulta omitiu um espaço que existe: pode ter omitido o de outras empresas.
      if (!spaces.tenantIds.includes(tenantId)) return "unknown";
      work.push({ tenantId, ...summary });
    }
    return { tenantIds, work };
  }).catch(() => "unknown" as const);
}

/** Só da conta identificada nesta aba. Lança se a sessão mudar durante a leitura. */
export async function readTorresLocalWork(): Promise<TorresLocalWorkReport> {
  const context = currentStorageContext();
  context.assertCurrent();
  const { accountId } = context;
  if (context.provider !== "torres" || accountId === null || !hasLocalWork()) return { status: "empty" };
  const spaces = await inspectSpaces(accountId, context.tenantId);
  context.assertCurrent();
  if (spaces === "unknown") return { status: "unknown" };
  return spaces.work.length > 0 ? { status: "found", work: spaces.work } : { status: "empty" };
}

/**
 * Descarte do trabalho vencido, só da empresa ABERTA e depois da confirmação explícita
 * do usuário. `false`: algo mudou desde o que ele viu, e nada foi apagado.
 */
export async function discardTorresLocalWork(seen: TorresLocalWork): Promise<boolean> {
  const context = currentStorageContext();
  context.assertCurrent();
  if (context.provider !== "torres" || context.tenantId !== seen.tenantId) return false;
  return withDeadline(TIMEOUT_MS, () => offlineStoreFor(context).discard(seen));
}
