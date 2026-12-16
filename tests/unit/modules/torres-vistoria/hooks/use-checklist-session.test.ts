import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useUpdateChecklistItem } from "@/modules/torres-vistoria/hooks/use-checklist";
import { checklistService } from "@/modules/torres-vistoria/services/checklist-service";
import { queryKeys } from "@/infra/supabase/queries";
import { closeSessionStorage, openSessionStorage } from "@/shared/lib/session-storage";

/** Duas contas da mesma empresa veem a mesma vistoria; a resposta da primeira chega com a segunda conectada. */

afterEach(() => {
  closeSessionStorage();
  vi.restoreAllMocks();
});

it.each([
  ["sucesso", (item: unknown) => Promise.resolve(item)],
  ["erro (desfaria a alteração com o cache antigo)", () => Promise.reject(new Error("falha"))],
])("resposta de A com B ativa, %s: o checklist de B não muda", async (_label, respond) => {
  openSessionStorage({ accountId: "a", sessionId: "a", confirm: () => true });
  const client = new QueryClient();
  const key = queryKeys.checklist("v1");
  client.setQueryData(key, [{ id: "1", status: "visto-por-a" }]);
  let release!: () => void;
  vi.spyOn(checklistService, "updateItem").mockImplementation(async () => {
    await new Promise<void>((resolve) => (release = resolve));
    return respond({ id: "1", status: "de-a" }) as never;
  });

  let update!: ReturnType<typeof useUpdateChecklistItem>;
  const Probe = () => {
    update = useUpdateChecklistItem("v1");
    return null;
  };
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  const pending = update.mutateAsync({ id: "1", patch: { status: "de-a" } }).catch(() => undefined);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));

  openSessionStorage({ accountId: "b", sessionId: "b", confirm: () => true });
  client.clear();
  client.setQueryData(key, [{ id: "1", status: "de-b" }]);
  release();
  await pending;
  expect(client.getQueryData(key)).toEqual([{ id: "1", status: "de-b" }]);
});
