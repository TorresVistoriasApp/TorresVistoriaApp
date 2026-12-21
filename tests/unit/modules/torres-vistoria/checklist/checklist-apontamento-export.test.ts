import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/infra/supabase/queries";
import { setPageIdentity } from "@/infra/supabase/session-bound-fetch";
import { validateChecklistCompletion } from "@/modules/torres-vistoria/components/forms/checklist-form";
import { CompactChecklistForm } from "@/modules/torres-vistoria/components/checklist/compact-checklist-form";
import { buildLaudoReadiness } from "@/modules/torres-vistoria/components/laudo/laudo-readiness";
import {
  formatChecklistIssueNotes,
  parseChecklistIssueNotes,
} from "@/modules/torres-vistoria/domain/checklist/checklist-issue-options";
import { ChecklistStatus } from "@/modules/torres-vistoria/domain/enums";
import {
  confirmChecklistSaved,
  useInspectionChecklist,
  useUpdateChecklistItem,
} from "@/modules/torres-vistoria/hooks/use-checklist";
import { mutations } from "@/modules/torres-vistoria/repositories/vistoria-mutations";
import { checklistService, type ChecklistItem } from "@/modules/torres-vistoria/services/checklist-service";
import type { Inspection } from "@/modules/torres-vistoria/services/inspection-service";
import { closeSessionStorage, openSessionStorage } from "@/shared/lib/session-storage";

vi.mock("@/core/auth/user-context", () => ({ useUser: () => ({ tenantId: "t1" }) }));

const TETO = ["ESTRUTURA", "Teto / vigia"] as const;
const { CONFORME, NAO_CONFORME, NA, PENDENTE } = ChecklistStatus;

function item(id: string, status: string, notes: string | null = null): ChecklistItem {
  return { id, inspection_id: "v1", tenant_id: "t1", category: TETO[0], item_name: TETO[1], status, notes };
}

const chips = (codes: string[], manual?: string) => formatChecklistIssueNotes(...TETO, codes, manual);

/** Mesma checagem que libera ou bloqueia o download do laudo. */
function exportAllows(items: ChecklistItem[]): boolean {
  return buildLaudoReadiness({} as Inspection, items, []).find((r) => r.id === "checklist")!.ok;
}

describe("regra: apontamento preenchido por opção ou por texto", () => {
  it.each([
    ["Repintado", NAO_CONFORME, chips(["repintado"]), true],
    ["Com massa", NAO_CONFORME, chips(["com_massa"]), true],
    ["Repintado + Com massa", NAO_CONFORME, chips(["repintado", "com_massa"]), true],
    ["só descrição", NAO_CONFORME, chips([], "Solda irregular"), true],
    ["opção + descrição", NAO_CONFORME, chips(["repintado"], "Lado esquerdo"), true],
    ["sem informação", NAO_CONFORME, chips([]), false],
    ["só espaços", NAO_CONFORME, "   ", false],
    ["Aprovado", CONFORME, null, true],
    ["N/A", NA, null, true],
    ["Pendente", PENDENTE, null, false],
  ])("%s", (_label, status, notes, allowed) => {
    const items = [item("1", status, notes)];
    expect(validateChecklistCompletion(items).valid).toBe(allowed);
    expect(exportAllows(items)).toBe(allowed);
  });

  it("vários completos liberam; um único incompleto entre eles bloqueia", () => {
    const complete = [
      item("1", NAO_CONFORME, chips(["repintado", "com_massa"])),
      item("2", NAO_CONFORME, chips(["riscado"])),
      item("3", NAO_CONFORME, "Texto livre"),
      item("4", CONFORME),
      item("5", NA),
    ];
    expect(exportAllows(complete)).toBe(true);
    const oneMissing = [...complete, item("6", NAO_CONFORME)];
    expect(exportAllows(oneMissing)).toBe(false);
    expect(validateChecklistCompletion(oneMissing).missingNotesCount).toBe(1);
  });

  it("a seção só aparece concluída quando a exportação também a aceitaria", () => {
    const showsComplete = (items: ChecklistItem[]) =>
      renderToStaticMarkup(createElement(CompactChecklistForm, { items, onUpdate: () => undefined })).includes(
        "border-success-border",
      );
    expect(showsComplete([item("1", CONFORME), item("2", NAO_CONFORME)])).toBe(false);
    expect(showsComplete([item("1", CONFORME), item("2", NAO_CONFORME, "Repintado")])).toBe(true);
  });
});

