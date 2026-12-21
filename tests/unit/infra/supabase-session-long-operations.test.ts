import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../../helpers/fake-browser-storage";

/**
 * Operações de várias etapas com a conta trocada NO MEIO, na mesma aba. Serviços e
 * cliente Supabase REAIS; só a rede é falsa. Nenhuma etapa iniciada por A pode sair
 * com o token da sessão seguinte, seja de B ou de um login novo da própria A.
 */

const TENANT = "11111111-1111-4111-8111-111111111111";
const INSPECTION = "22222222-2222-4222-8222-222222222222";
const PHOTO_PATH = `${TENANT}/${INSPECTION}/FRENTE/1.webp`;

vi.mock("@/shared/lib/compress-image", () => ({
  compressToWebP: async () => new Blob(["x"]),
  preparePhotoForUpload: async () => new Blob(["x"]),
  prepareUploadAssets: async () => ({ thumbnail: new Blob(["x"]), metadata: {} }),
}));
vi.mock("@/modules/torres-vistoria/services/laudo-pdf-download", () => ({
  generateLaudoPdf: async () => new Blob(["pdf"]),
  laudoPdfBlobToBase64: async () => "cGRm",
}));

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const stored = (id: string, sid: string, expiresAt = 9_999_999_999) =>
  JSON.stringify({
    access_token: `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: id, session_id: sid, exp: 9_999_999_999 })}.c2ln`,
    refresh_token: `r-${sid}`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: expiresAt,
    user: { id },
  });

type Sent = { method: string; path: string; sid: string | null };
let disk: Map<string, string>;
let sent: Sent[];
/** Chamado quando a resposta de cada requisição está pronta, antes de entregá-la. */
let onResponse: (index: number) => void | Promise<void>;
let failOnce: ((request: Sent) => Response | null) | null;

const row = {
  id: "1", tenant_id: TENANT, inspection_id: INSPECTION, storage_path: PHOTO_PATH, name: "Cautelar", category: "X", item_name: "Y",
  is_active: true, full_name: "A", trade_name: "T", status: "DRAFT", plate: "ABC1D23",
};
const report = {
  verificationCode: "V", validationUrl: "http://x", contentDigest: "d", issueToken: "t", integrityHash: "h", storagePath: "l.pdf",
};

async function load() {
  vi.resetModules();
  const identity = await import("@/infra/supabase/session-identity");
  const bound = await import("@/infra/supabase/session-bound-fetch");
  const key = identity.authStorageKey();
  const enter = (id: string, sid = id) => {
    disk.set(key, stored(id, sid));
    bound.setPageIdentity(identity.readStoredIdentity());
  };
  enter("a");
  const { openSessionStorage } = await import("@/shared/lib/session-storage");
  const current = { userId: "a", sessionId: "a" };
  openSessionStorage({ accountId: "a", sessionId: "a", confirm: () => identity.isStoredIdentity(current) });
  return { key, enter, identity, bound, db: (await import("@/infra/supabase/client")).db };
}

beforeEach(() => {
  disk = new Map();
  sent = [];
  onResponse = () => undefined;
  failOnce = null;
  vi.stubEnv("VITE_API_URL", "http://projeto.teste.local");
  vi.stubEnv("VITE_API_ANON_KEY", "chave-publica");
  vi.stubGlobal("localStorage", fakeLocalStorage(disk));
  vi.stubGlobal("indexedDB", fakeIndexedDb());
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    location: { href: "http://app.local/", origin: "http://app.local" }, setTimeout, clearTimeout,
  }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "hidden", createElement: () => ({ click: () => downloads.push("pdf") }) }));
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const payload = headers.get("Authorization")?.split(".")[1];
    const request: Sent = {
      method: init.method ?? "GET",
      path: new URL(input).pathname,
      sid: payload ? JSON.parse(Buffer.from(payload, "base64url").toString()).session_id : null,
    };
    sent.push(request);
    const index = sent.length;
    const failure = failOnce?.(request);
    if (failure) failOnce = null;
    await onResponse(index);
    if (failure) return failure;
    if (request.path.includes("/functions/")) return Response.json(report);
    if (request.path.includes("/object/sign/")) return Response.json([{ path: PHOTO_PATH, signedURL: "/x" }]);
    if (request.path.includes("/storage/")) return Response.json({ Key: "x", path: "x" });
    if (request.path === "/auth/v1/user") return Response.json({ id: "a" });
    if (request.path.startsWith("/rest/v1/rpc/")) return Response.json(null);
    return Response.json(headers.get("Accept")?.includes("pgrst.object") ? row : [row]);
  });
  downloads.length = 0;
  vi.spyOn(console, "warn").mockReturnValue(undefined);
  vi.spyOn(console, "log").mockReturnValue(undefined);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const downloads: string[] = [];

