import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTorresAuthRuntime, TorresApp, TorresAuthProvider, type TorresAuthRuntime } from "@/app/torres";
import { readLgpdConsent, saveLgpdConsent } from "@/core/compliance/lgpd";
import { runSessionCleanup } from "@/core/auth/session-cleanup";
import type { TorresAuthPort, TorresSessionView } from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";
import { registerDraftSessionData } from "@/modules/torres-vistoria/draft/register-session-data";
import { closeTorresStorage, createCleanupContext, currentStorageContext, openSessionStorage, openTorresStorage } from "@/shared/lib/session-storage";
import { fakeIndexedDb, fakeLocalStorage } from "../../../helpers/fake-browser-storage";
import { offlineStoreFor } from "@/modules/torres-vistoria/draft/lib/offline-store";
import {
  getRememberedActiveDraftId,
  getRememberedActiveDraftServiceId,
  rememberActiveDraftId,
  rememberActiveDraftServiceId,
} from "@/modules/torres-vistoria/draft/services/draft-service";

/**
 * Os dois provedores usam a mesma origem (`localhost:3000`): limpar um não pode
 * tocar nos dados do outro. Código real de rascunhos e do runtime Torres sobre um
 * IndexedDB e um localStorage em memória, compartilhados pelos dois modos.
 */

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const SUPABASE_USER = "33333333-3333-4333-8333-333333333333";
const EXPIRES = { idleExpiresAt: "2026-12-16T20:00:00.000Z", absoluteExpiresAt: "2026-12-17T08:00:00.000Z" };

const TORRES_ACCOUNT = "44444444-4444-4444-8444-444444444444";
const TORRES = { accountId: TORRES_ACCOUNT, tenantId: TENANT_A, sessionId: "t1" };
const TORRES_SPACE = `${TENANT_A}:${TORRES_ACCOUNT}`;

type Provider = "supabase" | "torres";
const setProvider = (provider: Provider) => vi.stubEnv("VITE_AUTH_PROVIDER", provider);

let idb: ReturnType<typeof fakeIndexedDb>;
let storage: Map<string, string>;
const runtimes: TorresAuthRuntime[] = [];

