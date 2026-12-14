import { randomBytes, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import type { MfaConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import { MFA_FAILURE_REASONS, MfaServiceError, publicMfaError, type MfaFailureReason } from "../../server/src/modules/auth/mfa/mfa-errors.ts";
import { reencryptTotpFactors } from "../../server/src/modules/auth/mfa/mfa-key-rotation.ts";
import {
  createMfaService,
  MFA_ATTEMPT_LIMITS,
  MFA_ENROLLMENT_LIMITS,
  PENDING_EXPIRY_MARGIN_MS,
  type MfaServiceOptions,
} from "../../server/src/modules/auth/mfa/mfa-service.ts";
import { assertMfaSubject, isMfaSubject, mfaSubjectOf, type MfaSubject } from "../../server/src/modules/auth/mfa/mfa-subject.ts";
import { RECOVERY_CODE_COUNT } from "../../server/src/modules/auth/mfa/recovery-codes.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import { openTotpSecret } from "../../server/src/modules/auth/mfa/totp-secret-box.ts";
import type { AuthenticatedPrincipal } from "../../server/src/modules/auth/principal/load-principal.ts";
import { HttpError } from "../../server/src/shared/errors/http-error.ts";
import { createMemoryMfa, SimulatedDatabaseError, type MemoryMfa } from "./support/memory-mfa.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/**
 * P1.5.2.3 — serviço de MFA sem banco real: repositório em memória com as regras de estado da
 * migration (support/memory-mfa.ts), relógio controlado e a criptografia REAL da P1.5.2.1 com chaves
 * fictícias. Concorrência, travas, gatilhos e privilégios reais: mfa-service.integration.test.ts.
 */

const ENCRYPTION = () => fakeMfaKeyRing(1, [1, 11]);
const RECOVERY_HMAC = () => fakeMfaKeyRing(1, [1, 21]);
const KEYS = (): MfaConfig => ({ encryptionKeys: ENCRYPTION(), recoveryHmacKeys: RECOVERY_HMAC() });
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-mfa-p1523-contadores-0001")));
const IP = "192.0.2.10";
const STEP_MS = 30_000;
const RECOVERY_FORMAT = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

function subjectFor(accountId: string, sessionId: string): MfaSubject {
  const principal: AuthenticatedPrincipal = {
    type: "TENANT_MEMBER",
    accountId,
    sessionId,
    tenantId: randomUUID(),
    membershipId: randomUUID(),
    role: "INSPECTOR",
  };
  return mfaSubjectOf({ auth: { product: "vistoria", session: null, principal } } as unknown as FastifyRequest);
}

interface Context {
  memory: MemoryMfa;
  service: ReturnType<typeof createMfaService>;
  accountId: string;
  sessionId: string;
  otherSessionId: string;
  subject: MfaSubject;
  logs: Array<{ object: Record<string, unknown>; message: string }>;
}

function setup(
  options: Partial<MfaServiceOptions> & { memory?: MemoryMfa; account?: Parameters<MemoryMfa["addAccount"]>[0] } = {},
): Context {
  const memory = options.memory ?? createMemoryMfa();
  const accountId = memory.addAccount({ email: "ana@exemplo.test", ...options.account });
  const sessionId = memory.addSession(accountId);
  const otherSessionId = memory.addSession(accountId);
  const logs: Context["logs"] = [];
  const service = createMfaService({
    db: memory.db,
    repository: memory.repository,
    keys: KEYS(),
    attemptKeys: ATTEMPT_KEYS,
    limits: { accountMax: 100, ipMax: 1000, windowMs: 60_000 },
    logger: { warn: (object, message) => logs.push({ object, message }) },
    ...options,
  });
  return { memory, service, accountId, sessionId, otherSessionId, subject: subjectFor(accountId, sessionId), logs };
}

/** Outra conta no MESMO banco em memória, com o mesmo serviço. */
function anotherAccount(context: Context, account: Parameters<MemoryMfa["addAccount"]>[0] = {}) {
  const accountId = context.memory.addAccount(account);
  const sessionId = context.memory.addSession(accountId);
  return { accountId, sessionId, subject: subjectFor(accountId, sessionId) };
}

async function failure(promise: Promise<unknown>, reason: MfaFailureReason): Promise<MfaServiceError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(MfaServiceError);
  expect((error as MfaServiceError).reason).toBe(reason);
  return error as MfaServiceError;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("deveria ter falhado");
    },
    (caught: unknown) => caught,
  );
}

async function enroll(context: Context, subject: MfaSubject = context.subject) {
  const started = await context.service.startEnrollment(subject, { ip: IP });
  const secret = decodeBase32(started.manualEntryKey.reveal());
  const confirmed = await context.service.confirmEnrollment(subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) });
  return { started, secret, confirmed, codes: [...confirmed.recoveryCodes.reveal()] };
}

/** Código do PRÓXIMO passo (o anterior já foi usado na confirmação). */
function nextCode(context: Context, secret: Buffer): string {
  context.memory.clock.advance(STEP_MS);
  return totpAt(secret, context.memory.clock.now());
}

