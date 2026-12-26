import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../../server/src/config/env.ts";
import { fakeMfaKey, fakeMfaKeyEntry } from "./support/mfa-keys.ts";
import { PRODUCTION_R2 } from "./support/production-env.ts";

/**
 * P1.5.2.1 — configuração das chaves de MFA (decisão D4): duas famílias separadas e versionadas,
 * tudo-ou-nada, validadas com rigor e obrigatórias em production.
 */

const FAKE_DB_URL = "postgresql://usuario_ficticio:senha_ficticia@127.0.0.1:55432/torres_dev";
const RATE_LIMIT_KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => 200 - index)).toString("base64url");
const PROD = {
  NODE_ENV: "production",
  ...PRODUCTION_R2,
  DATABASE_TLS: "verify",
  DATABASE_URL: FAKE_DB_URL,
  AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
  AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
  AUTH_RATE_LIMIT_HMAC_KEY: RATE_LIMIT_KEY,
};
const MFA = {
  MFA_ENCRYPTION_KEYS: `${fakeMfaKeyEntry(1, 11)},${fakeMfaKeyEntry(2, 22)}`,
  MFA_ENCRYPTION_KEY_VERSION: "2",
  MFA_RECOVERY_HMAC_KEYS: fakeMfaKeyEntry(1, 33),
  MFA_RECOVERY_HMAC_KEY_VERSION: "1",
};
const DEV = { NODE_ENV: "development" };
/** Todo material de chave usado aqui (para provar que nunca aparece em mensagens ou logs). */
const KEY_MATERIAL = [11, 22, 33].flatMap((seed) => [fakeMfaKey(seed).toString("base64url"), fakeMfaKey(seed).toString("hex")]);

function issues(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues.join("\n");
  }
  return "";
}

describe("sem variáveis de MFA", () => {
  it("development: MFA indisponível (null), a API carrega", () => {
    expect(loadConfig(DEV).mfa).toEqual({ encryptionKeys: null, recoveryHmacKeys: null });
  });

  it("test: MFA indisponível (null), a API carrega", () => {
    expect(loadConfig({ NODE_ENV: "test" }).mfa).toEqual({ encryptionKeys: null, recoveryHmacKeys: null });
  });

  it.each([["ausentes", {}], ["vazias", Object.fromEntries(Object.keys(MFA).map((name) => [name, " "]))]])("production: %s → a API não sobe", (_label, env) => {
    expect(issues({ ...PROD, ...env })).toBe(
      "MFA_ENCRYPTION_KEYS, MFA_ENCRYPTION_KEY_VERSION, MFA_RECOVERY_HMAC_KEYS e MFA_RECOVERY_HMAC_KEY_VERSION são obrigatórias em production.",
    );
  });

  it.each(Object.keys(MFA))("production sem %s → a API não sobe", (name) => {
    expect(issues({ ...PROD, ...MFA, [name]: undefined })).toContain("devem ser informadas juntas");
  });
});

describe("configuração válida", () => {
  it.each([
    ["development", DEV],
    ["production", PROD],
  ])("%s: dois conjuntos versionados, versão ativa e chaves de 32 bytes", (_label, base) => {
    const { mfa } = loadConfig({ ...base, ...MFA });
    expect(mfa.encryptionKeys!.activeVersion).toBe(2);
    expect([...mfa.encryptionKeys!.keys.keys()]).toEqual([1, 2]);
    expect(mfa.encryptionKeys!.keys.get(2)!.reveal().equals(fakeMfaKey(22))).toBe(true);
    expect(mfa.recoveryHmacKeys!.activeVersion).toBe(1);
    expect(mfa.recoveryHmacKeys!.keys.get(1)!.reveal().equals(fakeMfaKey(33))).toBe(true);
    expect(Object.isFrozen(mfa.encryptionKeys)).toBe(true);
  });

  it("base64 padrão também é aceito; espaços em volta das entradas são ignorados", () => {
    const { mfa } = loadConfig({
      ...DEV,
      ...MFA,
      MFA_RECOVERY_HMAC_KEYS: ` 1:${fakeMfaKey(33).toString("base64")} `,
    });
    expect(mfa.recoveryHmacKeys!.keys.get(1)!.reveal().equals(fakeMfaKey(33))).toBe(true);
  });

  it("serialização e describeConfig não expõem chaves (só versão ativa e quantidade)", () => {
    const config = loadConfig({ ...DEV, ...MFA });
    const serialized = JSON.stringify(config.mfa) + JSON.stringify(describeConfig(config));
    for (const material of KEY_MATERIAL) expect(serialized).not.toContain(material);
    expect(describeConfig(config).mfa).toEqual({
      encryptionKeys: { activeVersion: 2, versions: 2 },
      recoveryHmacKeys: { activeVersion: 1, versions: 1 },
    });
    expect(describeConfig(loadConfig(DEV)).mfa).toEqual({ encryptionKeys: "absent", recoveryHmacKeys: "absent" });
  });
});

