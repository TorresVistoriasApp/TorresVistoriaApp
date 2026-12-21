import { prepareInspectionEdit, type InspectionEdit, type InspectionFormErrors, type InspectionFormValues } from "@/app/torres/torres-inspection-form";
import { INSPECTION_CONTENT_FIELDS, isTorresApiError, type TorresInspection, type TorresVistoriaApi } from "@/infra/torres-api";

/**
 * Envio da edição de rascunho no modo Torres (P1.6.4.4), sem React.
 *
 * Diferente da criação, repetir é seguro: se a tentativa anterior chegou a gravar, a versão antiga é recusada (409)
 * e nada é sobrescrito. Por isso uma falha sem confirmação não tranca o envio. O 409 tranca: a versão usada é
 * sempre a que a pessoa abriu, nunca uma mais nova buscada em silêncio.
 *
 * Depois do conflito (P1.6.4.5), só `adopt` muda a versão: chamado quando a pessoa termina de decidir sobre a versão
 * atual que ela mesma pediu para buscar. Ele não envia nada.
 */
export type InspectionEditOutcome =
  | { status: "saved"; inspection: TorresInspection }
  | { status: "invalid"; errors: InspectionFormErrors }
  /** `unconfirmed`: uma tentativa anterior ficou sem resposta e pode ter sido gravada. */
  | { status: "unchanged"; unconfirmed: boolean }
  /** O servidor recusou: nada foi salvo, e dá para corrigir e enviar de novo. */
  | { status: "refused"; message: string; errors: InspectionFormErrors; sessionEnded: boolean }
  /** Sem confirmação: pode ter sido salvo. Enviar de novo é seguro. */
  | { status: "failed"; message: string }
  /** 409: esta tela não envia mais. */
  | { status: "conflict"; reason: "changed" | "not_draft"; unconfirmed: boolean };

type Failure = Extract<InspectionEditOutcome, { status: "refused" | "failed" | "conflict" }>;

const UNCONFIRMED = "Não dá para saber se as alterações foram salvas. O que você digitou continua nesta tela: tente salvar de novo.";

function describeFailure(error: unknown, unconfirmed: boolean): Failure {
  const kind = isTorresApiError(error) ? error.kind : null;
  if (!isTorresApiError(error) || error.status === null || error.status < 400 || error.status > 499) {
    if (kind === "network") return { status: "failed", message: `Não foi possível comunicar com o servidor. ${UNCONFIRMED}` };
    if (kind === "unavailable") return { status: "failed", message: `Serviço temporariamente indisponível. ${UNCONFIRMED}` };
    return { status: "failed", message: `O servidor não confirmou a operação. ${UNCONFIRMED}` };
  }
  if (error.code === "INSPECTION_VERSION_CONFLICT") return { status: "conflict", reason: "changed", unconfirmed };
  if (error.code === "INSPECTION_INVALID_STATE") return { status: "conflict", reason: "not_draft", unconfirmed };

  const refused = (message: string, errors: InspectionFormErrors = {}, sessionEnded = false) => ({ status: "refused", message, errors, sessionEnded }) as const;
  if (error.code === "INSPECTION_TYPE_UNAVAILABLE") {
    const message = "O tipo escolhido não está mais disponível. Escolha outro ou mantenha o tipo atual.";
    return refused(message, { inspectionTypeId: message });
  }
  switch (kind) {
    case "validation": {
      const fields = INSPECTION_CONTENT_FIELDS.filter((name) => error.invalidFields.includes(name));
      return refused(
        fields.length > 0 ? "O servidor recusou alguns campos. Corrija-os e salve de novo." : "O servidor recusou os dados. As alterações não foram salvas.",
        Object.fromEntries(fields.map((name) => [name, "Valor não aceito pelo servidor."])),
      );
    }
    case "unauthorized":
    case "session_changed":
      return refused("Sua sessão terminou ou mudou em outra aba. As alterações não foram salvas.", {}, true);
    case "forbidden":
      return refused("Seu acesso não permite editar esta vistoria. As alterações não foram salvas.");
    case "not_found":
      return refused("Vistoria não encontrada. Ela pode ter sido excluída ou não estar mais disponível para a sua conta. As alterações não foram salvas.");
    case "rate_limited":
      return refused("Muitas requisições. As alterações não foram salvas. Aguarde um pouco e salve de novo.");
    default:
      return refused("O servidor recusou o pedido. As alterações não foram salvas.");
  }
}

export interface InspectionEditor {
  /** A vistoria sobre a qual se edita: a aberta ou, depois de salvar, a salva. */
  original(): TorresInspection;
  /** O que seria enviado, sem enviar. */
  prepare(values: Partial<InspectionFormValues>): InspectionEdit;
  /** `null` na hora, sem requisição, enquanto há um envio em andamento e depois de um 409. */
  save(values: Partial<InspectionFormValues>): Promise<InspectionEditOutcome> | null;
  /**
   * Passa a editar sobre `current` (a versão atual, buscada depois de um conflito) e libera o envio. Recusa, sem
   * mudar nada, outra vistoria, uma que não é mais rascunho, uma versão que não é mais nova, ou com envio em andamento.
   */
  adopt(current: TorresInspection): boolean;
}

/** Um por vistoria aberta para edição. */
export function createInspectionEditor(api: Pick<TorresVistoriaApi, "updateInspection">, inspection: TorresInspection): InspectionEditor {
  let original = inspection;
  let locked = false;
  let unconfirmed = false;
  let sending = false;

  const send = async (values: Partial<InspectionFormValues>): Promise<InspectionEditOutcome> => {
    const prepared = prepareInspectionEdit(original, values);
    if (!prepared.ok) return prepared.reason === "unchanged" ? { status: "unchanged", unconfirmed } : { status: "invalid", errors: prepared.errors };
    // Antes do primeiro `await`: outro clique já encontra o envio trancado.
    [locked, sending] = [true, true];
    try {
      original = await api.updateInspection(original.id, { rowVersion: prepared.rowVersion, ...prepared.changes });
      [locked, unconfirmed] = [false, false];
      return { status: "saved", inspection: original };
    } catch (error) {
      const failure = describeFailure(error, unconfirmed);
      locked = failure.status === "conflict";
      if (failure.status === "failed") unconfirmed = true;
      return failure;
    } finally {
      sending = false;
    }
  };
  return {
    original: () => original,
    prepare: (values) => prepareInspectionEdit(original, values),
    save: (values) => (locked ? null : send(values)),
    adopt(current) {
      if (sending || current.id !== original.id || current.status !== "DRAFT" || current.rowVersion <= original.rowVersion) return false;
      // A versão buscada é a referência: o que ela tem está confirmado no servidor.
      [original, locked, unconfirmed] = [current, false, false];
      return true;
    },
  };
}