describe("sujeito do MFA (conta só da identidade validada)", () => {
  it("vem do principal validado da requisição; sem principal → 401", () => {
    const subject = subjectFor(randomUUID(), randomUUID());
    expect(isMfaSubject(subject)).toBe(true);
    expect(Object.isFrozen(subject)).toBe(true);
    const error = (() => {
      try {
        mfaSubjectOf({ auth: { product: "vistoria", session: null, principal: null } } as unknown as FastifyRequest);
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).statusCode).toBe(401);
  });

  it("cópias, spreads e objetos literais são recusados por TODAS as operações, sem tocar no banco", async () => {
    const context = setup();
    const forged = [{ ...context.subject }, { accountId: context.accountId, sessionId: context.sessionId }, Object.freeze({ ...context.subject })];
    for (const fake of forged) {
      expect(isMfaSubject(fake)).toBe(false);
      expect(() => assertMfaSubject(fake)).toThrow(TypeError);
      const subject = fake as unknown as MfaSubject;
      await expect(context.service.getStatus(subject)).rejects.toThrow(TypeError);
      await expect(context.service.startEnrollment(subject, { ip: IP })).rejects.toThrow(TypeError);
      await expect(context.service.confirmEnrollment(subject, { ip: IP, code: "000000" })).rejects.toThrow(TypeError);
      await expect(context.service.verifyTotp(subject, { ip: IP, code: "000000" })).rejects.toThrow(TypeError);
      await expect(context.service.useRecoveryCode(subject, { ip: IP, code: "0000-0000-0000" })).rejects.toThrow(TypeError);
      await expect(context.service.disable(subject, { ip: IP, proof: { type: "totp", code: "000000" } })).rejects.toThrow(TypeError);
    }
    expect(context.memory.calls).toEqual([]);
  });
});

describe("chaves do MFA indisponíveis (falha fechada)", () => {
  it("toda operação criptográfica recusa com keys_unavailable antes de tocar no banco; o estado continua legível", async () => {
    const context = setup({ keys: { encryptionKeys: null, recoveryHmacKeys: null } });
    await failure(context.service.startEnrollment(context.subject, { ip: IP }), "keys_unavailable");
    await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: "123456" }), "keys_unavailable");
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "123456" }), "keys_unavailable");
    await failure(context.service.useRecoveryCode(context.subject, { ip: IP, code: "0000-0000-0000" }), "keys_unavailable");
    expect(context.memory.calls).toEqual([]);
    expect(await context.service.getStatus(context.subject)).toMatchObject({ available: false, state: "none" });
    // `disable` não é operação criptográfica (a prova nunca é verificada): responde pelo estado do fator.
    await failure(context.service.disable(context.subject, { ip: IP, proof: { type: "totp", code: "123456" } }), "not_enrolled");
  });

  it("sem a chave HMAC, o cadastro nem começa (a confirmação não conseguiria gerar os códigos)", async () => {
    const context = setup({ keys: { encryptionKeys: ENCRYPTION(), recoveryHmacKeys: null } });
    await failure(context.service.startEnrollment(context.subject, { ip: IP }), "keys_unavailable");
    expect(context.memory.factorsOf(context.accountId)).toHaveLength(0);
  });
});

describe("cadastro TOTP", () => {
  it("gera segredo de 160 bits, grava SÓ cifrado (AAD conta + fator) e devolve URI e chave UMA vez, protegidas contra log", async () => {
    const generated: { secret: Buffer | null } = { secret: null };
    const context = setup({
      generateSecret: () => {
        generated.secret = randomBytes(20);
        return generated.secret;
      },
    });
    const started = await context.service.startEnrollment(context.subject, { ip: IP });
    const secret = decodeBase32(started.manualEntryKey.reveal());
    expect(secret).toHaveLength(20);

    // URI no formato dos aplicativos; o conteúdo só sai com reveal().
    const uri = started.otpauthUri.reveal();
    expect(uri.startsWith("otpauth://totp/Torres%20Vistoria:ana%40exemplo.test?")).toBe(true);
    expect(new URL(uri).searchParams.get("secret")).toBe(started.manualEntryKey.reveal());
    expect(String(started.otpauthUri)).toBe("[REDACTED]");
    expect(JSON.stringify(started)).not.toContain(started.manualEntryKey.reveal());
    expect(inspect(started)).not.toContain(started.manualEntryKey.reveal());
    expect(started.expiresAt.getTime()).toBe(context.memory.clock.now() + 15 * 60_000);

    // Banco: pendente, cifrado; o segredo em claro não aparece no ciphertext; só decifra com conta + fator.
    const [factor] = context.memory.factorsOf(context.accountId);
    expect(factor).toMatchObject({ status: "pending", keyVersion: 1, confirmedAt: null, lastUsedStep: null });
    expect(factor!.ciphertext.includes(secret)).toBe(false);
    const sealed = { ciphertext: factor!.ciphertext, nonce: factor!.nonce, keyVersion: factor!.keyVersion };
    expect(openTotpSecret(sealed, { accountId: context.accountId, factorId: factor!.id }, ENCRYPTION())).toEqual(secret);
    expect(() => openTotpSecret(sealed, { accountId: context.accountId, factorId: randomUUID() }, ENCRYPTION())).toThrow();

    // O buffer do segredo gerado foi zerado ao fim da operação.
    expect(generated.secret?.every((byte) => byte === 0)).toBe(true);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_enrollment_started"]);
    expect(context.memory.state.events[0]!.sessionId).toBe(context.sessionId);
  });

  it("recomeçar o cadastro encerra o pendente anterior: só o segredo novo é aceito", async () => {
    const context = setup();
    const first = await context.service.startEnrollment(context.subject, { ip: IP });
    const second = await context.service.startEnrollment(context.subject, { ip: IP });
    const factors = context.memory.factorsOf(context.accountId);
    expect(factors.map((factor) => factor.status)).toEqual(["disabled", "pending"]);
    const oldCode = totpAt(decodeBase32(first.manualEntryKey.reveal()), context.memory.clock.now());
    const newCode = totpAt(decodeBase32(second.manualEntryKey.reveal()), context.memory.clock.now());
    if (oldCode !== newCode) {
      await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: oldCode }), "invalid_code");
    }
    await context.service.confirmEnrollment(context.subject, { ip: IP, code: newCode });
  });

  it("com fator ativo não inicia outro cadastro; conta inativa é recusada sem gravar nada", async () => {
    const context = setup();
    await enroll(context);
    await failure(context.service.startEnrollment(context.subject, { ip: IP }), "already_enrolled");
    expect(context.memory.factorsOf(context.accountId)).toHaveLength(1);

    const inactive = anotherAccount(context, { status: "disabled" });
    await failure(context.service.startEnrollment(inactive.subject, { ip: IP }), "account_inactive");
    expect(context.memory.factorsOf(inactive.accountId)).toHaveLength(0);
    expect(context.memory.eventsOf(inactive.accountId)).toEqual([]);
  });
});

