import { createHash, randomUUID } from "node:crypto";
import { buildApp, type BuildAppOptions } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import type { Database, DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import type { LoginService } from "../../server/src/modules/auth/login/login-service.ts";
import type { PrincipalLoader, TenantRole } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionIdentityService } from "../../server/src/modules/auth/session/session-identity.ts";
import { createSessionService } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import {
  ACTIVE_TYPE_EXISTS_SQL,
  COUNT_INSPECTIONS_SQL,
  GET_INSPECTION_SQL,
  INSERT_CREATED_EVENT_SQL,
  INSERT_INSPECTION_EVENT_SQL,
  INSERT_INSPECTION_SQL,
  LOCK_INSPECTION_SQL,
  ARCHIVE_COMPLETED_INSPECTION_SQL,
  COMPLETE_INSPECTION_SQL,
  NEXT_NUMBER_SQL,
  UPDATE_INSPECTION_CONTENT_SQL,
} from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import {
  COUNT_ACTIVE_INSPECTION_TYPES_SQL,
  INSERT_INSPECTION_TYPE_SQL,
  INSPECTION_TYPE_REPOSITORY_SQL,
  UPDATE_INSPECTION_TYPE_SQL,
} from "../../server/src/modules/vistoria/inspection-types/inspection-type-repository.ts";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { INSERT_CHECKLIST_ITEM_SQL, LIST_CHECKLIST_ITEMS_SQL, UPDATE_CHECKLIST_ITEM_SQL } from "../../server/src/modules/vistoria/checklist/checklist-repository.ts";
import {
  COUNT_PHOTOS_SQL,
  GET_PHOTO_SQL,
  INSERT_PHOTO_SQL,
  LIST_PHOTOS_SQL,
  MARK_PHOTO_DELETED_SQL,
  MARK_PHOTO_PURGED_SQL,
  MARK_PHOTO_STORED_SQL,
} from "../../server/src/modules/vistoria/photos/photo-repository.ts";
import { GET_REPORT_INSPECTION_TYPE_SQL, GET_REPORT_TENANT_NAME_SQL, LIST_REPORT_PHOTOS_SQL } from "../../server/src/modules/vistoria/reports/report-repository.ts";
import { BRANDS_SQL, MONTHLY_COUNTS_SQL, STATUS_TOTALS_SQL } from "../../server/src/modules/vistoria/dashboard/dashboard-repository.ts";
import {
  GET_ASSESSMENT_SQL,
  GET_LAUDO_SQL,
  INSERT_ASSESSMENT_SQL,
  INSERT_LAUDO_EMISSION_SQL,
  INSERT_LAUDO_SQL,
  LAUDO_RECORDED_SQL,
  LOCK_LAUDO_EMISSION_SQL,
  READ_LAUDO_EMISSION_SQL,
  SETTLE_LAUDO_EMISSION_SQL,
  TRANSACTION_NOW_SQL,
  UPDATE_ASSESSMENT_SQL,
} from "../../server/src/modules/vistoria/laudos/laudo-repository.ts";
import { buildVerificationCode, formatLaudoNumber, laudoObjectKey } from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";
import { VERIFY_LAUDO_CODE_SQL } from "../../server/src/modules/laudo-verification/laudo-verification-repository.ts";
import { createFakeSessionDb } from "../server/support/fake-session-db.ts";
import { createMemoryPhotoStorage } from "./memory-photo-storage.ts";

/** Foto, como a tabela vistoria.inspection_photos (P1.6.7). */
export interface PhotoRow {
  id: string;
  tenant_id: string;
  inspection_id: string;
  category: string;
  object_key: string;
  mime_type: string;
  size_bytes: number;
  width: number;
  height: number;
  sha256: string;
  created_by_account_id: string;
  created_at: string;
  stored_at: string | null;
  deleted_at: string | null;
  deleted_by_account_id: string | null;
  purged_at: string | null;
}