beforeEach(() => {
  idb = fakeIndexedDb();
  storage = new Map();
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", fakeLocalStorage(storage));
  // Conta Supabase com sessão aberta durante todo o teste.
  openSessionStorage({ accountId: SUPABASE_USER, sessionId: "s1", confirm: () => true });
  // Sessão Torres já identificada pelo servidor.
  openTorresStorage(TORRES);
});
afterEach(async () => {
  await closeTorresStorage(async () => undefined);
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Rascunho, vistoria pendente, foto na fila, ponteiros e consentimento do provedor. */
async function seed(provider: Provider) {
  setProvider(provider);
  await offlineStoreFor(currentStorageContext()).saveFormSnapshot({ inspectionId: "mesma-vistoria", data: { de: provider }, updatedAt: "2026-12-15" });
  await offlineStoreFor(currentStorageContext()).saveInspectionUpdate({ inspectionId: "mesma-vistoria", payload: { de: provider }, updatedAt: "2026-12-15" });
  await offlineStoreFor(currentStorageContext()).queuePhotoUpload({ id: "mesma-foto", tenantId: provider } as Parameters<ReturnType<typeof offlineStoreFor>["queuePhotoUpload"]>[0]);
  rememberActiveDraftId(currentStorageContext(), `rascunho-${provider}`);
  rememberActiveDraftServiceId(currentStorageContext(), `servico-${provider}`);
  saveLgpdConsent(provider === "torres");
}
let reads = 0;
async function read(provider: Provider) {
  setProvider(provider);
  // Depois de uma fronteira não há sessão Torres aberta: relê o mesmo espaço, como um login novo da mesma conta.
  if (provider === "torres" && !currentStorageContext().isCurrent()) openTorresStorage({ ...TORRES, sessionId: `releitura-${++reads}` });
  return {
    snapshot: (await offlineStoreFor(currentStorageContext()).getFormSnapshot("mesma-vistoria"))?.data.de ?? null,
    updates: (await offlineStoreFor(currentStorageContext()).listInspectionUpdates()).map((row) => row.payload.de),
    photos: (await offlineStoreFor(currentStorageContext()).listPhotoUploads()).map((row) => row.tenantId),
    draft: getRememberedActiveDraftId(currentStorageContext()),
    service: getRememberedActiveDraftServiceId(currentStorageContext()),
    consent: readLgpdConsent()?.analytics ?? null,
  };
}
const full = (provider: Provider) => ({
  snapshot: provider,
  updates: [provider],
  photos: [provider],
  draft: `rascunho-${provider}`,
  service: `servico-${provider}`,
  consent: provider === "torres",
});
/** O consentimento é preferência do aparelho: fica. */
const cleared = (provider: Provider) => ({ snapshot: null, updates: [], photos: [], draft: null, service: null, consent: provider === "torres" });

const member = (tenantId: string): TorresSessionView => ({
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: tenantId,
  role: UserRole.INSPECTOR,
  tenantSelectionRequired: false,
  mfaVerified: false,
  ...EXPIRES,
});
async function torresSession() {
  setProvider("torres");
  const port = {
    getSession: vi.fn(async () => member(TENANT_A)),
    login: vi.fn(async () => member(TENANT_A)),
    verifyMfa: vi.fn(),
    switchTenant: vi.fn(async (tenantId: string) => ({ activeTenantId: tenantId, ...EXPIRES })),
    logout: vi.fn(async () => undefined),
  } satisfies TorresAuthPort;
  // Limpeza REAL (`clearTorresLocalData`), sem substituição.
  const runtime = createTorresAuthRuntime({ api: port });
  runtimes.push(runtime);
  await runtime.controller.start();
  return { port, runtime };
}

describe("armazenamento local separado por provedor", () => {
  it("mesmos identificadores nos dois modos não colidem", async () => {
    await seed("supabase");
    await seed("torres");
    expect(await read("supabase")).toEqual(full("supabase"));
    expect(await read("torres")).toEqual(full("torres"));
    expect(idb.names()).toEqual([`torres-api:torres-vistoria-offline:${TORRES_SPACE}`, `torres-vistoria-offline:${SUPABASE_USER}`]);
    expect([...storage.keys()].sort()).toEqual([
      "torres-api:torres-lgpd-consent-v1",
      `torres-api:torres:active-draft-id:${TORRES_SPACE}`,
      `torres-api:torres_active_draft_service_id:${TORRES_SPACE}`,
      "torres-lgpd-consent-v1",
      `torres:active-draft-id:${SUPABASE_USER}`,
      `torres_active_draft_service_id:${SUPABASE_USER}`,
    ]);
  });

  it.each([
    ["logout", (runtime: TorresAuthRuntime) => runtime.controller.logout()],
    ["troca de empresa", (runtime: TorresAuthRuntime) => runtime.controller.switchTenant(TENANT_B)],
    ["outra sessão detectada", (runtime: TorresAuthRuntime) => runtime.endPreviousSession()],
    [
      "sessão encerrada",
      (runtime: TorresAuthRuntime, port: { getSession: ReturnType<typeof vi.fn> }) => {
        port.getSession.mockResolvedValue({ authenticated: false });
        return runtime.controller.revalidate();
      },
    ],
  ])("%s no modo Torres: só a saída pedida apaga os dados Torres; nenhum dado Supabase é tocado", async (label, act) => {
    await seed("supabase");
    await seed("torres");
    const { runtime, port } = await torresSession();
    await act(runtime, port);
    expect(await read("torres")).toEqual(label === "logout" ? cleared("torres") : full("torres"));
    expect(await read("supabase")).toEqual(full("supabase"));
  });

  it("limpeza de sessão Supabase (a registrada na inicialização) não apaga dados Torres", async () => {
    await seed("torres");
    await seed("supabase");
    registerDraftSessionData();
    await runSessionCleanup(createCleanupContext(SUPABASE_USER, "s1").context);
    expect(await read("supabase")).toEqual(cleared("supabase"));
    expect(await read("torres")).toEqual(full("torres"));
  });

  it("falha ao encerrar o espaço da empresa anterior: interface bloqueada, sem a empresa nova; a nova tentativa libera", async () => {
    await seed("supabase");
    await seed("torres");
    const { runtime, port } = await torresSession();
    port.getSession.mockResolvedValue(member(TENANT_B));
    idb.fail(true);
    await runtime.controller.switchTenant(TENANT_B);
    expect(runtime.controller.getState()).toEqual({ status: "error", error: "cleanup_failed" });
    const markup = renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(TorresApp)));
    expect(markup).toContain("Sessão bloqueada");
    expect(markup).not.toMatch(/Dashboard|Carregando sua conta/);

    idb.fail(false);
    await runtime.controller.revalidate();
    expect(runtime.controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
    expect(await read("torres")).toEqual(full("torres"));
    expect(await read("supabase")).toEqual(full("supabase"));
  });
});
