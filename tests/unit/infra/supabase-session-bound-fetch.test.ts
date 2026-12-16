import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { fakeLocalStorage } from "../../helpers/fake-browser-storage";

/** Cliente Supabase REAL; só a rede é falsa. Operações de um passo, sem conferência própria. */

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const tokenOf = (id: string, sid = `s-${id}`) => `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: id, session_id: sid, exp: 9_999_999_999 })}.c2ln`;
const stored = (id: string, sid?: string) =>
  JSON.stringify({ access_token: tokenOf(id, sid), refresh_token: "r", token_type: "bearer", expires_in: 3600, expires_at: 9_999_999_999, user: { id } });

let disk: Map<string, string>;
let sent: Array<{ path: string; account: string | null }>;
let answer: (() => void) | null;

async function load(signedIn: string | null, { informed = true } = {}) {
  vi.resetModules();
  const identity = await import("@/infra/supabase/session-identity");
  const key = identity.authStorageKey();
  if (signedIn) disk.set(key, stored(signedIn));
  const [{ db }, { setPageIdentity }, signedUrls] = await Promise.all([
    import("@/infra/supabase/client"),
    import("@/infra/supabase/session-bound-fetch"),
    import("@/infra/storage/signed-url"),
  ]);
  if (informed) setPageIdentity(identity.readStoredIdentity());
  /** Outra aba troca a sessão; esta ainda não sabe. */
  const swap = (id: string | null, sid?: string) => void (id ? disk.set(key, stored(id, sid)) : disk.delete(key));
  return { db, key, swap, setPageIdentity, identity, signedUrls };
}
type Loaded = Awaited<ReturnType<typeof load>>;

beforeEach(() => {
  disk = new Map();
  sent = [];
  answer = null;
  vi.stubEnv("VITE_API_URL", "http://projeto.teste.local");
  vi.stubEnv("VITE_API_ANON_KEY", "chave-publica");
  vi.stubGlobal("localStorage", fakeLocalStorage(disk));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { href: "http://app.local/", origin: "http://app.local" } }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "hidden" }));
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const payload = new Headers(init.headers).get("Authorization")?.split(".")[1];
    sent.push({ path: new URL(input).pathname, account: payload ? JSON.parse(Buffer.from(payload, "base64url").toString()).sub : null });
    if (answer) await new Promise<void>((resolve) => (answer = resolve));
    return Response.json({ signedURL: "/x?token=t" });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const operations: Array<[string, (db: Loaded["db"]) => PromiseLike<{ error: unknown }>]> = [
  ["inserir", (db) => db.from("inspections").insert({ inspector_id: "a" } as never)],
  ["atualizar", (db) => db.from("inspections").update({ client_name: "x" } as never).eq("id", "1")],
  ["apagar", (db) => db.from("inspections").delete().eq("id", "1")],
  ["RPC", (db) => db.rpc("cleanup_expired_inspection_drafts")],
  ["enviar arquivo", (db) => db.storage.from("fotos").upload("p.jpg", new Blob(["x"]))],
  ["função", (db) => db.functions.invoke("create-report", { body: {} })],
];

describe("operação de um passo (R3)", () => {
  it("a chave da sessão é a padrão do supabase-js: ninguém é desconectado pela mudança", async () => {
    const { key, db } = await load(null);
    const plain = createClient("http://projeto.teste.local", "k") as unknown as { storageKey: string };
    expect(key).toBe(plain.storageKey);
    expect((db as unknown as { storageKey: string }).storageKey).toBe(key);
  });

  it.each(operations)("%s: sai com a conta da aba; com a sessão trocada por outra conta, não sai", async (_label, operation) => {
    const { db, swap } = await load("a");
    expect((await operation(db)).error).toBeNull();
    expect(sent.map((request) => request.account)).toEqual(["a"]);

    swap("b");
    expect((await operation(db)).error).not.toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("sessão encerrada em outra aba: não sai, nem como visitante; a mesma conta num login novo também não", async () => {
    const { db, swap } = await load("a");
    swap(null);
    expect((await operations[0][1](db)).error).not.toBeNull();
    swap("a", "login-novo");
    expect((await operations[0][1](db)).error).not.toBeNull();
    expect(sent).toEqual([]);
  });

  it("a troca DURANTE a requisição não muda o dono: o token já foi junto", async () => {
    const { db, swap, setPageIdentity, identity } = await load("a");
    answer = () => undefined;
    const pending = operations[0][1](db).then((result) => result);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    swap("b");
    setPageIdentity(identity.readStoredIdentity());
    answer();
    await pending;
    expect(sent).toEqual([{ path: "/rest/v1/inspections", account: "a" }]);
  });

  it("visitante e primeira requisição da página (antes do aviso inicial) continuam funcionando", async () => {
    const visitor = await load(null);
    expect((await operations[3][1](visitor.db)).error).toBeNull();
    const early = await load("a", { informed: false });
    expect((await operations[3][1](early.db)).error).toBeNull();
    expect(sent.map((request) => request.account)).toEqual([null, "a"]);
  });

  it("URL assinada pedida pela conta anterior não entra no cache depois da limpeza", async () => {
    const { signedUrls } = await load("a");
    answer = () => undefined;
    const pending = signedUrls.getSignedUrl("fotos", "p.jpg");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await signedUrls.clearSignedUrlCache();
    answer();
    await pending;
    answer = null;
    await signedUrls.getSignedUrl("fotos", "p.jpg");
    expect(sent).toHaveLength(2);
  });
});
