import { randomUUID } from "node:crypto";
import type { Secret } from "../../config/secret.ts";
import { assertTenantScope, type TenantScope } from "../auth/tenant-scope.ts";

/**
 * Chaves dos dados locais do navegador (docs/local-data-encryption-spec.md).
 *
 * Envelope: cada conta + empresa tem uma chave de dados (DEK) ALEATÓRIA, criada pelo
 * KMS/HSM. O banco guarda só a versão protegida pela chave mestra, que nunca sai do
 * KMS. Aqui fica só a orquestração; as duas portas abaixo NÃO têm implementação em
 * `server/src`. Sem elas o serviço não existe (`null` em app.ts) e a rota responde 503.
 *
 * Nunca há alternativa a uma falha: nada de chave fixa, derivada de configuração,
 * provisória ou parcial. Uma chave inventada tornaria ilegível o que fosse cifrado.
 */

export const DATA_KEY_BYTES = 32;
/** Versões entregues por conta e empresa: a ativa e as que ainda abrem registros antigos. */
export const DATA_KEY_RING_MAX = 8;

/**
 * Contexto autenticado pelo KMS junto da chave: uma chave protegida copiada para
 * outra conta, empresa ou versão não abre.
 */
export interface DataKeyContext {
  readonly purpose: "torres:local-data";
  readonly accountId: string;
  readonly tenantId: string;
  readonly keyId: string;
  readonly version: number;
}

export interface WrappedDataKey {
  /** Identificador público da chave (não é segredo). */
  readonly id: string;
  /** Crescente por conta e empresa; a maior é a ativa. */
  readonly version: number;
  /** Chave mestra que a protege, no KMS. */
  readonly masterKeyId: string;
  readonly wrapped: Buffer;
}

/** Porta do KMS/HSM gerenciado. Implementações devem falhar, nunca substituir, quando ele não responder. */
export interface DataKeyManager {
  generate(context: DataKeyContext): Promise<{ plaintext: Secret<Buffer>; wrapped: Buffer; masterKeyId: string }>;
  unwrap(key: WrappedDataKey, context: DataKeyContext): Promise<Secret<Buffer>>;
}

/** Porta do armazenamento das chaves protegidas. Sempre no escopo da sessão; nunca recebe a chave em claro. */
export interface WrappedDataKeyStore {
  list(scope: TenantScope): Promise<readonly WrappedDataKey[]>;
  /**
   * Grava a primeira chave da conta na empresa. Se outra requisição gravou antes,
   * descarta a recebida. Devolve o que está gravado.
   */
  createFirst(scope: TenantScope, key: WrappedDataKey): Promise<readonly WrappedDataKey[]>;
}

export interface LocalDataKey {
  readonly id: string;
  readonly version: number;
  readonly key: Secret<Buffer>;
}

export interface LocalDataKeyRing {
  readonly activeKeyId: string;
  /** Da mais nova para a mais antiga. */
  readonly keys: readonly LocalDataKey[];
}

export interface LocalDataKeyService {
  /** Chaves da conta e da empresa do escopo (criado só por `tenantScopeOf`). */
  load(scope: TenantScope): Promise<LocalDataKeyRing>;
}

/** Só o código do motivo: a mensagem do KMS ou do banco nunca sai daqui, nem para o log. */
export class LocalDataKeyError extends Error {
  readonly reason: "manager_failed" | "store_failed" | "invalid_key" | "invalid_ring";

  constructor(reason: LocalDataKeyError["reason"]) {
    super(`Chave dos dados locais indisponível (${reason}).`);
    this.name = "LocalDataKeyError";
    this.reason = reason;
  }
}

async function guarded<T>(reason: "manager_failed" | "store_failed", work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new LocalDataKeyError(reason);
  }
}

function assertRing(keys: readonly WrappedDataKey[]): readonly WrappedDataKey[] {
  const versions = new Set(keys.map((key) => key.version));
  const ids = new Set(keys.map((key) => key.id));
  const valid =
    keys.length > 0 &&
    keys.length <= DATA_KEY_RING_MAX &&
    versions.size === keys.length &&
    ids.size === keys.length &&
    keys.every((key) => Number.isInteger(key.version) && key.version > 0);
  if (!valid) throw new LocalDataKeyError("invalid_ring");
  return [...keys].sort((a, b) => b.version - a.version);
}

export function createLocalDataKeyService(options: { manager: DataKeyManager; store: WrappedDataKeyStore }): LocalDataKeyService {
  const { manager, store } = options;
  const contextOf = (scope: TenantScope, key: { id: string; version: number }): DataKeyContext => ({
    purpose: "torres:local-data",
    accountId: scope.accountId,
    tenantId: scope.tenantId,
    keyId: key.id,
    version: key.version,
  });

  return {
    async load(scope) {
      assertTenantScope(scope);
      let stored = await guarded("store_failed", () => store.list(scope));
      if (stored.length === 0) {
        const first = { id: randomUUID(), version: 1 };
        const created = await guarded("manager_failed", () => manager.generate(contextOf(scope, first)));
        // O que vale é o que ficou gravado: a chave em claro recém-criada é descartada e relida pelo KMS.
        created.plaintext.reveal().fill(0);
        stored = await guarded("store_failed", () => store.createFirst(scope, { ...first, masterKeyId: created.masterKeyId, wrapped: created.wrapped }));
      }
      const ring = assertRing(stored);
      // Todas ou nenhuma: uma versão a menos pareceria "registro ilegível" no navegador.
      const keys = await guarded("manager_failed", () =>
        Promise.all(ring.map(async (item) => ({ id: item.id, version: item.version, key: await manager.unwrap(item, contextOf(scope, item)) }))),
      );
      if (keys.some(({ key }) => key.reveal().length !== DATA_KEY_BYTES)) throw new LocalDataKeyError("invalid_key");
      return { activeKeyId: keys[0]!.id, keys };
    },
  };
}
