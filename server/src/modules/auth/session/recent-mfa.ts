import type { RuntimeEnv } from "../../../config/env.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import {
  accountHasActiveFactor,
  lockActiveSession,
  lockElevationOfLockedSession,
  readRecentMfaState,
  type RecentMfaState,
} from "./session-elevation-repository.ts";
import type { SessionDb } from "./session-repository.ts";

/**
 * Política de MFA recente (N4, P1.5.2.5.3).
 *
 * Matriz de níveis:
 * - N1: sessão válida;
 * - N2: identidade, papel e empresa validados no banco (`requirePrincipal`);
 * - N3: login concluído com MFA (`mfa_verified_at`, D2/B2);
 * - N4: N3 + elevação MFA recente DESTA sessão (10 min, `iam.session_mfa_elevations`);
 * - N5: N4 + prova adicional consumida pela própria operação (mfa-bootstrap-revocation-service.ts).
 *
 * Duas barreiras:
 * 1. Requisição (plugin de autenticação, rota com `recentMfa: true`): leitura do estado; sem direito → 403
 *    `MFA_ELEVATION_REQUIRED` antes do handler. Com direito, `authorizeRecentMfa` emite um `RecentMfaGrant`;
 *    cópias e objetos forjados são recusados. Só o plugin pode chamá-la (recent-mfa-architecture.test.ts).
 * 2. Operação: `confirmRecentMfa(tx, grant)` DENTRO da transação da operação, travando FOR SHARE a sessão e
 *    depois a elevação (anti-TOCTOU): uma revogação concorrente espera a operação terminar, ou venceu e a
 *    operação é recusada (rollback).
 *
 * Ambiente (decisão da P1.5.2.5.3, mesmo padrão de D2/B2):
 * - production: N4 SEMPRE exige elevação (administradores e SUPER_ADMIN já têm MFA obrigatório);
 * - fora de production: conta SEM fator ativo passa com N2; com fator ativo, a elevação é exigida.
 */

/** Relógio, conta e sessão vêm sempre do banco e da sessão validada; nada do cliente. */
export interface RecentMfaService {
  /** Leitura do estado N4 da sessão (sem trava). */
  readState(input: { sessionId: string; accountId: string }): Promise<RecentMfaState>;
}

export function createRecentMfaService(options: { db: SessionDb }): RecentMfaService {
  const { db } = options;
  return {
    readState: (input) => readRecentMfaState(db, input),
  };
}

/** Elevação exigida e ausente (ou expirada, revogada, de outra sessão/conta): mesma resposta genérica. */
export const mfaElevationRequired = () =>
  new HttpError(403, "MFA_ELEVATION_REQUIRED", "Confirme o segundo fator para continuar.");

/** Produção exige elevação mesmo de conta sem fator (falha fechada para ambiente desconhecido). */
export function recentMfaIsStrict(environment: RuntimeEnv): boolean {
  return environment !== "development" && environment !== "test";
}

declare const RECENT_MFA_GRANT_BRAND: unique symbol;

/** Direito N4 da requisição: sessão e conta da sessão validada, e o modo decidido pelo plugin. */
export interface RecentMfaGrant {
  readonly sessionId: string;
  readonly accountId: string;
  /** `elevated`: há elevação válida; `not_required`: fora de production, conta sem fator ativo. */
  readonly mode: "elevated" | "not_required";
  /** Production: só a elevação vale, inclusive na reconferência. */
  readonly strict: boolean;
  readonly [RECENT_MFA_GRANT_BRAND]: true;
}

const issuedGrants = new WeakSet<object>();

/** Regra N4 pura: o modo permitido pelo estado lido, ou `null` (recusar). NÃO emite direito. */
export function recentMfaModeOf(strict: boolean, state: RecentMfaState): RecentMfaGrant["mode"] | null {
  if (state.elevatedUntil !== null) return "elevated";
  return !strict && !state.factorActive ? "not_required" : null;
}

/**
 * ÚNICO emissor do direito N4. O chamador não informa o estado nem `strict`: o estado é lido do banco aqui e
 * `strict` deriva do ambiente da aplicação. Uso restrito ao plugin de autenticação, depois da sessão validada.
 * `grant: null` = recusar.
 */
export async function authorizeRecentMfa(input: {
  service: RecentMfaService;
  environment: RuntimeEnv;
  session: { sessionId: string; accountId: string };
}): Promise<{ grant: RecentMfaGrant | null; state: RecentMfaState }> {
  const { sessionId, accountId } = input.session;
  const strict = recentMfaIsStrict(input.environment);
  const state = await input.service.readState({ sessionId, accountId });
  const mode = recentMfaModeOf(strict, state);
  if (mode === null) return { grant: null, state };
  const grant = Object.freeze({ sessionId, accountId, mode, strict }) as RecentMfaGrant;
  issuedGrants.add(grant);
  return { grant, state };
}

export function isRecentMfaGrant(value: unknown): value is RecentMfaGrant {
  return typeof value === "object" && value !== null && issuedGrants.has(value);
}

export function assertRecentMfaGrant(value: unknown): asserts value is RecentMfaGrant {
  if (!isRecentMfaGrant(value)) throw new TypeError("RecentMfaGrant inválido: use requireRecentMfa(request).");
}

/**
 * Reconferência N4 na transação da operação (chame ANTES de qualquer escrita da operação). Lança 403
 * `MFA_ELEVATION_REQUIRED` (a transação é desfeita) se a elevação deixou de valer, se a sessão foi revogada ou
 * expirou, ou — fora de production — se a conta sem elevação passou a ter fator ativo. Instruções separadas:
 * travas na ordem sessão → elevação, e o fator lido depois da espera pela sessão.
 */
export async function confirmRecentMfa(tx: SessionDb, grant: RecentMfaGrant): Promise<void> {
  assertRecentMfaGrant(grant);
  const target = { sessionId: grant.sessionId, accountId: grant.accountId };
  if (!(await lockActiveSession(tx, target))) throw mfaElevationRequired();
  if (await lockElevationOfLockedSession(tx, target)) return;
  if (!grant.strict && !(await accountHasActiveFactor(tx, grant.accountId))) return;
  throw mfaElevationRequired();
}
