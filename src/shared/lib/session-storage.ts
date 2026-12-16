import { getAuthProvider, type AuthProvider } from "@/config/auth-mode";
import { providerStorageName } from "@/config/provider-storage";

/**
 * Contexto de armazenamento: a identidade (provedor, conta, empresa e sessão) a que
 * uma operação pertence, do início ao fim.
 *
 * Toda operação assíncrona que grava ou envia dados locais CAPTURA o contexto no
 * início e o carrega consigo. Os nomes de banco e de chaves saem dele, então uma
 * resposta atrasada da conta A só alcança o espaço de A, mesmo que B já tenha
 * entrado. Não consulte `currentStorageContext()` depois de um `await`: naquele
 * ponto ele pode ser o de outra conta.
 *
 * O contexto é invalidado quando a sessão muda (inclusive quando a mesma conta
 * entra de novo). Quem abre e fecha é a camada de sessão, nunca um componente.
 *
 * Nem por isso ele depende de esta aba ter sido avisada: cada consulta confere a
 * sessão guardada no navegador, que é a mesma para todas as abas. Uma aba que
 * ficou suspensa durante o logout é recusada antes de gravar.
 */
export interface StorageContext {
  readonly provider: AuthProvider;
  readonly accountId: string | null;
  /**
   * Empresa ativa. No Torres uma conta pode ter várias, e cada uma tem espaço próprio.
   * Sempre `null` no Supabase, em que a conta pertence a uma empresa só.
   */
  readonly tenantId: string | null;
  /** Id público da sessão no servidor, igual em todas as abas. */
  readonly sessionId: string | null;
  /** A sessão continua esta, aqui e no navegador? Sem conseguir confirmar, `false`. */
  isCurrent(): boolean;
  /** Lança `StaleOperationError` se a sessão mudou desde a captura. */
  assertCurrent(): void;
  /** Nome no espaço DESTE contexto. Sem conta (ou, no Torres, sem empresa) não há nome: lança. */
  name(base: string): string;
}

/** A sessão mudou: a operação da sessão anterior parou sem gravar nem enviar. */
export class StaleOperationError extends Error {
  /** Código de cancelamento: bibliotecas com repetição automática não tentam de novo. */
  readonly code = "ABORT_ERR";

  constructor() {
    super("A sessão mudou antes de a operação terminar.");
    this.name = "StaleOperationError";
  }
}

export interface OwnedStorageContext {
  readonly context: StorageContext;
  close(): void;
}

interface ContextInput {
  provider: AuthProvider;
  accountId?: string;
  tenantId?: string | null;
  sessionId?: string | null;
  /** Confere a sessão fora desta aba. */
  confirm?: () => boolean;
}

function createContext({ provider, accountId, tenantId = null, sessionId = null, confirm = () => true }: ContextInput): OwnedStorageContext {
  let open = true;
  const isCurrent = () => open && confirm();
  const context: StorageContext = Object.freeze({
    provider,
    accountId: accountId ?? null,
    tenantId,
    sessionId,
    isCurrent,
    assertCurrent() {
      if (!isCurrent()) throw new StaleOperationError();
    },
    name(base: string) {
      // Os nomes sem conta são os dos espaços antigos, em quarentena: nunca são produzidos aqui.
      if (accountId === undefined) throw new StaleOperationError();
      if (provider === "torres") {
        if (tenantId === null) throw new StaleOperationError();
        return `${providerStorageName(base, provider)}:${tenantId}:${accountId}`;
      }
      return `${providerStorageName(base, provider)}:${accountId}`;
    },
  });
  return { context, close: () => void (open = false) };
}

/** Sem sessão: nada pode ser lido, gravado ou enviado. */
const NO_SESSION = createContext({ provider: "supabase" });
NO_SESSION.close();

const NO_TORRES_SESSION = createContext({ provider: "torres" });
NO_TORRES_SESSION.close();

let supabase: OwnedStorageContext = NO_SESSION;
let torres: OwnedStorageContext | null = null;
/** Sessão Torres já fechada cujo encerramento ainda não concluiu. */
let torresUnfinished: { context: StorageContext; finish: (context: StorageContext) => Promise<void> } | null = null;

/** Contexto da sessão agora. Capture no INÍCIO da operação. */
export function currentStorageContext(): StorageContext {
  if (getAuthProvider() === "torres") return (torres ?? NO_TORRES_SESSION).context;
  return supabase.context;
}

/** Sessão Supabase publicada: abre o espaço da conta. `confirm`: ela ainda é a guardada no navegador? */
export function openSessionStorage(session: { accountId: string; sessionId: string | null; confirm: () => boolean }): void {
  supabase.close();
  supabase = createContext({ provider: "supabase", ...session });
}

/** Fim da sessão Supabase, qualquer que seja o motivo: interrompe as operações dela. */
export function closeSessionStorage(): void {
  supabase.close();
  supabase = NO_SESSION;
}

/** Contexto próprio da limpeza de uma sessão encerrada; quem limpa o fecha ao desistir. */
export function createCleanupContext(accountId: string, sessionId: string | null): OwnedStorageContext {
  return createContext({ provider: "supabase", accountId, sessionId });
}

/** Identidade Torres confirmada pelo servidor (`GET /session/identity`). `tenantId` nulo: empresa ainda não escolhida. */
export interface TorresStorageIdentity {
  accountId: string;
  tenantId: string | null;
  sessionId: string;
}

/** Contexto próprio para encerrar ou limpar um espaço Torres; quem usa o fecha ao terminar. */
export function createTorresCleanupContext(identity: { accountId: string; tenantId: string | null; sessionId: string | null }): OwnedStorageContext {
  return createContext({ provider: "torres", ...identity });
}

/** Abre o espaço da sessão Torres. A mesma sessão mantém o contexto (e as operações em andamento). */
export function openTorresStorage({ accountId, tenantId, sessionId }: TorresStorageIdentity): void {
  // O encerramento da anterior falhou: nada novo é aberto até ele concluir.
  if (torresUnfinished) throw new StaleOperationError();
  const open = torres?.context;
  if (open?.isCurrent() && open.accountId === accountId && open.tenantId === tenantId && open.sessionId === sessionId) return;
  torres?.close();
  torres = createContext({ provider: "torres", accountId, tenantId, sessionId });
}

/**
 * O servidor deixou de confirmar a sessão (recusa ou cookie de outra): o espaço é
 * bloqueado na hora, sem tocar nos dados. Só reabre com uma identidade confirmada.
 */
export function suspendTorresStorage(): void {
  torres?.close();
}

/**
 * Fim da sessão aberta: interrompe as operações dela e executa `finish` (registrar o
 * encerramento ou, na saída pedida, apagar). Se falhar, continua devido: a próxima
 * chamada refaz o MESMO `finish`, e nada é aberto antes disso.
 */
export async function closeTorresStorage(finish: (context: StorageContext) => Promise<void>): Promise<void> {
  if (torres) {
    torres.close();
    torresUnfinished = { context: torres.context, finish };
    torres = null;
  }
  if (!torresUnfinished) return;
  const { accountId, tenantId, sessionId } = torresUnfinished.context;
  if (accountId !== null) {
    const ending = createTorresCleanupContext({ accountId, tenantId, sessionId });
    try {
      await torresUnfinished.finish(ending.context);
    } finally {
      // Tentativa abandonada (prazo esgotado) não faz nada depois daqui.
      ending.close();
    }
  }
  torresUnfinished = null;
}
