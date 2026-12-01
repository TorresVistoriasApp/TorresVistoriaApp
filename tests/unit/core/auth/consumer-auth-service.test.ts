import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
  signUp: vi.fn(),
  getSelf: vi.fn(),
  getSelfInspector: vi.fn(),
}));

vi.mock("@/core/auth/services/supabase-auth-adapter", () => ({
  supabaseAuthAdapter: {
    signInWithPassword: mocks.signInWithPassword,
    signOut: mocks.signOut,
    signUp: mocks.signUp,
    resetPasswordForEmail: vi.fn(),
    updatePassword: vi.fn(),
    resendSignupVerification: vi.fn(),
    getSession: vi.fn(),
  },
}));

vi.mock("@/core/auth/consumer-profile-service", () => ({
  consumerProfileService: { getSelf: mocks.getSelf },
}));

vi.mock("@/core/auth/inspector-registration-service", () => ({
  inspectorRegistrationService: { getSelf: mocks.getSelfInspector },
}));

import { consumerAuthService } from "@/core/auth/services/consumer-auth-service";

const consumerProfile = {
  id: "user-1",
  full_name: "Consumidor",
  email: "c@test.com",
  phone: null,
  account_status: "active",
  deletion_requested_at: null,
  deletion_scheduled_at: null,
  created_at: "2026-01-01",
  updated_at: "2026-01-01",
  deleted_at: null,
};

describe("consumerAuthService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSelfInspector.mockResolvedValue(null);
  });

  afterEach(() => {
    // Testes de prazo fixam o relógio; os demais voltam ao relógio real.
    vi.useRealTimers();
  });

  it("signIn aceita consumidor com perfil ativo", async () => {
    mocks.signInWithPassword.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getSelf.mockResolvedValue(consumerProfile);

    await expect(
      consumerAuthService.signIn({
        email: "c@test.com",
        password: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).resolves.toBeUndefined();
  });

  it("signIn rejeita conta sem consumer_profiles", async () => {
    mocks.signInWithPassword.mockResolvedValue({ user: { id: "tenant-1" } });
    mocks.getSelf.mockResolvedValue(null);

    await expect(
      consumerAuthService.signIn({
        email: "v@test.com",
        password: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).rejects.toThrow("Torres Vistoria");

    expect(mocks.signOut).toHaveBeenCalled();
  });

  it("signUp indica confirmação de e-mail quando não há sessão", async () => {
    mocks.signUp.mockResolvedValue({ session: null, user: { id: "user-1" } });
    mocks.getSelf.mockResolvedValue(consumerProfile);

    await expect(
      consumerAuthService.signUp({
        name: "Consumidor",
        email: "c@test.com",
        password: "SenhaForte1!",
        confirmPassword: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).resolves.toEqual({ needsEmailConfirmation: true });

    expect(mocks.signOut).toHaveBeenCalled();
  });

  it("signUp entra direto no app quando a sessão é criada", async () => {
    mocks.signUp.mockResolvedValue({ session: { user: { id: "user-1" } } });
    mocks.getSelf.mockResolvedValue(consumerProfile);

    await expect(
      consumerAuthService.signUp({
        name: "Consumidor",
        email: "c@test.com",
        password: "SenhaForte1!",
        confirmPassword: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).resolves.toEqual({ needsEmailConfirmation: false });
  });

  it("signUp não enumera e-mail já existente (identities vazio)", async () => {
    mocks.signUp.mockResolvedValue({
      session: { user: { id: "user-1" } },
      user: { id: "user-1", identities: [] },
    });

    await expect(
      consumerAuthService.signUp({
        name: "Consumidor",
        email: "existente@test.com",
        password: "SenhaForte1!",
        confirmPassword: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).resolves.toEqual({ needsEmailConfirmation: true });

    expect(mocks.signOut).toHaveBeenCalled();
    expect(mocks.getSelf).not.toHaveBeenCalled();
  });

  it("signIn permite conta em exclusão pendente dentro do prazo", async () => {
    // Relógio fixo antes do prazo: o teste não pode depender do dia em que roda.
    // Só `Date` é falsificado; promises e timers dos mocks seguem reais.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
    mocks.signInWithPassword.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getSelf.mockResolvedValue({
      ...consumerProfile,
      account_status: "pending_deletion",
      deletion_requested_at: "2026-01-01T00:00:00Z",
      deletion_scheduled_at: "2026-12-01T00:00:00Z",
    });

    await expect(
      consumerAuthService.signIn({
        email: "c@test.com",
        password: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).resolves.toBeUndefined();

    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("signIn rejeita conta cujo prazo vence exatamente agora (prazo <= agora)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    mocks.signInWithPassword.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getSelf.mockResolvedValue({
      ...consumerProfile,
      account_status: "pending_deletion",
      deletion_requested_at: "2026-01-01T00:00:00Z",
      deletion_scheduled_at: "2026-12-01T00:00:00Z",
    });

    await expect(
      consumerAuthService.signIn({
        email: "c@test.com",
        password: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).rejects.toThrow("prazo de recuperação");

    expect(mocks.signOut).toHaveBeenCalled();
  });

  it("signIn rejeita conta com prazo de recuperação expirado", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
    mocks.signInWithPassword.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getSelf.mockResolvedValue({
      ...consumerProfile,
      account_status: "pending_deletion",
      deletion_requested_at: "2025-01-01T00:00:00Z",
      deletion_scheduled_at: "2025-04-01T00:00:00Z",
    });

    await expect(
      consumerAuthService.signIn({
        email: "c@test.com",
        password: "SenhaForte1!",
        acceptTerms: true,
      }),
    ).rejects.toThrow("prazo de recuperação");

    expect(mocks.signOut).toHaveBeenCalled();
  });
});