const inspectionOf = { id: INSPECTION, inspection_number: 1, plate: "ABC1D23" };
const operations: Array<[string, () => Promise<unknown>]> = [
  ["criar vistoria", async () =>
    (await import("@/modules/torres-vistoria/services/inspection-service")).inspectionService.create(
      { inspection_type_id: "t", plate: "abc1d23" } as never, { tenantId: TENANT, inspectorId: "a" })],
  ["atualizar vistoria", async () =>
    (await import("@/modules/torres-vistoria/services/inspection-service")).inspectionService.update(INSPECTION, { inspection_type_id: "t" } as never)],
  ["excluir vistoria", async () =>
    (await import("@/modules/torres-vistoria/services/inspection-service")).inspectionService.softDelete(INSPECTION)],
  ["enviar foto", async () =>
    (await import("@/modules/torres-vistoria/services/photo-service")).photoService.upload(new File(["x"], "f.jpg"), {
      tenantId: TENANT, inspectionId: INSPECTION, category: "FRENTE", uploadedBy: "a",
    })],
  ["remover foto", async () => (await import("@/modules/torres-vistoria/services/photo-service")).photoService.remove("1")],
  ["apagar arquivos da vistoria", async () =>
    (await import("@/modules/torres-vistoria/services/photo-service")).photoService.purgeInspectionPhotoObjects(INSPECTION)],
  ["sincronizar checklist", async () =>
    (await import("@/modules/torres-vistoria/services/checklist-service")).checklistService.syncWithCatalog(INSPECTION, TENANT)],
  ["emitir laudo", async () =>
    (await import("@/modules/torres-vistoria/services/pdf-service")).pdfService.registerProfessionalLaudo({ inspection: inspectionOf, checklist: [] } as never)],
  ["criar rascunho", async () =>
    (await import("@/modules/torres-vistoria/draft/services/draft-service")).draftService.createEmptyDraft({
      tenantId: TENANT, inspectorId: "a", platformServiceId: "s", idempotencyKey: "k",
    })],
  ["excluir rascunho", async () => (await import("@/modules/torres-vistoria/draft/services/draft-service")).draftService.deleteDraft(INSPECTION, [row.id])],
  ["limpar rascunhos vencidos", async () => (await import("@/modules/torres-vistoria/draft/services/draft-service")).draftService.cleanupExpiredDrafts()],
  ["recalcular conclusão", async () =>
    (await import("@/modules/torres-vistoria/draft/services/draft-service")).draftService.updateCompletionPercent(INSPECTION)],
  ["salvar configurações da empresa", async () =>
    (await import("@/core/tenant/company-service")).companyService.updateSettings(TENANT, { theme_mode: "light", watermark_enabled: false } as never)],
  ["enviar logo", async () => (await import("@/core/tenant/company-service")).companyService.uploadAsset(TENANT, new File(["x"], "l.png"), "logo")],
  ["enviar assinatura", async () =>
    (await import("@/core/tenant/company-service")).companyService.uploadAsset(TENANT, new File(["x"], "l.png"), "signature")],
  ["enviar avatar", async () => (await import("@/modules/admin/users/services/user-service")).userService.updateAvatar("a", new File(["x"], "l.png"))],
  ["trocar a senha obrigatória", async () =>
    (await import("@/core/auth/auth-service")).authService.completePasswordChange({ password: "Nova-senha1!" } as never)],
  ["excluir a própria conta", async () => (await import("@/core/compliance/lgpd-service")).lgpdService.requestAccountDeletion("a")],
  ["exportar meus dados", async () => (await import("@/core/compliance/lgpd-service")).lgpdService.exportMyData("a", "a@x")],
];

