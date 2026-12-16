import type { StorageContext } from "@/shared/lib/session-storage";

/** Prazo de validade de um rascunho de vistoria. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** Intervalo de salvamento silencioso quando há alterações pendentes. */
export const AUTO_SAVE_INTERVAL_MS = 30_000;

/** Debounce após alteração de campo antes de persistir. */
export const AUTO_SAVE_DEBOUNCE_MS = 800;

const OFFLINE_DB = "torres-vistoria-offline";
const ACTIVE_DRAFT = "torres:active-draft-id";
const ACTIVE_DRAFT_SERVICE = "torres_active_draft_service_id";

/**
 * QUARENTENA: espaço usado antes da identificação por conta. Os registros não têm
 * dono confiável, então nenhuma conta os lê, envia, altera ou apaga. Só
 * diagnóstico ou uma futura recuperação assistida podem abri-los
 * (docs/frontend-local-data-logout.md).
 */
export const QUARANTINED_LEGACY_STORAGE = {
  indexedDb: OFFLINE_DB,
  localStorageKeys: [ACTIVE_DRAFT, ACTIVE_DRAFT_SERVICE],
} as const;

/** Nomes no espaço do contexto (provedor e conta). */
export const offlineDbName = (context: StorageContext) => context.name(OFFLINE_DB);
export const OFFLINE_DB_VERSION = 1;

export const OFFLINE_STORES = {
  inspectionUpdates: "pending_inspection_updates",
  photoUploads: "pending_photo_uploads",
  formSnapshots: "local_form_snapshots",
} as const;

export const activeDraftStorageKey = (context: StorageContext) => context.name(ACTIVE_DRAFT);

/** Chave para persistir o serviço selecionado junto ao draft ativo. */
export const activeDraftServiceKey = (context: StorageContext) => context.name(ACTIVE_DRAFT_SERVICE);