describe("confirmação do cadastro", () => {
  it("código correto: ativa, gera 10 códigos (só HMAC no banco), audita e revoga as OUTRAS sessões (D13)", async () => {
    const context = setup();
    const { confirmed, codes } = await enroll(context);
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) expect(code).toMatch(RECOVERY_FORMAT);
    expect(String(confirmed.recoveryCodes)).toBe("[REDACTED]");
    expect(JSON.stringify(confirmed)).not.toContain(codes[0]);

    const [factor] = context.memory.factorsOf(context.accountId);
    expect(factor).toMatchObject({ status: "active" });
    expect(factor!.confirmedAt).toEqual(confirmed.activatedAt);
    const stored = context.memory.codesOf(context.accountId);
    expect(stored).toHaveLength(RECOVERY_CODE_COUNT);
    for (const row of stored) {
      expect(row.hash).toHaveLength(32);
      for (const code of codes) expect(row.hash.includes(Buffer.from(code))).toBe(false);
    }

    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_enrollment_started", "mfa_enrolled"]);
    expect(confirmed.otherSessionsRevoked).toBe(1);
    const sessions = context.memory.state.sessions.filter((session) => session.accountId === context.accountId);
    expect(sessions.find((session) => session.id === context.sessionId)!.revokedAt).toBeNull();
    expect(sessions.find((session) => session.id === context.otherSessionId)).toMatchObject({ revokedReason: "mfa_changed" });
  });

  it("ordem das travas: conta → fator → códigos → sessões", async () => {
    const context = setup();
    await context.service.startEnrollment(context.subject, { ip: IP });
    const secret = decodeBase32((await context.service.startEnrollment(context.subject, { ip: IP })).manualEntryKey.reveal());
    context.memory.calls.length = 0;
    await context.service.confirmEnrollment(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) });
    const order = (name: (typeof context.memory.calls)[number]) => context.memory.calls.indexOf(name);
    // Só leitura dos limites antes de tudo; prova válida não conta tentativa.
    expect(order("readAttemptState")).toBe(0);
    expect(context.memory.calls).not.toContain("recordAttemptFailure");
    expect(order("lockAccount")).toBeLessThan(order("lockFactor"));
    expect(order("lockFactor")).toBeLessThan(order("insertRecoveryCodes"));
    expect(order("insertRecoveryCodes")).toBeLessThan(order("revokeOtherSessions"));
  });

  it("código errado: nada mais muda, o fator continua pendente, a FALHA conta e `mfa_failed` é gravado (transação da falha confirmada)", async () => {
    const context = setup();
    await context.service.startEnrollment(context.subject, { ip: IP });
    await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: "000000" }), "invalid_code");
    expect(context.memory.factorsOf(context.accountId)[0]).toMatchObject({ status: "pending" });
    expect(context.memory.codesOf(context.accountId)).toHaveLength(0);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_enrollment_started", "mfa_failed"]);
    expect(context.memory.state.attempts.find((attempt) => attempt.scope === "mfa_account")?.count).toBe(1);
    expect(context.memory.state.sessions.every((session) => session.revokedAt === null)).toBe(true);
  });

  it("cadastro pendente expirado (15 min, com margem de segurança) não é ativado", async () => {
    const context = setup();
    const started = await context.service.startEnrollment(context.subject, { ip: IP });
    const secret = decodeBase32(started.manualEntryKey.reveal());
    context.memory.clock.set(started.expiresAt.getTime() - PENDING_EXPIRY_MARGIN_MS + 1);
    await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) }), "enrollment_expired");
    context.memory.clock.advance(60_000);
    await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) }), "enrollment_expired");
    expect(context.memory.factorsOf(context.accountId)[0]).toMatchObject({ status: "pending" });
    // Um cadastro novo libera a vaga do pendente expirado.
    const again = await context.service.startEnrollment(context.subject, { ip: IP });
    await context.service.confirmEnrollment(context.subject, {
      ip: IP,
      code: totpAt(decodeBase32(again.manualEntryKey.reveal()), context.memory.clock.now()),
    });
  });

  it("sem cadastro pendente → enrollment_not_found; já ativo → already_enrolled", async () => {
    const context = setup();
    await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: "123456" }), "enrollment_not_found");
    const { secret } = await enroll(context);
    await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: nextCode(context, secret) }), "already_enrolled");
  });
});

describe("verificação TOTP", () => {
  it("código correto passa e grava o passo; o MESMO código de novo é recusado (reuso)", async () => {
    const context = setup();
    const { secret } = await enroll(context);
    const code = nextCode(context, secret);
    expect(await context.service.verifyTotp(context.subject, { ip: IP, code })).toEqual({ method: "totp", recoveryCodesRemaining: null });
    const step = context.memory.factorsOf(context.accountId)[0]!.lastUsedStep;
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code }), "code_already_used");
    expect(context.memory.factorsOf(context.accountId)[0]!.lastUsedStep).toBe(step);
    expect(context.memory.eventsOf(context.accountId).slice(-2)).toEqual(["mfa_verified", "mfa_failed"]);
  });

  it("o código usado na confirmação também não vale de novo", async () => {
    const context = setup();
    const { secret } = await enroll(context);
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) }), "code_already_used");
  });

  it("código expirado (fora da janela ±1), errado ou malformado → invalid_code", async () => {
    const context = setup();
    const { secret } = await enroll(context);
    context.memory.clock.advance(5 * STEP_MS);
    const expired = totpAt(secret, context.memory.clock.now() - 2 * STEP_MS);
    const current = totpAt(secret, context.memory.clock.now());
    for (const code of [expired, "000000", "12345", "1234567", "abcdef", "", " ", "x".repeat(10_000), 123456 as unknown as string]) {
      if (code === current) continue;
      await failure(context.service.verifyTotp(context.subject, { ip: IP, code }), "invalid_code");
    }
    // Ainda dentro da janela: o passo anterior ao atual vale (desvio de relógio), e espaços são ignorados.
    const previous = totpAt(secret, context.memory.clock.now() - STEP_MS);
    await context.service.verifyTotp(context.subject, { ip: IP, code: ` ${previous.slice(0, 3)} ${previous.slice(3)} ` });
  });

  it("conta sem MFA, só com cadastro pendente (válido ou expirado) e com fator desativado: motivos distintos no log", async () => {
    const context = setup();
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "123456" }), "not_enrolled");
    await failure(context.service.useRecoveryCode(context.subject, { ip: IP, code: "0000-0000-0000" }), "not_enrolled");
    await context.service.startEnrollment(context.subject, { ip: IP });
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "123456" }), "enrollment_pending");
    context.memory.clock.advance(16 * 60_000);
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "123456" }), "enrollment_expired");

    const other = anotherAccount(context);
    const { secret } = await enroll(context, other.subject);
    context.memory.administrativeDisable(other.accountId); // recuperação administrativa (P1.5.2.7), simulada
    await failure(context.service.verifyTotp(other.subject, { ip: IP, code: nextCode(context, secret) }), "factor_disabled");
    // Para quem chama, tudo isso é indistinguível de "código inválido" ou "MFA não ativo".
    expect(publicMfaError("factor_disabled")).toBe(publicMfaError("invalid_code"));
    expect(publicMfaError("enrollment_pending")).toBe(publicMfaError("not_enrolled"));
  });
});