/**
 * Servidor Torres REAL (`buildApp`: sessão, política, validação, serviço, repositório e formato da
 * resposta) sobre dados em memória. O "banco" só interpreta a listagem, o detalhe, a criação e a edição
 * de vistorias, o catálogo de tipos ativos, as respostas do checklist (P1.6.5) e os indicadores do Dashboard (P1.7.2),
 * pelos mesmos parâmetros das consultas.
 * Não há rollback nem trava reais. O SQL no PostgreSQL é provado em tests/server/inspections.integration.test.ts e
 * tests/server/checklist.integration.test.ts.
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
/** Colunas de conteúdo, na ordem dos parâmetros do INSERT ($4...) e do UPDATE ($5...). */
const CONTENT_COLUMNS = [
  "inspection_type_id", "inspection_date", "inspection_time", "location", "client_name", "client_document", "client_phone", "client_email",
  "plate", "chassis", "renavam", "brand", "model", "version", "color", "fuel", "manufacture_year", "model_year", "mileage", "situation",
];
const contentOf = (values: unknown[]) => {
  const content = Object.fromEntries(CONTENT_COLUMNS.map((column, index) => [column, values[index]]));
  // Como o tipo `time` do PostgreSQL devolve.
  const time = content.inspection_time;
  return { ...content, inspection_time: typeof time === "string" && time.length === 5 ? `${time}:00` : time };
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
/**
 * Parâmetros da listagem: empresa, responsável, status, placa exata, começo da placa, cliente, tipo; período (início e
 * fim, inclusivos) e pesquisa geral (texto e placa/chassi escapados, número exato) da P1.6.6.1; limite e deslocamento.
 */
type ListValues = [
  string, string | null, string | null, string | null, string | null, string | null, string | null,
  string | null, string | null, string | null, string | null, number | null, number, number,
];
/** Desfaz o escape de LIKE (\\, \%, \_) para comparar em memória. */
const unescapeLike = (value: string) => value.replace(/\\(.)/g, "$1");

export async function createInspectionsServer(
  origin: string,
  options: {
    reportOptions?: BuildAppOptions["reportOptions"];
    laudoOptions?: BuildAppOptions["laudoOptions"];
    bootstrapEnrollment?: BuildAppOptions["bootstrapEnrollment"];
  } = {},
) {
  const config = loadConfig({ NODE_ENV: "test", API_LOG_LEVEL: "info", AUTH_VISTORIA_ORIGINS: origin, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" });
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
  /** Respostas do checklist, como a tabela vistoria.inspection_checklist_items. */
  const checklist: Array<{ tenant_id: string; inspection_id: string; category: string; item_name: string; status: string; notes: string | null; row_version: number; updated_at: string; updated_by: string }> = [];
  const state = { failing: false };
  /** Fotos (todas as empresas) e o armazenamento em memória no lugar do R2. */
  const photos: PhotoRow[] = [];
  const photoStorage = createMemoryPhotoStorage();
  /** Como o gatilho do banco: só rascunho não excluído recebe, confirma ou exclui foto armazenada. */
  const draftOf = (tenantId: unknown, inspectionId: unknown) => {
    const inspection = rows.find((row) => row.id === inspectionId && row.tenant_id === tenantId && row.tenant_id === context());
    if (!inspection || inspection.status !== "DRAFT" || inspection.deleted_at !== null) throw new DatabaseQueryError("23514");
  };
  let currentContext: unknown = null;
  const context = () => currentContext;
  const activeTypes: Array<{ id: string; tenant_id: string; name: string; price: string; sort_order: number }> = [];
  /** Avaliação técnica e laudos (P1.6.10), como as tabelas vistoria.inspection_assessments e inspection_laudos. */
  const assessments: Array<{ tenant_id: string; inspection_id: string; opinion: string | null; technical_notes: string | null; row_version: number; updated_at: string }> = [];
  const emissions: Array<{ tenant_id: string; id: string; inspection_id: string; object_key: string; state: string }> = [];
  const laudos: Array<Record<string, unknown> & { tenant_id: string; inspection_id: string; id: string }> = [];
  /** Nome de exibição das empresas (tenancy.tenants.display_name), quando houver. */
  const tenantNames = new Map<string, string>();
  const logs: string[] = [];
  const addRow = (tenantId: string, responsible: string, fields: Partial<Row>): Row => {
    const at = new Date(Date.UTC(2026, 11, 1) + rows.length * 60_000).toISOString();
    const row: Row = {
      ...UNSET,
      id: randomUUID(),
      tenant_id: tenantId,
      number: rows.filter((existing) => existing.tenant_id === tenantId).length + 1,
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
  };
  const database = {
    // Fora de transação, só a validação pública do laudo (P1.7.4): igualdade exata do código, sem contexto de
    // empresa, como a função vistoria.verify_laudo_code (provada no PostgreSQL em laudo-verification-homologation).
    query: async (text: string, values: unknown[] = []) => {
      if (text !== VERIFY_LAUDO_CODE_SQL) throw new Error("Consulta fora de transação.");
      if (state.failing) throw new Error("banco indisponível");
      const found = laudos
        .filter((entry) => entry.verification_code === values[0])
        .flatMap((entry) => {
          const inspection = rows.find((row) => row.tenant_id === entry.tenant_id && row.id === entry.inspection_id && row.deleted_at === null);
          return inspection
            ? [{
                laudo_number: entry.laudo_number,
                issued_at: entry.issued_at,
                company_name: tenantNames.get(entry.tenant_id) ?? null,
                inspection_date: inspection.inspection_date ?? null,
                object_key: entry.object_key,
                size_bytes: entry.size_bytes,
                sha256: entry.sha256,
              }]
            : [];
        });
      return { rows: found, rowCount: found.length } as never;
    },
    transaction: async <T>(work: (tx: DatabaseTransaction) => Promise<T>) => {
      if (state.failing) throw new Error("banco indisponível");
      let context: unknown = null;
      currentContext = null;
      return work({
        query: async (text: string, values: unknown[] = []) => {
          const result = (found: unknown[]) => ({ rows: found, rowCount: found.length }) as never;
          if (text === SET_TENANT_CONTEXT_SQL) {
            context = values[0];
            currentContext = values[0];
            return result([]);
          }
          const visiblePhotos = () => photos.filter((photo) => photo.tenant_id === values[0] && photo.tenant_id === context);
          if (text === INSERT_PHOTO_SQL) {
            const [tenantId, id, inspectionId, category, objectKey, mimeType, size, width, height, sha256, account] = values as [string, string, string, string, string, string, number, number, number, string, string];
            if (tenantId !== context) throw new Error("Fora do contexto da empresa.");
            draftOf(tenantId, inspectionId);
            if (objectKey !== `tenants/${tenantId}/inspections/${inspectionId}/photos/${id}`) throw new DatabaseQueryError("23514");
            const photo: PhotoRow = {
              id, tenant_id: tenantId, inspection_id: inspectionId, category, object_key: objectKey, mime_type: mimeType, size_bytes: size, width, height, sha256,
              created_by_account_id: account, created_at: new Date().toISOString(), stored_at: null, deleted_at: null, deleted_by_account_id: null, purged_at: null,
            };
            photos.push(photo);
            return result([{ ...photo }]);
          }
          if (text === COUNT_PHOTOS_SQL) {
            const counts = new Map<string, number>();
            for (const photo of visiblePhotos().filter((photo) => photo.inspection_id === values[1] && photo.deleted_at === null)) {
              counts.set(photo.category, (counts.get(photo.category) ?? 0) + 1);
            }
            return result([...counts].map(([category, total]) => ({ category, total })));
          }
          if (text === MARK_PHOTO_STORED_SQL) {
            const photo = visiblePhotos().find((entry) => entry.id === values[1] && entry.inspection_id === values[2] && entry.stored_at === null && entry.deleted_at === null);
            if (!photo) return result([]);
            draftOf(photo.tenant_id, photo.inspection_id);
            photo.stored_at = new Date().toISOString();
            return result([{ ...photo }]);
          }
          // Relatório em PDF (P1.6.9): nome da empresa, nome do tipo (mesmo inativo) e fotos com a chave do objeto.
          if (text === GET_REPORT_TENANT_NAME_SQL) {
            return result(values[0] === context ? [{ display_name: tenantNames.get(values[0] as string) ?? null }] : []);
          }
          if (text === GET_REPORT_INSPECTION_TYPE_SQL) {
            const type = activeTypes.find((entry) => entry.tenant_id === values[0] && entry.tenant_id === context && entry.id === values[1]);
            return result(type ? [{ name: type.name }] : []);
          }
          if (text === LIST_REPORT_PHOTOS_SQL) {
            return result(visiblePhotos().filter((photo) => photo.inspection_id === values[1] && photo.stored_at !== null && photo.deleted_at === null).map((photo) => ({ ...photo })));
          }
          // Laudo e conclusão (P1.6.10), com as regras dos gatilhos do banco.
          const ownInspection = (tenantId: unknown, inspectionId: unknown) => rows.find((row) => row.id === inspectionId && row.tenant_id === tenantId && row.tenant_id === context);
          if (text === GET_ASSESSMENT_SQL) {
            return result(assessments.filter((entry) => entry.tenant_id === values[0] && entry.tenant_id === context && entry.inspection_id === values[1]).map((entry) => ({ ...entry })));
          }
          if (text === INSERT_ASSESSMENT_SQL || text === UPDATE_ASSESSMENT_SQL) {
            const [tenantId, inspectionId, opinion, notes, , version] = values as [string, string, string | null, string | null, string, number];
            const inspection = ownInspection(tenantId, inspectionId);
            if (!inspection || inspection.status !== "DRAFT" || inspection.deleted_at !== null) throw new DatabaseQueryError("23514");
            const found = assessments.find((entry) => entry.tenant_id === tenantId && entry.inspection_id === inspectionId);
            const updated_at = new Date().toISOString();
            if (text === INSERT_ASSESSMENT_SQL) {
              if (found) throw new DatabaseQueryError("23505");
              const entry = { tenant_id: tenantId, inspection_id: inspectionId, opinion, technical_notes: notes, row_version: 1, updated_at };
              assessments.push(entry);
              return result([{ ...entry }]);
            }
            if (!found || found.row_version !== version) return result([]);
            Object.assign(found, { opinion, technical_notes: notes, row_version: found.row_version + 1, updated_at });
            return result([{ ...found }]);
          }
          if (text === GET_LAUDO_SQL) {
            return result(laudos.filter((entry) => entry.tenant_id === values[0] && entry.tenant_id === context && entry.inspection_id === values[1]).map((entry) => ({ ...entry })));
          }
          if (text === INSERT_LAUDO_EMISSION_SQL) {
            const [tenantId, id, inspectionId, objectKey] = values as string[];
            emissions.push({ tenant_id: tenantId!, id: id!, inspection_id: inspectionId!, object_key: objectKey!, state: "pending" });
            return result([]);
          }
          if (text === LOCK_LAUDO_EMISSION_SQL || text === READ_LAUDO_EMISSION_SQL) {
            return result(emissions.filter((entry) => entry.tenant_id === values[0] && entry.id === values[1] && (text === READ_LAUDO_EMISSION_SQL || entry.state === "pending")).map((entry) => ({ ...entry })));
          }
          if (text === LAUDO_RECORDED_SQL) return result([{ found: laudos.some((entry) => entry.tenant_id === values[0] && (entry.id === values[1] || entry.object_key === values[2])) }]);
          if (text === SETTLE_LAUDO_EMISSION_SQL) {
            const emission = emissions.find((entry) => entry.tenant_id === values[0] && entry.id === values[1] && entry.state === "pending");
            if (!emission) return result([]);
            if ((values[2] === "confirmed") !== laudos.some((entry) => entry.id === emission.id)) throw new DatabaseQueryError("23514");
            emission.state = values[2] as string;
            return result([{ id: emission.id }]);
          }
          if (text === TRANSACTION_NOW_SQL) return result(ownInspection(values[0], values[1]) ? [{ now: new Date() }] : []);
          if (text === INSERT_LAUDO_SQL) {
            const [tenantId, id, inspectionId, number, code, digest, key, size, sha256, account] = values as [string, string, string, string, string, string, string, number, string, string];
            const inspection = ownInspection(tenantId, inspectionId);
            if (!inspection || inspection.status !== "DRAFT" || inspection.deleted_at !== null) throw new DatabaseQueryError("23514");
            if (!emissions.some((entry) => entry.tenant_id === tenantId && entry.id === id && entry.object_key === key && entry.state === "pending")) throw new DatabaseQueryError("23514");
            if (laudos.some((entry) => entry.tenant_id === tenantId && entry.inspection_id === inspectionId)) throw new DatabaseQueryError("23505");
            if (key !== `tenants/${tenantId}/inspections/${inspectionId}/laudos/${id}.pdf`) throw new DatabaseQueryError("23514");
            const entry = { tenant_id: tenantId, id, inspection_id: inspectionId, laudo_number: number, verification_code: code, content_digest: digest, object_key: key, size_bytes: size, sha256, issued_by_account_id: account, issued_at: new Date().toISOString() };
            laudos.push(entry);
            return result([{ ...entry }]);
          }
          if (text === COMPLETE_INSPECTION_SQL || text === ARCHIVE_COMPLETED_INSPECTION_SQL) {
            const [tenantId, id, version, responsible] = values;
            const row = ownInspection(tenantId, id);
            const from = text === COMPLETE_INSPECTION_SQL ? "DRAFT" : "COMPLETED";
            if (!row || row.row_version !== version || row.status !== from || row.deleted_at !== null || (responsible !== null && row.responsible_account_id !== responsible)) return result([]);
            if (text === COMPLETE_INSPECTION_SQL) {
              // Gatilho e CHECK: laudo na mesma transação, avaliação completa, ao menos uma foto e campos obrigatórios.
              const assessment = assessments.find((entry) => entry.tenant_id === tenantId && entry.inspection_id === id);
              const ready =
                laudos.some((entry) => entry.tenant_id === tenantId && entry.inspection_id === id) &&
                Boolean(assessment?.opinion) &&
                (assessment?.technical_notes ?? "").length >= 10 &&
                photos.some((photo) => photo.tenant_id === tenantId && photo.inspection_id === id && photo.stored_at !== null && photo.deleted_at === null) &&
                ["inspection_type_id", "inspection_date", "client_name", "plate", "chassis", "brand", "model", "situation"].every((column) => row[column] !== null && row[column] !== undefined);
              if (!ready) throw new DatabaseQueryError("23514");
              Object.assign(row, { status: "COMPLETED", row_version: Number(version) + 1 });
            } else {
              Object.assign(row, { status: "ARCHIVED", status_before_archive: "COMPLETED", row_version: Number(version) + 1 });
            }
            return result([{ ...row }]);
          }
          if (text === LIST_PHOTOS_SQL || text === GET_PHOTO_SQL) {
            const found = visiblePhotos().filter(
              (photo) => photo.inspection_id === values[1] && photo.stored_at !== null && photo.deleted_at === null && (text === LIST_PHOTOS_SQL || photo.id === values[2]),
            );
            return result(found.map((photo) => ({ ...photo })));
          }
          if (text === MARK_PHOTO_DELETED_SQL) {
            const photo = visiblePhotos().find((entry) => entry.inspection_id === values[1] && entry.id === values[2] && entry.deleted_at === null);
            if (!photo) return result([]);
            if (photo.stored_at !== null) draftOf(photo.tenant_id, photo.inspection_id);
            Object.assign(photo, { deleted_at: new Date().toISOString(), deleted_by_account_id: values[3] });
            return result([{ id: photo.id, object_key: photo.object_key }]);
          }
          if (text === MARK_PHOTO_PURGED_SQL) {
            const photo = visiblePhotos().find((entry) => entry.id === values[1] && entry.deleted_at !== null && entry.purged_at === null);
            if (!photo) return result([]);
            photo.purged_at = new Date().toISOString();
            return result([{ id: photo.id }]);
          }
          if (text === ACTIVE_TYPE_EXISTS_SQL) return result(values[0] === context && activeTypes.some((type) => type.tenant_id === values[0] && type.id === values[1]) ? [{}] : []);
          // Cadastro e edição do catálogo (P1.7.5), como a tabela: nome único por empresa sem diferenciar maiúsculas
          // (23505), edição só de tipo ativo da empresa do contexto. RLS, privilégios e corrida: PostgreSQL real em
          // inspection-type-writes-homologation.
          if (text === INSERT_INSPECTION_TYPE_SQL || text === UPDATE_INSPECTION_TYPE_SQL) {
            if (values[0] !== context) throw new Error("Fora do contexto da empresa.");
            const own = activeTypes.filter((type) => type.tenant_id === values[0]);
            const target = text === UPDATE_INSPECTION_TYPE_SQL ? own.find((type) => type.id === values[1]) : undefined;
            if (text === UPDATE_INSPECTION_TYPE_SQL && !target) return result([]);
            const name = (text === INSERT_INSPECTION_TYPE_SQL ? values[1] : (values[2] ?? target!.name)) as string;
            if (own.some((type) => type !== target && type.name.toLowerCase() === name.toLowerCase())) throw new DatabaseQueryError("23505");
            if (target) {
              target.name = name;
              target.price = (values[3] as string | null) ?? target.price;
              return result([target]);
            }
            const created = { id: randomUUID(), tenant_id: values[0] as string, name, price: values[2] as string, sort_order: 0 };
            activeTypes.push(created);
            return result([created]);
          }
          if (INSPECTION_TYPE_REPOSITORY_SQL.includes(text)) {
            const own = activeTypes.filter((type) => type.tenant_id === values[0] && type.tenant_id === context);
            return result(text === COUNT_ACTIVE_INSPECTION_TYPES_SQL ? [{ total: own.length }] : own.slice(Number(values[2]), Number(values[2]) + Number(values[1])));
          }
          if (text === NEXT_NUMBER_SQL) return result([{ last_number: rows.filter((row) => row.tenant_id === values[0]).length + 1 }]);
          if (text === INSERT_CREATED_EVENT_SQL || text === INSERT_INSPECTION_EVENT_SQL) return result([]);
          if (text === INSERT_INSPECTION_SQL) {
            const [tenantId, number, accountId, ...content] = values as [string, number, string, ...unknown[]];
            if (tenantId !== context) throw new Error("Fora do contexto da empresa.");
            return result([addRow(tenantId, accountId, { number, ...contentOf(content) })]);
          }
          if (text === UPDATE_INSPECTION_CONTENT_SQL) {
            const [tenantId, id, version, responsible, ...content] = values;
            const row = rows.find((existing) => existing.id === id && existing.tenant_id === tenantId && existing.tenant_id === context);
            if (!row || row.row_version !== version || row.status !== "DRAFT" || row.deleted_at !== null || (responsible !== null && row.responsible_account_id !== responsible)) return result([]);
            Object.assign(row, contentOf(content), { row_version: Number(version) + 1 });
            return result([{ ...row }]);
          }
          if (text === LIST_CHECKLIST_ITEMS_SQL) {
            return result(checklist.filter((item) => item.tenant_id === values[0] && item.tenant_id === context && item.inspection_id === values[1]));
          }
          if (text === INSERT_CHECKLIST_ITEM_SQL || text === UPDATE_CHECKLIST_ITEM_SQL) {
            const [tenantId, inspectionId, category, name, status, notes, account, version] = values as [string, string, string, string, string, string | null, string, number];
            const inspection = rows.find((row) => row.id === inspectionId && row.tenant_id === tenantId && row.tenant_id === context);
            // Como o gatilho do banco: só rascunho não excluído recebe respostas.
            if (!inspection || inspection.status !== "DRAFT" || inspection.deleted_at !== null) throw new DatabaseQueryError("23514");
            const found = checklist.find((item) => item.tenant_id === tenantId && item.inspection_id === inspectionId && item.category === category && item.item_name === name);
            const updated_at = new Date().toISOString();
            if (text === INSERT_CHECKLIST_ITEM_SQL) {
              if (found) throw new DatabaseQueryError("23505");
              const item = { tenant_id: tenantId, inspection_id: inspectionId, category, item_name: name, status, notes, row_version: 1, updated_at, updated_by: account };
              checklist.push(item);
              return result([{ ...item }]);
            }
            if (!found || found.row_version !== version) return result([]);
            Object.assign(found, { status, notes, row_version: found.row_version + 1, updated_at, updated_by: account });
            return result([{ ...found }]);
          }
          if (text === GET_INSPECTION_SQL || text === LOCK_INSPECTION_SQL) {
            const [tenantId, id, responsible] = values;
            return result(
              rows.filter(
                (row) =>
                  row.id === id && row.tenant_id === tenantId && row.tenant_id === context && row.deleted_at === null && (responsible === null || row.responsible_account_id === responsible),
              ),
            );
          }
          if (text === STATUS_TOTALS_SQL || text === MONTHLY_COUNTS_SQL || text === BRANDS_SQL) {
            // Dashboard (P1.7.1), com a mesma semântica do SQL (provada no PostgreSQL em dashboard-homologation):
            // empresa do contexto, sem excluídas e só do responsável ($2) quando houver, ANTES de agrupar.
            const [tenantId, responsible] = values as [string, string | null];
            const scoped = rows.filter(
              (row) => row.tenant_id === tenantId && row.tenant_id === context && row.deleted_at === null && (responsible === null || row.responsible_account_id === responsible),
            );
            if (text === STATUS_TOTALS_SQL) {
              const of = (status: string) => scoped.filter((row) => row.status === status).length;
              return result([{ total: scoped.length, draft: of("DRAFT"), completed: of("COMPLETED"), archived: of("ARCHIVED") }]);
            }
            if (text === MONTHLY_COUNTS_SQL) {
              const year = String(values[2]);
              const counts = new Map<number, number>();
              for (const row of scoped) {
                const date = row.inspection_date;
                if (typeof date === "string" && date.startsWith(`${year}-`)) counts.set(Number(date.slice(5, 7)), (counts.get(Number(date.slice(5, 7))) ?? 0) + 1);
              }
              return result([...counts].sort(([a], [b]) => a - b).map(([month, count]) => ({ month, count })));
            }
            const top = Number(values[2]);
            const labelOf = (brand: unknown) => (typeof brand === "string" ? brand.replace(/\s+/g, " ").trim() : "") || null;
            const groups = new Map<string, string[]>();
            for (const row of scoped) {
              const label = labelOf(row.brand);
              if (label !== null) groups.set(label.toLowerCase(), [...(groups.get(label.toLowerCase()) ?? []), label]);
            }
            const mode = (labels: string[]) => {
              const counts = new Map<string, number>();
              for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
              return [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0]![0];
            };
            const ranked = [...groups]
              .map(([key, labels]) => ({ key, label: mode(labels), count: labels.length }))
              .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
            const unknown = scoped.filter((row) => labelOf(row.brand) === null).length;
            return result([
              ...ranked.slice(0, top).map((group, index) => ({ kind: "brand", label: group.label, count: group.count, position: index + 1 })),
              { kind: "others", label: null, count: ranked.slice(top).reduce((sum, group) => sum + group.count, 0), position: null },
              { kind: "unknown", label: null, count: unknown, position: null },
              { kind: "total", label: null, count: scoped.length, position: null },
            ]);
          }
          const counting = text === COUNT_INSPECTIONS_SQL;
          const order = /FROM vistoria\.inspections\s[\s\S]*ORDER BY (created_at DESC, id DESC|number DESC|inspection_date DESC NULLS LAST, created_at DESC, id DESC) LIMIT/.exec(text)?.[1];
          if (!counting && !order) throw new Error("Consulta não prevista.");
          const [tenantId, responsible, status, plateExact, platePrefix, clientName, typeId, dateFrom, dateTo, search, searchCode, searchNumber, limit, offset] = values as ListValues;
          const contains = (value: unknown, term: string) => typeof value === "string" && value.toLowerCase().includes(unescapeLike(term).toLowerCase());
          const found = rows
            .filter((row) => row.tenant_id === tenantId && row.tenant_id === context && row.deleted_at === null)
            .filter((row) => responsible === null || row.responsible_account_id === responsible)
            .filter((row) => (status === null ? row.status !== "ARCHIVED" : row.status === status))
            .filter((row) => plateExact === null || row.plate === plateExact)
            .filter((row) => platePrefix === null || (row.plate?.startsWith(platePrefix) ?? false))
            .filter((row) => typeId === null || row.inspection_type_id === typeId)
            .filter((row) => clientName === null || (row.client_name?.toLowerCase().includes(clientName.toLowerCase()) ?? false))
            .filter((row) => dateFrom === null || (typeof row.inspection_date === "string" && row.inspection_date >= dateFrom))
            .filter((row) => dateTo === null || (typeof row.inspection_date === "string" && row.inspection_date <= dateTo))
            .filter(
              (row) =>
                search === null ||
                contains(row.client_name, search) ||
                contains(row.brand, search) ||
                contains(row.model, search) ||
                (searchCode !== null && (contains(row.plate, searchCode) || contains(row.chassis, searchCode))) ||
                (searchNumber !== null && row.number === searchNumber),
            )
            .sort((a, b) => {
              const byCreation = b.created_at.localeCompare(a.created_at);
              if (order?.startsWith("number")) return b.number - a.number;
              if (order?.startsWith("inspection_date")) {
                const [x, y] = [a.inspection_date, b.inspection_date] as Array<string | null>;
                if (x !== y) return x === null ? 1 : y === null ? -1 : y.localeCompare(x);
              }
              return byCreation;
            });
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
    logDestination: { write: (chunk) => void logs.push(chunk) },
    photoStorage,
    ...(options.reportOptions ? { reportOptions: options.reportOptions } : {}),
    ...(options.laudoOptions ? { laudoOptions: options.laudoOptions } : {}),
    ...(options.bootstrapEnrollment ? { bootstrapEnrollment: options.bootstrapEnrollment } : {}),
  });
  const tenants = { X: fake.addTenant("active"), Y: fake.addTenant("active") };
  return {
    app,
    tenants,
    /** Linhas do log do servidor. */
    logs,
    /** Tipo de vistoria ativo da empresa. */
    activeType(tenant: keyof typeof tenants, name = "Vistoria Cautelar"): string {
      const id = randomUUID();
      activeTypes.push({ id, tenant_id: tenants[tenant], name, price: "350.00", sort_order: activeTypes.length });
      return id;
    },
    /** Tipos ativos gravados da empresa (cópia), para conferir cadastro e edição (P1.7.5). */
    inspectionTypes(tenant: keyof typeof tenants): Array<{ id: string; name: string; price: string }> {
      return activeTypes.filter((type) => type.tenant_id === tenants[tenant]).map(({ id, name, price }) => ({ id, name, price }));
    },
    /** Avaliações técnicas e laudos emitidos (todas as empresas), P1.6.10. */
    assessments,
    laudos,
    /** Emissões de laudo (Bloco 4A), como vistoria.inspection_laudo_emissions. */
    laudoEmissions: emissions,
    /** Nome de exibição da empresa (aparece no relatório em PDF). */
    tenantName(tenant: keyof typeof tenants, name: string): void {
      tenantNames.set(tenants[tenant], name);
    },
    /** `failing`: o banco recusa toda transação (500). */
    state,
    /** Respostas gravadas do checklist (todas as empresas). */
    checklist,
    /** Fotos registradas (todas as empresas) e o armazenamento em memória (P1.6.7). */
    photos,
    photoStorage,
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
      return addRow(tenants[tenant], responsible, fields);
    },
    /**
     * Laudo emitido gravado direto (P1.7.4, validação pública): registro como a tabela e PDF no armazenamento em
     * memória, com tamanho e SHA-256 do arquivo. A emissão real pela tela é provada em torres-inspection-laudo.browser.
     */
    async issueLaudo(row: Row, pdf: Buffer, code = buildVerificationCode()): Promise<{ code: string; laudoNumber: string; key: string }> {
      const id = randomUUID();
      const key = laudoObjectKey(row.tenant_id, row.id, id);
      const sha256 = createHash("sha256").update(pdf).digest("hex");
      await photoStorage.put(key, pdf, "application/pdf", sha256);
      const laudoNumber = formatLaudoNumber(row.number, new Date());
      laudos.push({
        tenant_id: row.tenant_id, id, inspection_id: row.id, laudo_number: laudoNumber, verification_code: code, content_digest: "a".repeat(64),
        object_key: key, size_bytes: pdf.length, sha256, issued_by_account_id: row.responsible_account_id, issued_at: new Date().toISOString(),
      });
      return { code, laudoNumber, key };
    },
  };
}
