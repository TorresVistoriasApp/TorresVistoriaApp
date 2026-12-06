import { randomUUID } from "node:crypto";
import type { QueryResult, QueryResultRow } from "../../../server/src/infra/database/postgres.ts";
import {
  CREATE_SESSION_SQL,
  FIND_ACTIVE_SESSION_SQL,
  FIND_SESSION_BY_HASH_SQL,
  REVOKE_ACCOUNT_SESSIONS_SQL,
  REVOKE_FAMILY_SQL,
  REVOKE_SESSION_SQL,
  ROTATE_SESSION_SQL,
  TOUCH_SESSION_SQL,
  type SessionDb,
} from "../../../server/src/modules/auth/session/session-repository.ts";
import {
  LIST_SELECTABLE_TENANTS_SQL,
  SWITCH_ACTIVE_TENANT_SQL,
} from "../../../server/src/modules/auth/session/active-tenant-repository.ts";

/**
 * Banco FALSO em memória para testes unitários do serviço/plugin de sessão.
 *
 * Reconhece cada instrução do repositório pela constante SQL e reproduz a
 * mesma semântica (condições de WHERE, LEAST/GREATEST, CTEs atômicas) com um
 * relógio controlado. A semântica real é coberta pela integração com
 * PostgreSQL (sessions.integration.test.ts), executada só com banco local.
 */

export interface FakeSession {
  id: string;
  account_id: string;
  family_id: string;
  token_hash: Buffer;
  principal_type: string;
  active_tenant_id: string | null;
  mfa_verified_at: Date | null;
  created_at: Date;
  last_seen_at: Date;
  idle_expires_at: Date;
  absolute_expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
}

export interface FakeAccount {
  id: string;
  status: "active" | "locked" | "disabled";
  locked_until: Date | null;
}

/** P1.3.6.1: empresa, vínculo, administração da plataforma e auditoria (só o que a troca de empresa usa). */
export type FakeTenantStatus = "trial" | "active" | "suspended" | "canceled";
export interface FakeMembership {
  account_id: string;
  tenant_id: string;
  role: "SUPER_ADMIN" | "INSPECTOR";
  status: "active" | "suspended" | "revoked";
  created_at: Date;
}
export interface FakeAuthEvent {
  account_id: string;
  event: string;
  session_id: string;
  previous_session_id: string;
  tenant_id: string;
  previous_tenant_id: string | null;
  created_at: Date;
}

const PUBLIC_COLUMNS = (s: FakeSession) => ({
  id: s.id,
  account_id: s.account_id,
  family_id: s.family_id,
  principal_type: s.principal_type,
  active_tenant_id: s.active_tenant_id,
  mfa_verified_at: s.mfa_verified_at,
  created_at: s.created_at,
  last_seen_at: s.last_seen_at,
  idle_expires_at: s.idle_expires_at,
  absolute_expires_at: s.absolute_expires_at,
  revoked_at: s.revoked_at,
  revoked_reason: s.revoked_reason,
});