describe("códigos de recuperação", () => {
  it("consumo único e atômico; o mesmo código de novo é recusado; restantes informados", async () => {
    const context = setup();
    const { codes } = await enroll(context);
    expect(await context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[0]! })).toEqual({
      method: "recovery_code",
      recoveryCodesRemaining: 9,
    });
    await failure(context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[0]! }), "code_already_used");
    const used = context.memory.codesOf(context.accountId).filter((code) => code.usedAt !== null);
    expect(used).toHaveLength(1);
    expect(context.memory.eventsOf(context.accountId).slice(-2)).toEqual(["mfa_recovery_used", "mfa_failed"]);
  });

  it("digitação tolerante (minúsculas, sem hífen, espaços, O/0 e I/L/1); lixo → invalid_code", async () => {
    const context = setup();
    const { codes } = await enroll(context);
    const relaxed = codes[1]!.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l");
    expect((await context.service.useRecoveryCode(context.subject, { ip: IP, code: relaxed })).recoveryCodesRemaining).toBe(9);
    for (const code of ["", "AAAA-AAAA-AAA", "UUUU-UUUU-UUUU", "x".repeat(5_000), null as unknown as string]) {
      await failure(context.service.useRecoveryCode(context.subject, { ip: IP, code }), "invalid_code");
    }
  });

  it("ordem das travas: o fator é travado ANTES de qualquer acesso aos códigos", async () => {
    const context = setup();
    const { codes } = await enroll(context);
    context.memory.calls.length = 0;
    await context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[2]! });
    const order = (name: (typeof context.memory.calls)[number]) => context.memory.calls.indexOf(name);
    expect(order("lockFactor")).toBeGreaterThan(-1);
    expect(order("lockFactor")).toBeLessThan(order("consumeRecoveryCode"));
    expect(order("consumeRecoveryCode")).toBeLessThan(order("countUsableRecoveryCodes"));
  });
});

describe("isolamento entre contas", () => {
  it("código de recuperação e código TOTP de uma conta não valem em outra; nada da outra muda", async () => {
    const context = setup();
    const a = await enroll(context);
    const b = anotherAccount(context);
    const bEnrolled = await enroll(context, b.subject);
    await failure(context.service.useRecoveryCode(b.subject, { ip: IP, code: a.codes[0]! }), "invalid_code");
    const aCode = nextCode(context, a.secret);
    if (aCode !== totpAt(bEnrolled.secret, context.memory.clock.now())) {
      await failure(context.service.verifyTotp(b.subject, { ip: IP, code: aCode }), "invalid_code");
    }
    // O código de A continua utilizável por A; os de B intactos.
    await context.service.useRecoveryCode(context.subject, { ip: IP, code: a.codes[0]! });
    expect(context.memory.codesOf(b.accountId).every((code) => code.usedAt === null)).toBe(true);
    expect((await context.service.getStatus(b.subject)).recoveryCodesRemaining).toBe(10);
  });
});

describe("desativação pela própria conta: sempre recusada (decisão da P1.5.2.3)", () => {
  it("com TOTP VÁLIDO: recusada antes da prova, sem efeito; o mesmo código continua valendo na verificação", async () => {
    const context = setup();
    const { secret } = await enroll(context);
    const code = nextCode(context, secret);
    const factorBefore = { ...context.memory.factorsOf(context.accountId)[0]! };
    const attemptsBefore = context.memory.state.attempts.map((attempt) => ({ ...attempt }));
    context.memory.calls.length = 0;
    await failure(context.service.disable(context.subject, { ip: IP, proof: { type: "totp", code } }), "deactivation_not_allowed");
    // Leitura simples: nada travado, nada gravado, nenhuma tentativa contada, nenhuma transação.
    expect(context.memory.calls).toEqual(["hasActiveFactor"]);
    expect(context.memory.stats.rolledBack).toBe(0);
    expect(context.memory.factorsOf(context.accountId)[0]).toEqual(factorBefore);
    expect(context.memory.state.attempts).toEqual(attemptsBefore);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_enrollment_started", "mfa_enrolled"]);
    expect(context.memory.state.sessions.find((session) => session.id === context.sessionId)!.revokedAt).toBeNull();
    // O código não foi gasto: vale normalmente.
    await context.service.verifyTotp(context.subject, { ip: IP, code });
  });

  it("com código de recuperação VÁLIDO: recusada sem consumir nem revogar nada; o código continua utilizável", async () => {
    const context = setup();
    const { codes } = await enroll(context);
    await failure(context.service.disable(context.subject, { ip: IP, proof: { type: "recovery_code", code: codes[0]! } }), "deactivation_not_allowed");
    expect(context.memory.codesOf(context.accountId).every((code) => code.usedAt === null && code.revokedAt === null)).toBe(true);
    expect(context.memory.factorsOf(context.accountId)[0]).toMatchObject({ status: "active" });
    expect(await context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[0]! })).toMatchObject({ recoveryCodesRemaining: 9 });
  });

  it("prova inválida tem a MESMA recusa (a prova nem é avaliada): sem mfa_failed e sem tentativa contada", async () => {
    const context = setup();
    await enroll(context);
    const attemptsBefore = context.memory.state.attempts.map((attempt) => ({ ...attempt }));
    await failure(context.service.disable(context.subject, { ip: IP, proof: { type: "totp", code: "000000" } }), "deactivation_not_allowed");
    await failure(context.service.disable(context.subject, { ip: IP, proof: { type: "recovery_code", code: "ZZZZ-ZZZZ-ZZZZ" } }), "deactivation_not_allowed");
    expect(context.memory.eventsOf(context.accountId)).not.toContain("mfa_failed");
    expect(context.memory.state.attempts).toEqual(attemptsBefore);
    await expect(context.service.disable(context.subject, { ip: IP, proof: { type: "senha" } as never })).rejects.toThrow(TypeError);
  });

  it("insistir não muda nada: o fator continua ativo e obrigatório; sinal estruturado no log, sem dados", async () => {
    const context = setup();
    const { secret, codes } = await enroll(context);
    for (let attempt = 0; attempt < 3; attempt++) {
      await failure(context.service.disable(context.subject, { ip: IP, proof: { type: "totp", code: totpAt(secret, context.memory.clock.now()) } }), "deactivation_not_allowed");
      await failure(context.service.disable(context.subject, { ip: IP, proof: { type: "recovery_code", code: codes[attempt]! } }), "deactivation_not_allowed");
    }
    expect(await context.service.getStatus(context.subject)).toMatchObject({ state: "active", recoveryCodesRemaining: 10 });
    expect(context.logs.map((log) => log.object)).toEqual(Array.from({ length: 6 }, () => ({ code: "MFA_SELF_DEACTIVATION_REFUSED" })));
    expect(JSON.stringify(context.logs)).not.toContain(codes[0]);
    expect(publicMfaError("deactivation_not_allowed")).toMatchObject({ statusCode: 403, code: "MFA_DEACTIVATION_NOT_ALLOWED" });
  });

  it("sem fator ativo não há o que desativar: motivo preciso (nenhum, pendente, desativado pela recuperação administrativa)", async () => {
    const context = setup();
    const proof = { type: "totp", code: "123456" } as const;
    await failure(context.service.disable(context.subject, { ip: IP, proof }), "not_enrolled");
    const started = await context.service.startEnrollment(context.subject, { ip: IP });
    await failure(context.service.disable(context.subject, { ip: IP, proof }), "enrollment_pending");
    const secret = decodeBase32(started.manualEntryKey.reveal());
    await context.service.confirmEnrollment(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) });
    context.memory.administrativeDisable(context.accountId); // P1.5.2.7, simulada
    await failure(context.service.disable(context.subject, { ip: IP, proof }), "factor_disabled");
  });
});

