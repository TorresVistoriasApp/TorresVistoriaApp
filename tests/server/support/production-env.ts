import { fakeMfaKeyEntry } from "./mfa-keys.ts";

/** R2 e chaves de MFA obrigatórios em production, com valores FICTÍCIOS. Nada conecta ao R2 com eles. */
export const PRODUCTION_R2 = {
  R2_ENDPOINT: "https://conta-ficticia.r2.cloudflarestorage.com",
  R2_BUCKET: "torres-fotos-ficticio",
  R2_ACCESS_KEY_ID: "0123456789abcdef0123456789abcdef",
  R2_SECRET_ACCESS_KEY: "segredo-r2-ficticio-de-teste-0123456789",
} as const;

export const PRODUCTION_MFA = {
  MFA_ENCRYPTION_KEYS: fakeMfaKeyEntry(1, 101),
  MFA_ENCRYPTION_KEY_VERSION: "1",
  MFA_RECOVERY_HMAC_KEYS: fakeMfaKeyEntry(1, 102),
  MFA_RECOVERY_HMAC_KEY_VERSION: "1",
};

export const PRODUCTION_REQUIRED = { ...PRODUCTION_R2, ...PRODUCTION_MFA };
