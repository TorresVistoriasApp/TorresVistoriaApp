import { prepareInspectionCreation, type InspectionFormErrors, type InspectionFormValues } from "@/app/torres/torres-inspection-form";
import { INSPECTION_CONTENT_FIELDS, isTorresApiError, type TorresInspection, type TorresVistoriaApi } from "@/infra/torres-api";

/**
 * Envio da criação de vistoria no modo Torres (P1.6.4.3), sem React.
 *
 * A criação não é idempotente: repetir cria OUTRA vistoria. Por isso só uma recusa clara do servidor
 * (4xx) libera um novo envio. Qualquer outro fim sem sucesso é incerto e tranca o envio.
 */
export type InspectionCreateOutcome =
  | { status: "created"; inspection: TorresInspection }
  | { status: "invalid"; errors: InspectionFormErrors }
  | { status: "empty" }
  /** O servidor recusou: nada foi criado, e dá para corrigir e enviar de novo. */
  | { status: "refused"; message: string; errors: InspectionFormErrors; sessionEnded: boolean }
  /** Sem confirmação: a vistoria pode ter sido criada. */
  | { status: "uncertain" };

function describeRefusal(error: unknown): Extract<InspectionCreateOutcome, { status: "refused" }> | null {
  if (!isTorresApiError(error) || error.status === null || error.status < 400 || error.status > 499) return null;
  const refused = (message: string, errors: InspectionFormErrors = {}, sessionEnded = false) => ({ status: "refused", message, errors, sessionEnded }) as const;

  if (error.code === "INSPECTION_TYPE_UNAVAILABLE") {
    const message = "Este tipo de vistoria não está mais disponível. Escolha outro.";
    return refused(message, { inspectionTypeId: message });
  }
  switch (error.kind) {
    case "validation": {
      const fields = INSPECTION_CONTENT_FIELDS.filter((name) => error.invalidFields.includes(name));
      return refused(
        fields.length > 0 ? "O servidor recusou alguns campos. Corrija-os e envie de novo." : "O servidor recusou os dados. A vistoria não foi criada.",
        Object.fromEntries(fields.map((name) => [name, "Valor não aceito pelo servidor."])),
      );
    }
    case "unauthorized":
    case "session_changed":
      return refused("Sua sessão terminou ou mudou em outra aba. A vistoria não foi criada.", {}, true);
    case "forbidden":
      return refused("Seu acesso não permite criar vistorias nesta empresa.");
    case "rate_limited":
      return refused("Muitas requisições. A vistoria não foi criada. Aguarde um pouco e envie de novo.");
    default:
      return refused("O servidor recusou o pedido. A vistoria não foi criada.");
  }
}

/**
 * Um por tela aberta. Devolve `null` na hora, sem requisição, enquanto há um envio em andamento, depois de criar
 * e depois de um fim incerto.
 */
export function createInspectionCreator(api: Pick<TorresVistoriaApi, "createInspection">) {
  let locked = false;
  const send = async (values: Partial<InspectionFormValues>): Promise<InspectionCreateOutcome> => {
    const prepared = prepareInspectionCreation(values);
    if (!prepared.ok) return prepared.reason === "empty" ? { status: "empty" } : { status: "invalid", errors: prepared.errors };
    // Antes do primeiro `await`: outro clique já encontra o envio trancado.
    locked = true;
    try {
      return { status: "created", inspection: await api.createInspection(prepared.input) };
    } catch (error) {
      const refusal = describeRefusal(error);
      if (!refusal) return { status: "uncertain" };
      locked = false;
      return refusal;
    }
  };
  return (values: Partial<InspectionFormValues>): Promise<InspectionCreateOutcome> | null => (locked ? null : send(values));
}