export function createFakeSessionDb(start = Date.parse("2026-12-02T12:00:00.000Z")) {
  let nowMs = start;
  const accounts = new Map<string, FakeAccount>();
  const sessions: FakeSession[] = [];
  const statements: string[] = [];
  const tenants = new Map<string, FakeTenantStatus>();
  /** `tenancy.tenants.display_name` (P1.4.3.1); ausente = NULL. */
  const tenantNames = new Map<string, string>();
  const memberships: FakeMembership[] = [];
  const platformAdmins = new Map<string, "active" | "revoked">();
  const authEvents: FakeAuthEvent[] = [];
  /** Simula falha na gravação da auditoria (a troca inteira deve ser desfeita). */
  let auditFailure: Error | null = null;

  /**
   * Mesmas regras de LIST_SELECTABLE_TENANTS_SQL / SWITCH_ACTIVE_TENANT_SQL,
   * inclusive a de MFA (B2, P1.4.3.0.1): com `superAdminRequiresMfa`, vínculo
   * SUPER_ADMIN só é utilizável pela sessão com `mfa_verified_at`.
   */
  const selectable = (session: FakeSession, superAdminRequiresMfa: boolean) =>
    active(session.account_id) && platformAdmins.get(session.account_id) !== "active"
      ? memberships
          .filter((m) => m.account_id === session.account_id && m.status === "active")
          .filter((m) => ["trial", "active"].includes(tenants.get(m.tenant_id) ?? ""))
          .filter((m) => m.role !== "SUPER_ADMIN" || !superAdminRequiresMfa || session.mfa_verified_at !== null)
          .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.tenant_id.localeCompare(b.tenant_id))
      : [];
  const requiredBoolean = (value: unknown) => {
    if (typeof value !== "boolean") throw new Error("banco falso: parâmetro booleano de MFA ausente");
    return value;
  };

  const now = () => new Date(nowMs);
  const plus = (ms: number) => new Date(nowMs + ms);
  const isCurrent = (s: FakeSession) =>
    s.revoked_at === null && s.idle_expires_at.getTime() > nowMs && s.absolute_expires_at.getTime() > nowMs;
  const active = (accountId: string) => accounts.get(accountId)?.status === "active";
  const byHash = (hash: Buffer) => sessions.find((s) => s.token_hash.equals(hash));

  function result<Row extends QueryResultRow>(rows: QueryResultRow[]): QueryResult<Row> {
    return { rows: rows as Row[], rowCount: rows.length };
  }

  async function query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    statements.push(text);
    switch (text) {
      case CREATE_SESSION_SQL: {
        const [accountId, tokenHash, principalType, idleMs, absoluteMs] = values as [string, Buffer, string, number, number];
        if (!active(accountId)) return result([]);
        const session: FakeSession = {
          id: randomUUID(),
          account_id: accountId,
          family_id: randomUUID(),
          token_hash: tokenHash,
          principal_type: principalType,
          active_tenant_id: null,
          mfa_verified_at: null,
          created_at: now(),
          last_seen_at: now(),
          idle_expires_at: plus(Math.min(idleMs, absoluteMs)),
          absolute_expires_at: plus(absoluteMs),
          revoked_at: null,
          revoked_reason: null,
        };
        sessions.push(session);
        return result([PUBLIC_COLUMNS(session)]);
      }
      case FIND_SESSION_BY_HASH_SQL: {
        const [hash, touchMs] = values as [Buffer, number];
        const s = byHash(hash);
        if (!s) return result([]);
        return result([
          {
            ...PUBLIC_COLUMNS(s),
            account_status: accounts.get(s.account_id)!.status,
            idle_expired: s.idle_expires_at.getTime() <= nowMs,
            absolute_expired: s.absolute_expires_at.getTime() <= nowMs,
            touch_due: s.last_seen_at.getTime() <= nowMs - touchMs,
          },
        ]);
      }
      case FIND_ACTIVE_SESSION_SQL: {
        const s = byHash(values[0] as Buffer);
        return result(s && isCurrent(s) && active(s.account_id) ? [PUBLIC_COLUMNS(s)] : []);
      }
      case TOUCH_SESSION_SQL: {
        const [id, idleMs, touchMs] = values as [string, number, number];
        const s = sessions.find((x) => x.id === id);
        if (!s || !isCurrent(s) || s.last_seen_at.getTime() > nowMs - touchMs) return result([]);
        s.last_seen_at = now();
        const extended = Math.max(s.idle_expires_at.getTime(), nowMs + idleMs);
        s.idle_expires_at = new Date(Math.min(extended, s.absolute_expires_at.getTime()));
        return result([{ last_seen_at: s.last_seen_at, idle_expires_at: s.idle_expires_at }]);
      }
      case ROTATE_SESSION_SQL: {
        const [id, newHash, idleMs] = values as [string, Buffer, number];
        const previous = sessions.find((x) => x.id === id);
        if (!previous || !isCurrent(previous) || !active(previous.account_id)) return result([]);
        previous.revoked_at = now();
        previous.revoked_reason = "rotated";
        const next: FakeSession = {
          ...previous,
          id: randomUUID(),
          token_hash: newHash,
          created_at: now(),
          last_seen_at: now(),
          idle_expires_at: new Date(Math.min(nowMs + idleMs, previous.absolute_expires_at.getTime())),
          revoked_at: null,
          revoked_reason: null,
        };
        sessions.push(next);
        return result([PUBLIC_COLUMNS(next)]);
      }
      case REVOKE_SESSION_SQL: {
        const [id, reason] = values as [string, string];
        const s = sessions.find((x) => x.id === id && x.revoked_at === null);
        if (!s) return result([]);
        s.revoked_at = now();
        s.revoked_reason = reason;
        return result([{ id: s.id }]);
      }
      case REVOKE_ACCOUNT_SESSIONS_SQL: {
        const [accountId, reason, except] = values as [string, string, string | null];
        const hit = sessions.filter((s) => s.account_id === accountId && s.revoked_at === null && s.id !== except);
        for (const s of hit) Object.assign(s, { revoked_at: now(), revoked_reason: reason });
        return result(hit.map((s) => ({ id: s.id })));
      }
      case REVOKE_FAMILY_SQL: {
        const [familyId, accountId, reason] = values as [string, string, string];
        const hit = sessions.filter((s) => s.family_id === familyId && s.account_id === accountId && s.revoked_at === null);
        for (const s of hit) Object.assign(s, { revoked_at: now(), revoked_reason: reason });
        return result(hit.map((s) => ({ id: s.id })));
      }
      case LIST_SELECTABLE_TENANTS_SQL: {
        const [sessionId, accountId, requireMfa] = values as [string, string, unknown];
        // Sessão pelo id E pela conta, como o SQL.
        const session = sessions.find((s) => s.id === sessionId && s.account_id === accountId);
        if (!session) return result([]);
        return result(
          selectable(session, requiredBoolean(requireMfa)).map((m) => ({
            tenant_id: m.tenant_id,
            role: m.role,
            display_name: tenantNames.get(m.tenant_id) ?? null,
          })),
        );
      }
      case SWITCH_ACTIVE_TENANT_SQL: {
        const [id, tenantId, newHash, idleMs, requireMfa] = values as [string, string, Buffer, number, unknown];
        const superAdminRequiresMfa = requiredBoolean(requireMfa);
        const previous = sessions.find((x) => x.id === id);
        const eligible =
          previous !== undefined &&
          isCurrent(previous) &&
          active(previous.account_id) &&
          previous.principal_type === "TENANT_MEMBER" &&
          selectable(previous, superAdminRequiresMfa).some((m) => m.tenant_id === tenantId);
        if (!eligible) return result([]);
        // Instrução única: a falha da auditoria acontece antes de qualquer mudança ficar visível.
        if (auditFailure) throw auditFailure;
        previous.revoked_at = now();
        previous.revoked_reason = "tenant_changed";
        const next: FakeSession = {
          ...previous,
          id: randomUUID(),
          token_hash: newHash,
          active_tenant_id: tenantId,
          created_at: now(),
          last_seen_at: now(),
          idle_expires_at: new Date(Math.min(nowMs + idleMs, previous.absolute_expires_at.getTime())),
          revoked_at: null,
          revoked_reason: null,
        };
        sessions.push(next);
        authEvents.push({
          account_id: next.account_id,
          event: "tenant_switched",
          session_id: next.id,
          previous_session_id: previous.id,
          tenant_id: tenantId,
          previous_tenant_id: previous.active_tenant_id,
          created_at: now(),
        });
        return result([{ ...PUBLIC_COLUMNS(next), audit_count: 1 }]);
      }
      default:
        throw new Error("SQL não reconhecido pelo banco falso");
    }
  }

  const db: SessionDb = { query };

  return {
    db,
    accounts,
    sessions,
    statements,
    advance(ms: number) {
      nowMs += ms;
    },
    addAccount(status: FakeAccount["status"] = "active", lockedUntil: Date | null = null) {
      const account: FakeAccount = { id: randomUUID(), status, locked_until: lockedUntil };
      accounts.set(account.id, account);
      return account;
    },
    tenants,
    tenantNames,
    memberships,
    platformAdmins,
    authEvents,
    addTenant(status: FakeTenantStatus = "active", displayName: string | null = null) {
      const id = randomUUID();
      tenants.set(id, status);
      if (displayName !== null) tenantNames.set(id, displayName);
      return id;
    },
    addMembership(accountId: string, tenantId: string, role: FakeMembership["role"] = "INSPECTOR", status: FakeMembership["status"] = "active") {
      const membership: FakeMembership = { account_id: accountId, tenant_id: tenantId, role, status, created_at: now() };
      memberships.push(membership);
      nowMs += 1; // ordem de criação estável
      return membership;
    },
    failAudit(error: Error | null) {
      auditFailure = error;
    },
  };
}
