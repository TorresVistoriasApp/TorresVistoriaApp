import { randomUUID } from "node:crypto";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import type { Database, DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import type { LoginService } from "../../server/src/modules/auth/login/login-service.ts";
import type { PrincipalLoader, TenantRole } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionIdentityService } from "../../server/src/modules/auth/session/session-identity.ts";
import { createSessionService } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { COUNT_INSPECTIONS_SQL, GET_INSPECTION_SQL } from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import { createFakeSessionDb } from "../server/support/fake-session-db.ts";

/**
 * Servidor Torres REAL (`buildApp`: sessão, política, validação, serviço, repositório e formato da
 * resposta) sobre dados em memória. O "banco" só interpreta a listagem e o detalhe de vistorias, pelos
 * mesmos parâmetros das consultas. O SQL no PostgreSQL é provado em tests/server/inspections.integration.test.ts.
 */

const UNSET = {
  inspection_type_id: null,
  inspection_date: null,
  client_name: null,
  plate: null,
  brand: null,
  model: null,
  situation: null,
  deleted_at: null,
};
interface Row {
  id: string;
  tenant_id: string;
  number: number;
  status: string;
  responsible_account_id: string;
  client_name: string | null;
  plate: string | null;
  deleted_at: string | null;
  created_at: string;
  [column: string]: unknown;
}
/** Parâmetros da listagem: empresa, responsável, status, placa exata, começo da placa, cliente, tipo, limite e deslocamento. */
type ListValues = [string, string | null, string | null, null, string | null, string | null, null, number, number];

export async function createInspectionsServer(origin: string) {
  const config = loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: origin, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const members = new Map<string, { id: string; tenantId: string }>();
  const roleOf = (accountId: string, tenantId: string | null) =>
    fake.memberships.find((m) => m.account_id === accountId && m.tenant_id === tenantId)?.role as TenantRole | undefined;

  const login = {
    login: async ({ email }: { email: string }) => {
      const member = members.get(email)!;
      const created = (await sessions.createSession({ product: "vistoria", accountId: member.id, principalType: "TENANT_MEMBER" }))!;
      const issued = (await sessions.switchActiveTenant(created.principal, member.tenantId))!;
      const identity = { principalType: "TENANT_MEMBER", activeTenantId: member.tenantId, role: roleOf(member.id, member.tenantId), tenantSelectionRequired: false };
      return { ok: true, issued, identity, previousRevoked: false, rehash: "not_needed" };
    },
    logout: async (product: "vistoria", token: string) => {
      const resolved = await sessions.resolveSession(product, token);
      return resolved.ok ? sessions.revokeSession(resolved.principal.sessionId, "logout") : false;
    },
  } as unknown as LoginService;
  const principals: PrincipalLoader = {
    loadPrincipal: async ({ accountId, sessionId, activeTenantId }) => {
      const role = roleOf(accountId, activeTenantId);
      if (!role || !activeTenantId) return { ok: false, reason: "tenant_not_selected" };
      return { ok: true, principal: { type: "TENANT_MEMBER", accountId, sessionId, tenantId: activeTenantId, membershipId: "m", role } };
    },
  };
  const identityDb = {
    query: async (_text: string, [sessionId, accountId]: unknown[] = []) => {
      const row = fake.sessions.find((s) => s.id === sessionId && s.account_id === accountId && s.revoked_at === null);
      const email = [...members].find(([, member]) => member.id === accountId)?.[0];
      return { rows: row ? [{ account_id: accountId, email, tenant_id: row.active_tenant_id, tenant_display_name: null }] : [], rowCount: row ? 1 : 0 };
    },
  } as Parameters<typeof createSessionIdentityService>[0]["db"];

  const rows: Row[] = [];
  const state = { failing: false };
  const database = {
    query: async () => {
      throw new Error("Consulta fora de transação.");
    },
    transaction: async <T>(work: (tx: DatabaseTransaction) => Promise<T>) => {
      if (state.failing) throw new Error("banco indisponível");
      let context: unknown = null;
      return work({
        query: async (text: string, values: unknown[] = []) => {
          const result = (found: unknown[]) => ({ rows: found, rowCount: found.length }) as never;
          if (text === SET_TENANT_CONTEXT_SQL) {
            context = values[0];
            return result([]);
          }
          if (text === GET_INSPECTION_SQL) {
            const [tenantId, id, responsible] = values;
            return result(
              rows.filter(
                (row) =>
                  row.id === id && row.tenant_id === tenantId && row.tenant_id === context && row.deleted_at === null && (responsible === null || row.responsible_account_id === responsible),
              ),
            );
          }
          const counting = text === COUNT_INSPECTIONS_SQL;
          if (!counting && !/FROM vistoria\.inspections\s[\s\S]*ORDER BY created_at DESC, id DESC LIMIT/.test(text)) throw new Error("Consulta não prevista.");
          const [tenantId, responsible, status, , platePrefix, clientName, , limit, offset] = values as ListValues;
          const found = rows
            .filter((row) => row.tenant_id === tenantId && row.tenant_id === context && row.deleted_at === null)
            .filter((row) => responsible === null || row.responsible_account_id === responsible)
            .filter((row) => (status === null ? row.status !== "ARCHIVED" : row.status === status))
            .filter((row) => platePrefix === null || (row.plate?.startsWith(platePrefix) ?? false))
            .filter((row) => clientName === null || (row.client_name?.toLowerCase().includes(clientName.toLowerCase()) ?? false))
            .sort((a, b) => b.created_at.localeCompare(a.created_at));
          return result(counting ? [{ total: found.length }] : found.slice(offset, offset + limit));
        },
      } as DatabaseTransaction);
    },
    ping: async () => undefined,
    close: async () => undefined,
  } as Database;

  const app = await buildApp({
    config,
    database,
    sessions,
    principals,
    login,
    sessionIdentity: createSessionIdentityService({ db: identityDb, principals }),
    logDestination: { write: () => undefined },
  });
  const tenants = { X: fake.addTenant("active"), Y: fake.addTenant("active") };
  return {
    app,
    tenants,
    /** `failing`: o banco recusa toda transação (500). */
    state,
    /** Conta com os papéis indicados; entra na primeira empresa da lista. */
    person(email: string, roles: Partial<Record<keyof typeof tenants, TenantRole>>): string {
      const { id } = fake.addAccount();
      const names = Object.keys(roles) as Array<keyof typeof tenants>;
      for (const name of names) fake.addMembership(id, tenants[name], roles[name]!);
      members.set(email, { id, tenantId: tenants[names[0]!] });
      return id;
    },
    /** Vistoria gravada: a mais nova é a última adicionada. */
    add(tenant: keyof typeof tenants, responsible: string, fields: Partial<Row> = {}): Row {
      const at = new Date(Date.UTC(2026, 11, 1) + rows.length * 60_000).toISOString();
      const number = rows.filter((row) => row.tenant_id === tenants[tenant]).length + 1;
      const row: Row = {
        ...UNSET,
        id: randomUUID(),
        tenant_id: tenants[tenant],
        number,
        status: "DRAFT",
        responsible_account_id: responsible,
        created_by_account_id: responsible,
        row_version: 1,
        created_at: at,
        updated_at: at,
        ...fields,
      };
      rows.push(row);
      return row;
    },
  };
}