describe("toques seguidos com rede lenta", () => {
  type Request = { id: string; answered: boolean; commit: () => void; fail: () => void };
  let client: QueryClient;
  let server: ChecklistItem[];
  let requests: Request[];
  let edit: ReturnType<typeof useUpdateChecklistItem>;

  const key = queryKeys.checklist("v1");
  const cached = () => client.getQueryData<ChecklistItem[]>(key)!;
  const notesOf = (list: ChecklistItem[], id = "1") => list.find((i) => i.id === id)!.notes;
  const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
  const refetch = () => client.refetchQueries({ queryKey: key, type: "all" });

  async function tap(id: string, status: string, notes: string | null) {
    void edit.mutateAsync({ id, patch: { status: status as typeof CONFORME, notes } }).catch(() => undefined);
    await flush();
  }

  async function answer(request: Request | undefined, how: "commit" | "fail" = "commit") {
    if (!request || request.answered) return;
    request.answered = true;
    request[how]();
    await flush();
  }

  /** Atende tudo que ainda estiver na fila, inclusive o que só sai depois. */
  async function drain() {
    for (let i = 0; i < requests.length; i += 1) await answer(requests[i]);
  }

  beforeEach(() => {
    openSessionStorage({ accountId: "a", sessionId: "a", confirm: () => true });
    server = [item("1", PENDENTE), item("2", PENDENTE)];
    requests = [];
    vi.spyOn(checklistService, "syncWithCatalog").mockImplementation(async () => structuredClone(server));
    vi.spyOn(mutations.checklist, "updateItem").mockImplementation(((id: string, patch: Partial<ChecklistItem>) =>
      new Promise((resolve) => {
        requests.push({
          id,
          answered: false,
          commit: () => {
            server = server.map((i) => (i.id === id ? { ...i, ...patch } : i));
            resolve({ data: server.find((i) => i.id === id), error: null });
          },
          fail: () => resolve({ data: null, error: { message: "rede" } }),
        });
      })) as never);

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(key, structuredClone(server));
    const Probe = () => {
      useInspectionChecklist("v1");
      edit = useUpdateChecklistItem("v1");
      return null;
    };
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  });

  afterEach(async () => {
    await drain();
    closeSessionStorage();
    vi.restoreAllMocks();
  });

  it("a resposta de 'Apontamento' não apaga as opções marcadas depois", async () => {
    await tap("1", NAO_CONFORME, null);
    await tap("1", NAO_CONFORME, "Repintado");
    await tap("1", NAO_CONFORME, "Repintado; Com massa");
    await answer(requests[0]);

    expect(notesOf(cached())).toBe("Repintado; Com massa");
    expect(validateChecklistCompletion(cached()).missingNotesCount).toBe(0);
  });

  it("gravações do mesmo item chegam ao banco na ordem dos toques", async () => {
    await tap("1", NAO_CONFORME, null);
    await tap("1", NAO_CONFORME, "Repintado; Com massa");
    // Se as duas estiverem no ar, a mais antiga é a última a ser aplicada.
    await answer(requests[1]);
    await drain();

    expect(notesOf(server)).toBe("Repintado; Com massa");
  });

  it("salvar, recarregar e validar de novo mantém o apontamento", async () => {
    await tap("1", NAO_CONFORME, null);
    await tap("1", NAO_CONFORME, "Repintado; Com massa");
    await tap("2", CONFORME, null);
    await drain();
    client.setQueryData(key, []);
    await refetch();

    expect(exportAllows(cached())).toBe(true);
    expect(parseChecklistIssueNotes(...TETO, notesOf(cached())).issueCodes).toEqual(["repintado", "com_massa"]);
  });

  it("releitura no meio de uma gravação não volta ao valor antigo", async () => {
    await tap("1", NAO_CONFORME, "Repintado");
    await refetch();
    expect(notesOf(cached())).toBe("Repintado");
  });

  it("falha ao salvar um item não desfaz o apontamento de outro", async () => {
    await tap("2", CONFORME, null);
    await tap("1", NAO_CONFORME, "Repintado");
    await answer(requests.find((r) => r.id === "2"), "fail");

    expect(notesOf(cached(), "1")).toBe("Repintado");
    expect(cached().find((i) => i.id === "2")!.status).toBe(PENDENTE);
  });

  it("se as opções não foram salvas, volta ao que está no banco e continua bloqueando", async () => {
    await tap("1", NAO_CONFORME, null);
    await tap("1", NAO_CONFORME, "Repintado");
    await tap("1", NAO_CONFORME, "Repintado; Com massa");
    await answer(requests[0]);
    await answer(requests[1], "fail");
    await answer(requests[2], "fail");

    expect(cached().find((i) => i.id === "1")).toEqual(server[0]);
    expect(validateChecklistCompletion(cached()).missingNotesCount).toBe(1);
  });

  it("desmarcar a última opção volta a bloquear", async () => {
    await tap("1", NAO_CONFORME, "Repintado");
    await tap("1", NAO_CONFORME, null);
    await drain();
    expect(notesOf(server)).toBeNull();
    expect(validateChecklistCompletion(cached()).missingNotesCount).toBe(1);
  });

  it("gravação na fila não sai com a sessão de outra conta", async () => {
    const login = (id: string) => setPageIdentity({ userId: id, sessionId: id });
    login("a");
    await tap("1", NAO_CONFORME, null);
    await tap("1", NAO_CONFORME, "Repintado");
    login("b");
    const sent = requests.length;
    await answer(requests[0]);
    expect(requests).toHaveLength(sent);
    setPageIdentity(null);
  });

  describe("confirmar o checklist antes da emissão oficial", () => {
    /** Resultado da confirmação, para ver se ela já terminou. */
    function confirm(timeoutMs?: number) {
      const state: { items?: ChecklistItem[]; error?: string } = {};
      const done = confirmChecklistSaved(client, "v1", timeoutMs).then(
        (items) => void (state.items = items),
        (error: Error) => void (state.error = error.message),
      );
      return { state, done };
    }

    it("sem gravação pendente, devolve o que está no banco", async () => {
      await tap("1", NAO_CONFORME, "Repintado; Com massa");
      await drain();
      const { state, done } = confirm();
      await done;
      expect(state).toEqual({ items: server });
    });

    it.each([1, 3, 8, 9])("espera todas as gravações: %i item(ns)", async (count) => {
      const ids = Array.from({ length: count }, (_, i) => String(i + 1));
      server = ids.map((id) => item(id, PENDENTE));
      client.setQueryData(key, structuredClone(server));
      for (const id of ids) {
        await tap(id, NAO_CONFORME, null);
        await tap(id, NAO_CONFORME, "Repintado; Com massa");
      }
      const { state, done } = confirm();
      for (let i = 0; i < count * 2 - 1; i += 1) await answer(requests[i]);
      expect(state).toEqual({});

      await drain();
      await done;
      expect(state.items).toEqual(server);
      expect(server.every((i) => i.notes === "Repintado; Com massa")).toBe(true);
    });

    it("gravação que falha impede a emissão; salvar de novo libera", async () => {
      await tap("2", CONFORME, null);
      await tap("1", NAO_CONFORME, "Repintado");
      const first = confirm();
      await answer(requests[0]);
      await answer(requests[1], "fail");
      await first.done;
      expect(first.state.error).toMatch(/não foi salva/);

      await tap("1", NAO_CONFORME, "Repintado");
      await drain();
      const second = confirm();
      await second.done;
      expect(second.state.items).toEqual(server);
    });

    it("falha já substituída por uma edição salva não impede", async () => {
      await tap("1", NAO_CONFORME, null);
      await tap("1", NAO_CONFORME, "Repintado");
      const { state, done } = confirm();
      await answer(requests[0], "fail");
      await drain();
      await done;
      expect(state.items).toEqual(server);
    });

    it("gravação sem resposta: desiste no prazo e permite tentar de novo", async () => {
      await tap("1", NAO_CONFORME, "Repintado");
      const first = confirm(40);
      await first.done;
      expect(first.state.error).toMatch(/ainda não foi salvo/);

      await drain();
      const second = confirm();
      await second.done;
      expect(second.state.items).toEqual(server);
    });

    it("banco diferente da tela impede a emissão e a tela passa a mostrar o banco", async () => {
      server = server.map((i) => (i.id === "1" ? { ...i, status: CONFORME } : i));
      const { state, done } = confirm();
      await done;
      expect(state.error).toMatch(/diferente/);
      expect(cached()).toEqual(server);
    });

    it("falha ao reler o banco impede a emissão", async () => {
      vi.mocked(checklistService.syncWithCatalog).mockRejectedValue(new Error("rede"));
      const { state, done } = confirm();
      await done;
      expect(state.error).toBe("rede");
    });

    it("sem conexão, responde na hora", async () => {
      onlineManager.setOnline(false);
      const { state, done } = confirm();
      await done.finally(() => onlineManager.setOnline(true));
      expect(state.error).toMatch(/Sem conexão/);
    });
  });
});