describe("recomeços do cadastro (M7): no máximo 10 cadastros abandonados por conta em 24 h", () => {
  /** 11 inícios: o 1º cria o pendente; cada um dos 10 seguintes abandona o anterior. */
  async function tenRestarts(context: Context) {
    let last = await context.service.startEnrollment(context.subject, { ip: IP });
    for (let restart = 0; restart < 10; restart++) {
      context.memory.clock.advance(60_000);
      last = await context.service.startEnrollment(context.subject, { ip: IP });
    }
    return last;
  }

  it("o 11º abandono na janela é recusado sem mudar nada; o pendente atual continua confirmável", async () => {
    const context = setup();
    const firstAt = context.memory.clock.now();
    const last = await tenRestarts(context);
    const statuses = () => context.memory.factorsOf(context.accountId).map((factor) => factor.status);
    expect(statuses().filter((status) => status === "disabled")).toHaveLength(10);
    context.memory.clock.advance(60_000);
    const limited = await failure(context.service.startEnrollment(context.subject, { ip: IP }), "rate_limited");
    expect(limited.rateLimitScope).toBe("mfa_enrollment");
    expect(limited.retryAfterMs).toBe(firstAt + 24 * 60 * 60_000 - context.memory.clock.now());
    expect(context.logs.at(-1)!.object).toEqual({ code: "MFA_RATE_LIMITED", scope: "mfa_enrollment" });
    // Rollback: o pendente atual não foi encerrado e confirma normalmente.
    expect(statuses().filter((status) => status === "pending")).toHaveLength(1);
    expect(statuses()).toHaveLength(11);
    const secret = decodeBase32(last.manualEntryKey.reveal());
    await context.service.confirmEnrollment(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) });
  });

  it("libera quando o abandono mais antigo sai da janela; abandonos de outra conta não contam", async () => {
    const context = setup();
    const firstAt = context.memory.clock.now();
    await tenRestarts(context);
    const other = anotherAccount(context);
    await context.service.startEnrollment(other.subject, { ip: IP });
    await context.service.startEnrollment(other.subject, { ip: IP });
    await failure(context.service.startEnrollment(context.subject, { ip: IP }), "rate_limited");
    context.memory.clock.set(firstAt + 24 * 60 * 60_000 + 1_000);
    await context.service.startEnrollment(context.subject, { ip: IP });
  });

  it("limites padrão e validação", () => {
    expect(MFA_ENROLLMENT_LIMITS).toEqual({ maxAbandoned: 10, windowMs: 24 * 60 * 60_000 });
    const memory = createMemoryMfa();
    for (const enrollmentLimits of [{ maxAbandoned: 0, windowMs: 1 }, { maxAbandoned: 1, windowMs: 0 }, { maxAbandoned: 2.5, windowMs: 1 }]) {
      expect(() => createMfaService({ db: memory.db, keys: KEYS(), attemptKeys: ATTEMPT_KEYS, enrollmentLimits })).toThrow(RangeError);
    }
  });
});