describe("configuração inválida (mensagens sem valores)", () => {
  const key = (seed: number) => fakeMfaKey(seed).toString("base64url");

  it.each([
    ["só parte das variáveis", { MFA_ENCRYPTION_KEYS: MFA.MFA_ENCRYPTION_KEYS }, "devem ser informadas juntas"],
    ["sem versão ativa", { ...MFA, MFA_RECOVERY_HMAC_KEY_VERSION: undefined }, "devem ser informadas juntas"],
    ["entrada sem versão", { ...MFA, MFA_ENCRYPTION_KEYS: key(11) }, "cada versão deve ser um inteiro"],
    ["versão zero", { ...MFA, MFA_ENCRYPTION_KEYS: `0:${key(11)}`, MFA_ENCRYPTION_KEY_VERSION: "0" }, "cada versão deve ser um inteiro"],
    ["versão acima de smallint", { ...MFA, MFA_ENCRYPTION_KEYS: `40000:${key(11)}`, MFA_ENCRYPTION_KEY_VERSION: "40000" }, "cada versão deve ser um inteiro"],
    ["versão repetida", { ...MFA, MFA_ENCRYPTION_KEYS: `1:${key(11)},1:${key(22)}`, MFA_ENCRYPTION_KEY_VERSION: "1" }, "versão repetida"],
    ["chave de 31 bytes", { ...MFA, MFA_ENCRYPTION_KEYS: `1:${fakeMfaKey(11).subarray(0, 31).toString("base64url")}`, MFA_ENCRYPTION_KEY_VERSION: "1" }, "exatamente 32 bytes"],
    ["chave de 33 bytes", { ...MFA, MFA_ENCRYPTION_KEYS: `1:${Buffer.concat([fakeMfaKey(11), Buffer.from([1])]).toString("base64url")}`, MFA_ENCRYPTION_KEY_VERSION: "1" }, "exatamente 32 bytes"],
    ["chave que não é base64", { ...MFA, MFA_ENCRYPTION_KEYS: "1:nao é base64!", MFA_ENCRYPTION_KEY_VERSION: "1" }, "exatamente 32 bytes"],
    ["todos os bytes iguais", { ...MFA, MFA_ENCRYPTION_KEYS: `1:${Buffer.alloc(32, 7).toString("base64url")}`, MFA_ENCRYPTION_KEY_VERSION: "1" }, "todos os bytes iguais"],
    ["mesma chave em duas versões", { ...MFA, MFA_ENCRYPTION_KEYS: `1:${key(11)},2:${key(11)}` }, "mais de uma versão"],
    ["versão ativa fora da lista", { ...MFA, MFA_ENCRYPTION_KEY_VERSION: "3" }, "precisa ser uma das versões listadas"],
    ["versão ativa não numérica", { ...MFA, MFA_ENCRYPTION_KEY_VERSION: "dois" }, "MFA_ENCRYPTION_KEY_VERSION deve ser um inteiro"],
    ["entrada vazia na lista", { ...MFA, MFA_ENCRYPTION_KEYS: `${fakeMfaKeyEntry(1, 11)},,${fakeMfaKeyEntry(2, 22)}` }, "de 1 a 8 chaves"],
    [
      "mais de 8 versões",
      { ...MFA, MFA_ENCRYPTION_KEYS: Array.from({ length: 9 }, (_, index) => fakeMfaKeyEntry(index + 1, index + 40)).join(","), MFA_ENCRYPTION_KEY_VERSION: "1" },
      "de 1 a 8 chaves",
    ],
    ["chave compartilhada entre as famílias", { ...MFA, MFA_RECOVERY_HMAC_KEYS: fakeMfaKeyEntry(1, 22) }, "não podem compartilhar chaves"],
  ])("%s → recusado", (_label, mfa, fragment) => {
    const text = issues({ ...DEV, ...mfa });
    expect(text).toContain(fragment);
    for (const material of KEY_MATERIAL) expect(text).not.toContain(material);
  });

  it("chave de MFA igual à AUTH_RATE_LIMIT_HMAC_KEY → recusado (uma finalidade por chave)", () => {
    const text = issues({ ...DEV, AUTH_RATE_LIMIT_HMAC_KEY: fakeMfaKey(33).toString("base64url"), ...MFA });
    expect(text).toContain("não podem repetir AUTH_RATE_LIMIT_HMAC_KEY");
  });

  it("production também valida o conteúdo", () => {
    expect(issues({ ...PROD, ...MFA, MFA_ENCRYPTION_KEY_VERSION: "9" })).toContain("precisa ser uma das versões listadas");
  });
});
