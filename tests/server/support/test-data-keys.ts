import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Secret } from "../../../server/src/config/secret.ts";
import type { DataKeyContext, DataKeyManager, WrappedDataKey, WrappedDataKeyStore } from "../../../server/src/modules/local-data/local-data-key-service.ts";

/**
 * SÓ PARA TESTES. Faz as vezes do KMS e da tabela de chaves, em memória, com chaves
 * mestras aleatórias que morrem com o processo. NÃO é, nem serve de base para, uma
 * implementação de produção: num KMS real a chave mestra nunca entra neste processo.
 */
export function createTestDataKeys() {
  const masters = new Map([["mestra-1", randomBytes(32)]]);
  let active = "mestra-1";
  let failing = false;
  const rows = new Map<string, WrappedDataKey[]>();
  const seen: DataKeyContext[] = [];
  const aad = (context: DataKeyContext) => Buffer.from(JSON.stringify([context.purpose, context.accountId, context.tenantId, context.keyId, context.version]));
  const check = () => {
    if (failing) throw new Error("KMS de teste fora do ar: detalhe-interno-do-kms");
  };

  function wrap(plaintext: Buffer, context: DataKeyContext) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", masters.get(active)!, iv);
    cipher.setAAD(aad(context));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { wrapped: Buffer.concat([iv, cipher.getAuthTag(), body]), masterKeyId: active };
  }

  const manager: DataKeyManager = {
    async generate(context) {
      check();
      const plaintext = randomBytes(32);
      return { plaintext: new Secret(plaintext), ...wrap(plaintext, context) };
    },
    async unwrap(key, context) {
      check();
      seen.push(context);
      const decipher = createDecipheriv("aes-256-gcm", masters.get(key.masterKeyId)!, key.wrapped.subarray(0, 12));
      decipher.setAAD(aad(context));
      decipher.setAuthTag(key.wrapped.subarray(12, 28));
      return new Secret(Buffer.concat([decipher.update(key.wrapped.subarray(28)), decipher.final()]));
    },
  };
  const spaceOf = (scope: { tenantId: string; accountId: string }) => `${scope.tenantId}:${scope.accountId}`;
  const store: WrappedDataKeyStore = {
    list: async (scope) => rows.get(spaceOf(scope)) ?? [],
    createFirst: async (scope, key) => {
      if (!rows.has(spaceOf(scope))) rows.set(spaceOf(scope), [key]);
      return rows.get(spaceOf(scope))!;
    },
  };
  return {
    manager, store, rows, seen, spaceOf,
    fail: (value: boolean) => void (failing = value),
    /** Nova versão da chave de dados da conta na empresa. */
    async rotateDataKey(scope: { tenantId: string; accountId: string }, id: string) {
      const list = rows.get(spaceOf(scope))!;
      const version = Math.max(...list.map((key) => key.version)) + 1;
      const { wrapped, masterKeyId } = await manager.generate({ purpose: "torres:local-data", accountId: scope.accountId, tenantId: scope.tenantId, keyId: id, version });
      rows.set(spaceOf(scope), [...list, { id, version, wrapped, masterKeyId }]);
    },
    /** Nova chave mestra; as chaves de dados existentes são só protegidas de novo, sem mudar. */
    async rotateMasterKey() {
      const next = `mestra-${masters.size + 1}`;
      masters.set(next, randomBytes(32));
      for (const [space, list] of rows) {
        const [tenantId, accountId] = space.split(":") as [string, string];
        const context = (key: WrappedDataKey): DataKeyContext => ({ purpose: "torres:local-data", accountId, tenantId, keyId: key.id, version: key.version });
        const plain = await Promise.all(list.map((key) => manager.unwrap(key, context(key))));
        active = next;
        rows.set(space, list.map((key, index) => ({ ...key, ...wrap(plain[index]!.reveal(), context(key)) })));
      }
    },
  };
}