describe("limite de FALHAS (P1.5.2.4: só prova inválida ou reutilizada conta)", () => {
  const accountAttempts = (context: Context) =>
    context.memory.state.attempts.filter((attempt) => attempt.scope === "mfa_account").reduce((sum, attempt) => sum + attempt.count, 0);
  const ipAttempts = (context: Context) =>
    context.memory.state.attempts.filter((attempt) => attempt.scope === "mfa_ip").reduce((sum, attempt) => sum + attempt.count, 0);
  const DEFAULTS = { accountMax: 5, ipMax: 50, windowMs: 15 * 60_000 };

  it("confirmação legítima do cadastro e 10 verificações TOTP válidas seguidas: nenhuma tentativa contada", async () => {
    const context = setup({ limits: DEFAULTS });
    const { secret } = await enroll(context);
    for (let i = 0; i < 10; i++) await context.service.verifyTotp(context.subject, { ip: IP, code: nextCode(context, secret) });
    expect(context.memory.state.attempts).toEqual([]);
    expect(context.memory.eventsOf(context.accountId).filter((event) => event === "mfa_verified")).toHaveLength(10);
  });

  it("código de recuperação válido não conta; inválido e já usado contam (conta e IP)", async () => {
    const context = setup({ limits: DEFAULTS });
    const { codes } = await enroll(context);
    await context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[0]! });
    expect(context.memory.state.attempts).toEqual([]);
    await failure(context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[0]! }), "code_already_used");
    await failure(context.service.useRecoveryCode(context.subject, { ip: IP, code: "ZZZZ-ZZZZ-ZZZZ" }), "invalid_code");
    expect(accountAttempts(context)).toBe(2);
    expect(ipAttempts(context)).toBe(2);
    expect(context.memory.eventsOf(context.accountId).filter((event) => event === "mfa_failed")).toHaveLength(2);
  });

  it("TOTP reutilizado (replay) conta como falha; o código válido seguinte não conta", async () => {
    const context = setup({ limits: DEFAULTS });
    const { secret } = await enroll(context);
    const code = nextCode(context, secret);
    await context.service.verifyTotp(context.subject, { ip: IP, code });
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code }), "code_already_used");
    expect(accountAttempts(context)).toBe(1);
    await context.service.verifyTotp(context.subject, { ip: IP, code: nextCode(context, secret) });
    expect(accountAttempts(context)).toBe(1);
  });

  it("a falha fica gravada mesmo com o resto da operação desfeito: a transação da falha é confirmada só com ela", async () => {
    const context = setup({ limits: DEFAULTS });
    const { secret } = await enroll(context);
    const factorBefore = { ...context.memory.factorsOf(context.accountId)[0]! };
    const committedBefore = context.memory.stats.committed;
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "000000" }), "invalid_code");
    expect(context.memory.stats.committed).toBe(committedBefore + 1);
    expect(context.memory.factorsOf(context.accountId)[0]).toEqual(factorBefore); // passo intocado
    expect(accountAttempts(context)).toBe(1);
    // O código certo continua valendo.
    await context.service.verifyTotp(context.subject, { ip: IP, code: nextCode(context, secret) });
  });

  it("5 falhas bloqueiam por 15 min (mfa_lockout UMA vez, alerta no log); bloqueado, nem o código certo e nada é contado", async () => {
    const context = setup({ limits: DEFAULTS });
    const { secret } = await enroll(context);
    for (let i = 0; i < 5; i++) await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "000000" }), "invalid_code");
    context.memory.calls.length = 0;
    const limited = await failure(context.service.verifyTotp(context.subject, { ip: IP, code: nextCode(context, secret) }), "rate_limited");
    expect(limited.rateLimitScope).toBe("mfa_account");
    expect(limited.retryAfterMs).toBeGreaterThan(14 * 60_000);
    expect(limited.retryAfterMs).toBeLessThanOrEqual(15 * 60_000);
    expect(context.memory.calls).toEqual(["readAttemptState"]); // nada verificado, nada contado
    expect(accountAttempts(context)).toBe(5);
    expect(context.memory.eventsOf(context.accountId).filter((event) => event === "mfa_lockout")).toHaveLength(1);
    expect(context.logs.some((log) => log.object.code === "MFA_LOCKOUT" && log.object.level === 1)).toBe(true);
    expect(context.logs.at(-1)!.object).toEqual({ code: "MFA_RATE_LIMITED", scope: "mfa_account" });
    expect(publicMfaError("rate_limited").statusCode).toBe(429);
    // Passado o bloqueio, volta a aceitar.
    context.memory.clock.advance(15 * 60_000);
    await context.service.verifyTotp(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) });
  });

  it("bloqueio progressivo: novo excesso de falhas em 24 h → 30 min; depois 1 h; teto de 24 h", async () => {
    const context = setup({ limits: DEFAULTS });
    await enroll(context);
    const lockAfterFiveFailures = async () => {
      for (let i = 0; i < 5; i++) await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "000000" }), "invalid_code");
      return (await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "000000" }), "rate_limited")).retryAfterMs;
    };
    expect(await lockAfterFiveFailures()).toBe(15 * 60_000);
    context.memory.clock.advance(15 * 60_000);
    expect(await lockAfterFiveFailures()).toBe(30 * 60_000);
    context.memory.clock.advance(30 * 60_000);
    expect(await lockAfterFiveFailures()).toBe(60 * 60_000);
    expect(context.memory.eventsOf(context.accountId).filter((event) => event === "mfa_lockout")).toHaveLength(3);
  });

  it("por IP: só FALHAS de contas diferentes no mesmo IP somam; sucesso não conta; outro IP segue livre", async () => {
    const context = setup({ limits: { accountMax: 100, ipMax: 2, windowMs: 3_600_000 } }); // o relógio avança por passos: janela de 1 h
    const other = anotherAccount(context, { email: "bia@exemplo.test" });
    const mine = await enroll(context);
    const theirs = await enroll(context, other.subject);
    // Sucessos (inclusive as confirmações acima) não contam.
    for (let i = 0; i < 5; i++) await context.service.verifyTotp(context.subject, { ip: IP, code: nextCode(context, mine.secret) });
    expect(ipAttempts(context)).toBe(0);
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "000000" }), "invalid_code");
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "000000" }), "invalid_code");
    const limited = await failure(context.service.verifyTotp(other.subject, { ip: IP, code: nextCode(context, theirs.secret) }), "rate_limited");
    expect(limited.rateLimitScope).toBe("mfa_ip");
    await context.service.verifyTotp(other.subject, { ip: "198.51.100.7", code: totpAt(theirs.secret, context.memory.clock.now()) });
  });

  it("sem fator (not_enrolled) ou cadastro inexistente não é prova: nada conta", async () => {
    const context = setup({ limits: DEFAULTS });
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "000000" }), "not_enrolled");
    await failure(context.service.confirmEnrollment(context.subject, { ip: IP, code: "000000" }), "enrollment_not_found");
    expect(context.memory.state.attempts).toEqual([]);
  });

  it("limites padrão (5 falhas por conta e 50 por IP em 15 min, sem bloqueio permanente) e validação", () => {
    expect(MFA_ATTEMPT_LIMITS).toEqual({ accountMax: 5, ipMax: 50, windowMs: 15 * 60_000 });
    const memory = createMemoryMfa();
    for (const limits of [{ accountMax: 0, ipMax: 1, windowMs: 1 }, { accountMax: 1, ipMax: 1.5, windowMs: 1 }, { accountMax: 1, ipMax: 1, windowMs: -1 }]) {
      expect(() => createMfaService({ db: memory.db, keys: KEYS(), attemptKeys: ATTEMPT_KEYS, limits })).toThrow(RangeError);
    }
  });
});