describe("conta trocada no meio de uma operação de várias etapas", () => {
  for (const [label, sid] of [["outra conta", "b"], ["login novo da mesma conta", "a-novo"]] as const) {
    it.each(operations)(`%s → ${label}: nenhuma etapa seguinte sai com a sessão nova`, async (_name, operation) => {
      await load();
      await operation().catch(() => undefined);
      const steps = sent.length;
      expect(steps).toBeGreaterThan(1);

      for (let at = 1; at < steps; at += 1) {
        const { enter } = await load();
        sent = [];
        downloads.length = 0;
        onResponse = (index) => {
          if (index === at) enter(sid === "b" ? "b" : "a", sid);
        };
        await operation().catch(() => undefined);
        onResponse = () => undefined;
        expect({ at, vazou: sent.filter((request) => request.sid === sid) }).toEqual({ at, vazou: [] });
        expect(downloads).toEqual([]);
      }
      // A primeira carga do gerador de PDF é lenta com a suíte inteira em paralelo.
    }, 60_000);
  }
});

describe("rotas de autenticação que agem sobre a conta", () => {
  it("trocar a senha com B já conectada em outra aba: a senha de B não é alterada", async () => {
    const { key } = await load();
    const { authService } = await import("@/core/auth/auth-service");
    disk.set(key, stored("b", "b"));
    await expect(authService.updatePassword("Nova-senha1!")).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("sair com B já conectada em outra aba: B não é desconectada", async () => {
    const { key, db } = await load();
    disk.set(key, stored("b", "b"));
    await db.auth.signOut().catch(() => undefined);
    expect(sent.filter((request) => request.sid === "b")).toEqual([]);
    expect(disk.get(key)).toBe(stored("b", "b"));
  });
});

describe("identidade de uma requisição já iniciada", () => {
  it("leitura repetida pela biblioteca depois de uma falha de rede: não sai com a sessão nova", async () => {
    const { db, enter } = await load();
    failOnce = () => new Response("x", { status: 520 });
    onResponse = (index) => void (index === 1 && enter("b"));
    const result = await db.from("inspections").select("*");
    expect(result.error).not.toBeNull();
    expect(sent.map((request) => request.sid)).toEqual(["a"]);

    // Sem troca, a repetição continua funcionando.
    enter("b");
    failOnce = () => new Response("x", { status: 520 });
    onResponse = () => undefined;
    expect((await db.from("inspections").select("*")).error).toBeNull();
    expect(sent.map((request) => request.sid)).toEqual(["a", "b", "b"]);
  });

  it("consulta montada por A e só enviada depois que B entrou: não sai", async () => {
    const { db, enter } = await load();
    const query = db.from("inspections").update({ client_name: "x" } as never).eq("id", "1");
    enter("b");
    expect((await query).error).not.toBeNull();
    expect(sent).toEqual([]);
  });

  it("renovação do token no meio: a requisição sai com a MESMA sessão", async () => {
    const { key, db } = await load();
    disk.set(key, stored("a", "a", 1));
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) =>
      new URL(input).pathname === "/auth/v1/token" ? Response.json(JSON.parse(stored("a", "a"))) : real(input, init));
    expect((await db.from("inspections").delete().eq("id", "1")).error).toBeNull();
    expect(sent.map((request) => request.sid)).toEqual(["a"]);
  });

  it("B entra enquanto a requisição de A espera a renovação: ela nunca captura o token de B", async () => {
    const { key, db, enter } = await load();
    disk.set(key, stored("a", "a", 1));
    let release!: () => void;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
      if (new URL(input).pathname !== "/auth/v1/token") return real(input, init);
      await new Promise<void>((resolve) => (release = resolve));
      return Response.json(JSON.parse(stored("a", "a")));
    });
    const pending = db.from("inspections").delete().eq("id", "1").then((result) => result);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    enter("b");
    release();
    expect((await pending).error).not.toBeNull();
    expect(sent).toEqual([]);
  });
});
