import { TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import { isTorresApiError, type TorresChecklist, type TorresChecklistItem, type TorresChecklistStatus, type TorresVistoriaApi } from "@/infra/torres-api";

/**
 * Checklist da vistoria no modo Torres (P1.6.5), sem React.
 *
 * Decisões aprovadas: cada item é salvo SOZINHO (como no legado, a cada escolha; a observação, ao sair do campo),
 * com a versão PRÓPRIA do item; a conclusão é uma validação calculada (nenhum pendente e toda resposta "com
 * apontamento" com observação), sem estado gravado.
 *
 * Por item, o editor guarda o último valor CONFIRMADO pelo servidor e o valor LOCAL ainda não salvo:
 * - um envio por item de cada vez, sempre com a versão confirmada; se a pessoa mudou de novo durante o envio, o
 *   valor mais novo sai em seguida;
 * - 409 do item: a versão atual é buscada. Igual ao local → resolvido; diferente → conflito, e a PESSOA decide
 *   ("manter a minha", reenviando sobre a versão atual, ou "usar a do servidor"). Nada é sobrescrito sozinho;
 * - sem resposta (rede, 5xx): o valor local fica e dá para tentar de novo. Repetir é seguro: se a tentativa
 *   anterior gravou, a versão antiga dá 409 e a conferência acima resolve;
 * - vistoria que deixou de ser rascunho, sumiu do escopo ou sessão encerrada: tudo para, e o local fica na tela.
 *
 * Nada é guardado fora da memória: sem armazenamento local, sem registro.
 */

export const torresChecklistQueryKey = (inspectionId: string) => [...TORRES_INSPECTIONS_QUERY_KEY, "checklist", inspectionId] as const;

export function checklistQueryOptions(api: Pick<TorresVistoriaApi, "getInspectionChecklist">, inspectionId: string) {
  return {
    queryKey: torresChecklistQueryKey(inspectionId),
    queryFn: ({ signal }: { signal: AbortSignal }) => api.getInspectionChecklist(inspectionId, { signal }),
    retry: false,
    staleTime: 30_000,
  };
}

export interface ChecklistAnswer {
  status: TorresChecklistStatus;
  notes: string | null;
}

/** Como o servidor grava a observação: CRLF → LF, aparada, vazio → null. */
export const normalizeChecklistNotes = (notes: string | null | undefined): string | null => notes?.replace(/\r\n?/g, "\n").trim() || null;
const sameAnswer = (a: ChecklistAnswer, b: ChecklistAnswer) => a.status === b.status && normalizeChecklistNotes(a.notes) === normalizeChecklistNotes(b.notes);

export interface ChecklistSummary {
  total: number;
  pending: number;
  conforme: number;
  naoConforme: number;
  naoAplicavel: number;
  missingNotes: number;
  complete: boolean;
}

/** Mesma regra do backend (summarizeChecklist) e do legado (validateChecklistCompletion). */
export function summarizeChecklistAnswers(answers: readonly ChecklistAnswer[]): ChecklistSummary {
  const count = (status: TorresChecklistStatus) => answers.filter((answer) => answer.status === status).length;
  const pending = count("PENDENTE");
  const missingNotes = answers.filter((answer) => answer.status === "NAO_CONFORME" && !answer.notes?.trim()).length;
  return {
    total: answers.length,
    pending,
    conforme: count("CONFORME"),
    naoConforme: count("NAO_CONFORME"),
    naoAplicavel: count("NA"),
    missingNotes,
    complete: answers.length > 0 && pending === 0 && missingNotes === 0,
  };
}

export type ChecklistItemProblem =
  /** Outra operação gravou o item: `current` é a versão atual. A pessoa decide. */
  | { kind: "conflict"; current: TorresChecklistItem }
  /** Sem confirmação (rede, servidor): dá para tentar de novo. */
  | { kind: "failed"; message: string }
  /** O servidor recusou este valor (ex.: observação fora da regra). */
  | { kind: "refused"; message: string };

export interface ChecklistItemState {
  category: string;
  name: string;
  criteria: string;
  /** Último valor confirmado pelo servidor. */
  saved: TorresChecklistItem;
  /** Valor ainda não confirmado; `null` = igual ao confirmado. */
  local: ChecklistAnswer | null;
  sending: boolean;
  problem: ChecklistItemProblem | null;
}

export interface ChecklistCategoryState {
  key: string;
  label: string;
  description: string;
  items: readonly ChecklistItemState[];
}

export type ChecklistBlock =
  | { reason: "not_draft"; message: string }
  | { reason: "not_found"; message: string }
  | { reason: "session"; message: string };

export interface ChecklistEditorState {
  inspectionId: string;
  editable: boolean;
  categories: readonly ChecklistCategoryState[];
  /** Algo impede continuar (a vistoria saiu do rascunho ou do escopo, ou a sessão acabou). */
  blocked: ChecklistBlock | null;
}

/** O que vale na tela para um item: o local, se houver; senão, o confirmado. */
export const effectiveAnswer = (item: ChecklistItemState): ChecklistAnswer => item.local ?? { status: item.saved.status, notes: item.saved.notes };

export const summarizeChecklistState = (state: ChecklistEditorState): ChecklistSummary =>
  summarizeChecklistAnswers(state.categories.flatMap((category) => category.items.map(effectiveAnswer)));

/** Há algo que não está confirmado no servidor (local, envio em andamento ou problema). */
export const hasUnsavedChecklist = (state: ChecklistEditorState): boolean =>
  state.categories.some((category) => category.items.some((item) => item.local !== null || item.sending || item.problem !== null));

export type ChecklistCompletion =
  | { ok: true }
  /** Respostas ainda não confirmadas: concluir agora poderia valer sobre o que não foi salvo. */
  | { ok: false; reason: "unsaved" }
  | { ok: false; reason: "incomplete"; pending: number; missingNotes: number };

/** Pode concluir? Só com tudo salvo, sem pendentes e com observação em todo apontamento. */
export function checkChecklistCompletion(state: ChecklistEditorState): ChecklistCompletion {
  if (hasUnsavedChecklist(state)) return { ok: false, reason: "unsaved" };
  const summary = summarizeChecklistState(state);
  return summary.complete ? { ok: true } : { ok: false, reason: "incomplete", pending: summary.pending, missingNotes: summary.missingNotes };
}

const UNCONFIRMED = "Não dá para saber se foi salvo. Sua resposta continua na tela: tente de novo.";

function describeSaveError(error: unknown): { block?: ChecklistBlock; problem?: ChecklistItemProblem; conflict?: boolean } {
  if (!isTorresApiError(error)) return { problem: { kind: "failed", message: `O servidor não confirmou a resposta. ${UNCONFIRMED}` } };
  if (error.status === 409 && error.code === "CHECKLIST_ITEM_VERSION_CONFLICT") return { conflict: true };
  if (error.status === 409 && error.code === "INSPECTION_INVALID_STATE") {
    return { block: { reason: "not_draft", message: "Esta vistoria não é mais um rascunho: o checklist ficou só para consulta. As respostas não salvas continuam na tela." } };
  }
  switch (error.kind) {
    case "not_found":
      return { block: { reason: "not_found", message: "A vistoria não foi encontrada: ela pode ter sido excluída ou não estar mais disponível para a sua conta." } };
    case "unauthorized":
    case "session_changed":
      return { block: { reason: "session", message: "Sua sessão terminou ou mudou em outra aba. As respostas não salvas não foram gravadas." } };
    case "validation":
      return { problem: { kind: "refused", message: "O servidor recusou esta resposta. Revise a observação e tente de novo." } };
    case "forbidden":
      return { problem: { kind: "refused", message: "Seu acesso não permite responder o checklist desta vistoria." } };
    case "rate_limited":
      return { problem: { kind: "refused", message: "Muitas requisições. Aguarde um pouco e tente de novo." } };
    case "network":
      return { problem: { kind: "failed", message: `Não foi possível comunicar com o servidor. ${UNCONFIRMED}` } };
    case "unavailable":
      return { problem: { kind: "failed", message: `Serviço temporariamente indisponível. ${UNCONFIRMED}` } };
    default:
      return error.status !== null && error.status >= 400 && error.status < 500
        ? { problem: { kind: "refused", message: "O servidor recusou esta resposta." } }
        : { problem: { kind: "failed", message: `O servidor não confirmou a resposta. ${UNCONFIRMED}` } };
  }
}

export interface ChecklistEditor {
  getState(): ChecklistEditorState;
  subscribe(listener: () => void): () => void;
  /** Muda a resposta na tela. `send: false` (digitando a observação): só guarda; o envio vem com `commit`. */
  edit(category: string, name: string, answer: ChecklistAnswer, options?: { send?: boolean }): void;
  /** Envia o que estiver pendente no item (ex.: ao sair do campo de observação). */
  commit(category: string, name: string): void;
  /** Conflito: reenvia a resposta da pessoa sobre a versão atual. */
  keepMine(category: string, name: string): void;
  /** Conflito: descarta a resposta da pessoa e fica a do servidor. */
  useServer(category: string, name: string): void;
  /** Falha sem confirmação ou recusa: tenta de novo com o valor da tela. */
  retry(category: string, name: string): void;
  /** A tela saiu (ou a sessão mudou): respostas atrasadas são ignoradas e nada mais é enviado. */
  dispose(): void;
  /**
   * A tela voltou a montar o MESMO editor (o StrictMode do React monta, desmonta e monta de novo em desenvolvimento).
   * Respostas que chegaram enquanto ele estava descartado continuam ignoradas.
   */
  resume(): void;
}

type Api = Pick<TorresVistoriaApi, "saveChecklistItem" | "getInspectionChecklist">;

/** Um por checklist aberto. */
export function createChecklistEditor(api: Api, checklist: TorresChecklist): ChecklistEditor {
  let state: ChecklistEditorState = {
    inspectionId: checklist.inspectionId,
    editable: checklist.editable,
    blocked: null,
    categories: checklist.categories.map((category) => ({
      key: category.key,
      label: category.label,
      description: category.description,
      items: category.items.map((item) => ({ category: category.key, name: item.name, criteria: item.criteria, saved: item, local: null, sending: false, problem: null })),
    })),
  };
  const listeners = new Set<() => void>();
  let disposed = false;

  const find = (category: string, name: string) =>
    state.categories.find((entry) => entry.key === category)?.items.find((item) => item.name === name) ?? null;
  const update = (category: string, name: string, change: (item: ChecklistItemState) => ChecklistItemState) => {
    state = {
      ...state,
      categories: state.categories.map((entry) =>
        entry.key !== category ? entry : { ...entry, items: entry.items.map((item) => (item.name === name ? change(item) : item)) },
      ),
    };
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const canWrite = () => !disposed && state.editable && state.blocked === null;

  /** Item atual depois de um 409: a versão de agora no servidor. */
  async function reconcile(category: string, name: string) {
    let current: TorresChecklistItem | undefined;
    let editable = state.editable;
    try {
      const fresh = await api.getInspectionChecklist(state.inspectionId);
      current = fresh.categories.find((entry) => entry.key === category)?.items.find((item) => item.name === name);
      editable = fresh.editable;
    } catch (error) {
      if (disposed) return;
      const { block } = describeSaveError(error);
      if (block) state = { ...state, blocked: block };
      else update(category, name, (item) => ({ ...item, sending: false, problem: { kind: "failed", message: "O item foi alterado em outro lugar, mas não foi possível buscar a versão atual. Tente de novo." } }));
      return notify();
    }
    if (disposed) return;
    if (!editable) state = { ...state, editable: false, blocked: { reason: "not_draft", message: "Esta vistoria não é mais um rascunho: o checklist ficou só para consulta. As respostas não salvas continuam na tela." } };
    if (!current) return notify();
    const latest = current;
    update(category, name, (item) => {
      const mine = item.local;
      // A tela já mostrava o que está no servidor (ex.: a tentativa anterior gravou): resolvido.
      if (!mine || sameAnswer(mine, latest)) return { ...item, saved: latest, local: null, sending: false, problem: null };
      return { ...item, saved: latest, sending: false, problem: { kind: "conflict", current: latest } };
    });
    notify();
  }

  async function flush(category: string, name: string) {
    const item = find(category, name);
    if (!item || item.sending || item.problem || !item.local || !canWrite()) return;
    if (sameAnswer(item.local, item.saved)) {
      update(category, name, (entry) => ({ ...entry, local: null }));
      return notify();
    }
    const sent = item.local;
    update(category, name, (entry) => ({ ...entry, sending: true }));
    notify();
    try {
      const saved = await api.saveChecklistItem(state.inspectionId, {
        category,
        itemName: name,
        status: sent.status,
        notes: normalizeChecklistNotes(sent.notes),
        rowVersion: item.saved.rowVersion,
      });
      if (disposed) return;
      update(category, name, (entry) => ({ ...entry, saved: saved.item, sending: false, local: entry.local && sameAnswer(entry.local, saved.item) ? null : entry.local }));
      notify();
      // A pessoa mudou de novo durante o envio: o valor mais novo sai agora, sobre a versão recém-confirmada.
      void flush(category, name);
    } catch (error) {
      if (disposed) return;
      const outcome = describeSaveError(error);
      if (outcome.conflict) return reconcile(category, name);
      if (outcome.block) state = { ...state, blocked: outcome.block };
      update(category, name, (entry) => ({ ...entry, sending: false, problem: outcome.problem ?? null }));
      notify();
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    edit(category, name, answer, { send = true } = {}) {
      const item = find(category, name);
      if (!item || !canWrite()) return;
      // Recusa anterior: a pessoa corrigiu, então a mensagem sai. Conflito e falha só saem pela decisão dela.
      update(category, name, (entry) => ({
        ...entry,
        local: sameAnswer(answer, entry.saved) && !entry.sending ? null : answer,
        problem: entry.problem?.kind === "refused" ? null : entry.problem,
      }));
      notify();
      if (send) void flush(category, name);
    },
    commit: (category, name) => void flush(category, name),
    keepMine(category, name) {
      update(category, name, (entry) => (entry.problem?.kind === "conflict" ? { ...entry, problem: null } : entry));
      notify();
      void flush(category, name);
    },
    useServer(category, name) {
      update(category, name, (entry) => (entry.problem?.kind === "conflict" ? { ...entry, local: null, problem: null } : entry));
      notify();
    },
    retry(category, name) {
      update(category, name, (entry) => (entry.problem && entry.problem.kind !== "conflict" ? { ...entry, problem: null } : entry));
      notify();
      void flush(category, name);
    },
    dispose() {
      disposed = true;
    },
    resume() {
      disposed = false;
    },
  };
}