describe("falhas criptográficas (falha fechada, sem dados no log)", () => {
  it("ciphertext adulterado → integrity_failure; o log tem só o motivo fechado", async () => {
    const context = setup();
    const { secret } = await enroll(context);
    const factor = context.memory.factorsOf(context.accountId)[0]!;
    factor.ciphertext[0] = factor.ciphertext[0]! ^ 0xff;
    const code = nextCode(context, secret);
    await failure(context.service.verifyTotp(context.subject, { ip: IP, code }), "integrity_failure");
    expect(context.logs.map((log) => log.object)).toEqual([
      { code: "MFA_CRYPTO_FAILURE", reason: "authentication_failed", operation: "open", factorId: factor.id, keyVersion: 1 },
    ]);
    const logged = JSON.stringify(context.logs);
    expect(logged).not.toContain(code);
    expect(logged).not.toContain(secret.toString("hex"));
    // Falha de integridade não é "código errado": sem mfa_failed, e o passo não avança.
    expect(context.memory.eventsOf(context.accountId).at(-1)).toBe("mfa_enrolled");
  });

  it("versão da chave retirada do conjunto cedo demais → integrity_failure (unknown_key_version)", async () => {
    const memory = createMemoryMfa();
    const context = setup({ memory });
    const { secret } = await enroll(context);
    const rotated = createMfaService({
      db: memory.db,
      repository: memory.repository,
      keys: { encryptionKeys: fakeMfaKeyRing(2, [2, 12]), recoveryHmacKeys: RECOVERY_HMAC() },
      attemptKeys: ATTEMPT_KEYS,
      logger: { warn: (object, message) => context.logs.push({ object, message }) },
    });
    await failure(rotated.verifyTotp(context.subject, { ip: IP, code: nextCode(context, secret) }), "integrity_failure");
    expect(context.logs[0]!.object).toMatchObject({ reason: "unknown_key_version", keyVersion: 1 });
  });

  it("segredo copiado para o fator de OUTRA conta não decifra (AAD) → integrity_failure", async () => {
    const context = setup();
    const a = await enroll(context);
    const b = anotherAccount(context);
    await enroll(context, b.subject);
    const factorA = context.memory.factorsOf(context.accountId)[0]!;
    const factorB = context.memory.factorsOf(b.accountId)[0]!;
    Object.assign(factorB, { ciphertext: Buffer.from(factorA.ciphertext), nonce: Buffer.from(factorA.nonce) });
    await failure(context.service.verifyTotp(b.subject, { ip: IP, code: nextCode(context, a.secret) }), "integrity_failure");
    expect(publicMfaError("integrity_failure")).toBe(publicMfaError("keys_unavailable"));
  });
});

describe("rollback em falhas intermediárias", () => {
  it("confirmação: falha ao gravar os códigos desfaz a ativação, a auditoria e a revogação das sessões; a tentativa continua contada", async () => {
    const context = setup();
    const started = await context.service.startEnrollment(context.subject, { ip: IP });
    context.memory.setHook((method) => {
      if (method === "insertRecoveryCodes") throw new SimulatedDatabaseError("08006");
    });
    const code = totpAt(decodeBase32(started.manualEntryKey.reveal()), context.memory.clock.now());
    expect(await rejection(context.service.confirmEnrollment(context.subject, { ip: IP, code }))).toBeInstanceOf(SimulatedDatabaseError);
    context.memory.setHook(null);
    expect(context.memory.factorsOf(context.accountId)[0]).toMatchObject({ status: "pending", confirmedAt: null, lastUsedStep: null });
    expect(context.memory.codesOf(context.accountId)).toHaveLength(0);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_enrollment_started"]);
    expect(context.memory.state.sessions.every((session) => session.revokedAt === null)).toBe(true);
    // Prova VÁLIDA, falha de infraestrutura depois: nada conta (só falha de prova conta).
    expect(context.memory.state.attempts).toEqual([]);
    expect(context.memory.stats.rolledBack).toBe(1);
    // A mesma confirmação, sem a falha, funciona (nada ficou pela metade).
    await context.service.confirmEnrollment(context.subject, { ip: IP, code });
  });

  it("verificação: falha depois de gravar o passo desfaz o passo (o código continua utilizável)", async () => {
    const context = setup();
    const { secret } = await enroll(context);
    const step = context.memory.factorsOf(context.accountId)[0]!.lastUsedStep;
    const code = nextCode(context, secret);
    context.memory.setHook((method) => {
      if (method === "recordEvent") throw new SimulatedDatabaseError("57014");
    });
    expect(await rejection(context.service.verifyTotp(context.subject, { ip: IP, code }))).toBeInstanceOf(SimulatedDatabaseError);
    context.memory.setHook(null);
    expect(context.memory.factorsOf(context.accountId)[0]!.lastUsedStep).toBe(step);
    await context.service.verifyTotp(context.subject, { ip: IP, code });
  });

  it("início de cadastro: falha ao auditar desfaz o novo pendente e devolve o anterior, que continua confirmável", async () => {
    const context = setup();
    const first = await context.service.startEnrollment(context.subject, { ip: IP });
    context.memory.setHook((method) => {
      if (method === "recordEvent") throw new SimulatedDatabaseError("40P01");
    });
    expect(await rejection(context.service.startEnrollment(context.subject, { ip: IP }))).toBeInstanceOf(SimulatedDatabaseError);
    context.memory.setHook(null);
    expect(context.memory.factorsOf(context.accountId).map((factor) => factor.status)).toEqual(["pending"]);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_enrollment_started"]);
    const secret = decodeBase32(first.manualEntryKey.reveal());
    await context.service.confirmEnrollment(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) });
  });

  it("uso de código de recuperação: falha depois do consumo desfaz o consumo (o código volta a valer)", async () => {
    const context = setup();
    const { codes } = await enroll(context);
    context.memory.setHook((method) => {
      if (method === "recordEvent") throw new SimulatedDatabaseError("08006");
    });
    expect(await rejection(context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[0]! }))).toBeInstanceOf(SimulatedDatabaseError);
    context.memory.setHook(null);
    expect(context.memory.codesOf(context.accountId).every((code) => code.usedAt === null)).toBe(true);
    expect(await context.service.useRecoveryCode(context.subject, { ip: IP, code: codes[0]! })).toMatchObject({ recoveryCodesRemaining: 9 });
  });
});

describe("estado do MFA (sem segredos)", () => {
  it("none → pending → active (restantes) → none; só campos públicos", async () => {
    const context = setup();
    const keys = ["activatedAt", "available", "pendingExpired", "pendingExpiresAt", "recoveryCodesRemaining", "state"];
    const none = await context.service.getStatus(context.subject);
    expect(Object.keys(none).sort()).toEqual(keys);
    expect(none).toEqual({ available: true, state: "none", activatedAt: null, recoveryCodesRemaining: null, pendingExpiresAt: null, pendingExpired: false });

    const started = await context.service.startEnrollment(context.subject, { ip: IP });
    expect(await context.service.getStatus(context.subject)).toMatchObject({ state: "pending", pendingExpiresAt: started.expiresAt });
    const secret = decodeBase32(started.manualEntryKey.reveal());
    const confirmed = await context.service.confirmEnrollment(context.subject, { ip: IP, code: totpAt(secret, context.memory.clock.now()) });
    const active = await context.service.getStatus(context.subject);
    expect(active).toMatchObject({ state: "active", activatedAt: confirmed.activatedAt, recoveryCodesRemaining: 10, pendingExpiresAt: null });
    expect(Object.keys(active).sort()).toEqual(keys);
    expect(JSON.stringify(active)).not.toMatch(/ciphertext|nonce|hash|secret|factor/i);
  });
});

describe("rotação de chave (recifragem administrativa)", () => {
  it("recifra fatores pendente, ativo e DESATIVADO com a versão nova e nonce novo; o segredo e os códigos continuam valendo", async () => {
    const memory = createMemoryMfa();
    const active = setup({ memory });
    const { secret, codes } = await enroll(active);
    const disabled = anotherAccount(active);
    await enroll(active, disabled.subject);
    memory.administrativeDisable(disabled.accountId); // recuperação administrativa (P1.5.2.7), simulada
    const pending = anotherAccount(active);
    await active.service.startEnrollment(pending.subject, { ip: IP });
    const before = memory.state.factors.map((factor) => ({ id: factor.id, nonce: Buffer.from(factor.nonce), ciphertext: Buffer.from(factor.ciphertext) }));
    const codesBefore = memory.state.codes.map((code) => ({ ...code }));

    const ring = fakeMfaKeyRing(2, [1, 11], [2, 12]);
    const report = await reencryptTotpFactors({ db: memory.db, ring, repository: memory.repository, batchSize: 1 });
    // Três fatores: ativo, desativado e pendente (lote de 1 → várias transações).
    expect(memory.state.factors.map((factor) => factor.status).sort()).toEqual(["active", "disabled", "pending"]);
    expect(report).toMatchObject({ activeVersion: 2, reencrypted: 3, failed: [], factorsByKeyVersion: [{ keyVersion: 2, factors: 3 }] });
    for (const factor of memory.state.factors) {
      const old = before.find((item) => item.id === factor.id)!;
      expect(factor.keyVersion).toBe(2);
      expect(factor.nonce.equals(old.nonce)).toBe(false);
      expect(factor.ciphertext.equals(old.ciphertext)).toBe(false);
    }
    expect(memory.state.codes.map((code) => ({ ...code }))).toEqual(codesBefore);

    // Versão antiga retirada do conjunto: o fator ativo continua verificando; os códigos também.
    const onlyNew = createMfaService({
      db: memory.db,
      repository: memory.repository,
      keys: { encryptionKeys: fakeMfaKeyRing(2, [2, 12]), recoveryHmacKeys: RECOVERY_HMAC() },
      attemptKeys: ATTEMPT_KEYS,
    });
    await onlyNew.verifyTotp(active.subject, { ip: IP, code: nextCode(active, secret) });
    await onlyNew.useRecoveryCode(active.subject, { ip: IP, code: codes[0]! });
    // Segunda execução: nada a fazer.
    expect((await reencryptTotpFactors({ db: memory.db, ring, repository: memory.repository })).reencrypted).toBe(0);
  });

  it("fator que não decifra é relatado (só o id) e NÃO é alterado; os demais seguem", async () => {
    const memory = createMemoryMfa();
    const context = setup({ memory });
    await enroll(context);
    const other = anotherAccount(context);
    await enroll(context, other.subject);
    const broken = memory.factorsOf(other.accountId)[0]!;
    broken.ciphertext[3] = broken.ciphertext[3]! ^ 0x01;
    const brokenCopy = { ...broken, ciphertext: Buffer.from(broken.ciphertext), nonce: Buffer.from(broken.nonce) };
    const logs: Array<Record<string, unknown>> = [];
    const report = await reencryptTotpFactors({
      db: memory.db,
      ring: fakeMfaKeyRing(2, [1, 11], [2, 12]),
      repository: memory.repository,
      logger: { warn: (object) => logs.push(object) },
    });
    expect(report.reencrypted).toBe(1);
    expect(report.failed).toEqual([broken.id]);
    expect(memory.factorsOf(other.accountId)[0]).toEqual(brokenCopy);
    expect(logs).toEqual([{ code: "MFA_REENCRYPT_FAILED", reason: "authentication_failed", factorId: broken.id, keyVersion: 1 }]);
    expect(report.factorsByKeyVersion).toEqual([
      { keyVersion: 1, factors: 1 },
      { keyVersion: 2, factors: 1 },
    ]);
  });

  it("sem chaves → keys_unavailable; lote fora da faixa → RangeError", async () => {
    const memory = createMemoryMfa();
    await failure(reencryptTotpFactors({ db: memory.db, ring: null, repository: memory.repository }), "keys_unavailable");
    await expect(reencryptTotpFactors({ db: memory.db, ring: ENCRYPTION(), repository: memory.repository, batchSize: 0 })).rejects.toThrow(RangeError);
    await expect(reencryptTotpFactors({ db: memory.db, ring: ENCRYPTION(), repository: memory.repository, batchSize: 1001 })).rejects.toThrow(RangeError);
  });
});

describe("erros públicos (sem oráculo e sem dados)", () => {
  it("cada motivo tem resposta; código inválido, já usado e fator desativado são o MESMO erro", () => {
    for (const reason of MFA_FAILURE_REASONS) {
      const error = publicMfaError(reason);
      expect(error.statusCode, reason).toBeGreaterThanOrEqual(400);
      expect(error.message, reason).not.toMatch(/[0-9a-f]{8}-|otpauth|secret|segredo|chave|key/i);
    }
    expect(publicMfaError("code_already_used")).toEqual(publicMfaError("invalid_code"));
    expect(publicMfaError("factor_disabled")).toEqual(publicMfaError("invalid_code"));
    expect(publicMfaError("enrollment_expired")).toEqual(publicMfaError("enrollment_not_found"));
    expect(publicMfaError("integrity_failure")).toEqual({ statusCode: 503, code: "MFA_UNAVAILABLE", message: expect.any(String) });
    expect(publicMfaError("nada" as MfaFailureReason).code).toBe("MFA_UNAVAILABLE");
  });

  it("o erro interno tem mensagem genérica (sem código, conta ou motivo)", async () => {
    const context = setup();
    const error = await failure(context.service.verifyTotp(context.subject, { ip: IP, code: "424242" }), "not_enrolled");
    expect(error.message).not.toMatch(/424242|not_enrolled/);
    expect(error.message).not.toContain(context.accountId);
    expect(error.retryAfterMs).toBeNull();
  });
});
