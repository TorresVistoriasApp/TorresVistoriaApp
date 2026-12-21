import { runPhotoSend } from "@/modules/torres-vistoria/domain/photos/upload-queue";
import { isPhotoPending, offlineStoreFor, type PendingPhotoUpload } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { registerSessionMemory } from "@/shared/lib/session-memory";
import type { StorageContext } from "@/shared/lib/session-storage";
import { withDeadline } from "@/shared/lib/with-deadline";

/**
 * Caixa de saída das fotos: captura → disco → envio → confirmação → limpeza.
 *
 * - Nada vai para a rede antes de o IndexedDB confirmar a gravação.
 * - Nenhuma falha apaga a foto: só o usuário, ou o prazo depois da confirmação.
 * - Não conhece provedor: quem envia entrega um `PhotoBackend`.
 */
export interface PhotoBackend<Row = unknown> {
  /** Só resolve com a foto confirmada no servidor. Repetir com o mesmo `photoId` não duplica. */
  send(photo: PendingPhotoUpload, signal: AbortSignal): Promise<Row>;
  /** Um envio anterior já foi concluído (registro E arquivo)? `null`: não. Lança sem resposta do servidor. */
  reconcile(photo: PendingPhotoUpload): Promise<Row | null>;
  /** Apaga no servidor o que um envio desta foto possa ter deixado. */
  discard(photo: PendingPhotoUpload): Promise<void>;
}

/** O original de uma foto confirmada ainda fica este tempo no aparelho. */
export const CONFIRMED_RETENTION_MS = 24 * 60 * 60 * 1000;
/** IndexedDB pode travar sem erro. Vale para leituras; numa gravação só avisa que está demorando. */
const DISK_TIMEOUT_MS = 10_000;
/**
 * Último recurso: maior que a soma dos prazos do preparo e do envio. Nenhuma foto, trave onde
 * travar, segura a vez das outras para sempre.
 */
const SEND_TIMEOUT_MS = 5 * 60_000;
const SEND_TIMEOUT_MESSAGE = "O envio não respondeu a tempo. A foto continua guardada e será enviada de novo.";
const DISCARD_TIMEOUT_MS = 60_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;

/** Espera antes de repetir sozinho: 30 s, 1 min, 2 min… até 15 min. */
export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

function isDue({ attempts = 0, lastAttemptAt }: PendingPhotoUpload, now: number): boolean {
  const last = Date.parse(lastAttemptAt ?? "");
  // Data ilegível, ou no futuro (relógio do aparelho mudou): não esperar.
  return !Number.isFinite(last) || last > now || now - last >= retryDelayMs(attempts);
}

// ─── Avisos para a interface ─────────────────────────────────────────────────

export interface PhotoChange {
  /** Ausente: a leitura do aparelho, que demorava, terminou. Vale para todas as vistorias. */
  inspectionId?: string;
  /**
   * Como uma foto ficou, para a tela mostrar já: a gravação ocupa o disco, e uma leitura feita
   * agora só responderia depois dela.
   */
  local?: LocalPhoto;
  /** Foto retirada do aparelho. */
  removedId?: string;
  /** Fotos que só existem na memória desta página, em qualquer vistoria. */
  inMemory?: number;
  /** Registro do servidor, quando a mudança é a confirmação do envio. */
  confirmed?: unknown;
}
const listeners = new Set<(change: PhotoChange) => void>();
export function onPhotoChange(listener: (change: PhotoChange) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
const notify = (change: PhotoChange) => listeners.forEach((listener) => listener(change));

// ─── Captura ─────────────────────────────────────────────────────────────────

/**
 * Fotos que o disco ainda não confirmou (`saving`) ou recusou (`unprotected`): só existem na
 * memória desta página. Nunca são enviadas nem dadas como salvas. Quem decide é o resultado da
 * gravação, não o tempo de espera: ela sai daqui quando o disco confirma, mesmo que demore.
 */
interface MemoryPhoto {
  context: StorageContext;
  photo: PendingPhotoUpload;
  state: "saving" | "unprotected";
}
const inMemory = new Map<string, MemoryPhoto>();
/** Removidas pelo usuário com a gravação em andamento: se ela concluir, o registro é apagado. */
const droppedWhileSaving = new Set<string>();
registerSessionMemory(() => inMemory.clear());

const memoryOf = (context: StorageContext) =>
  [...inMemory.values()].filter((item) => item.context.accountId === context.accountId && item.context.tenantId === context.tenantId);

/** Fotos que se perdem se esta página fechar agora. */
export const countPhotosInMemory = (context: StorageContext): number => memoryOf(context).length;

export type CapturedPhoto = Omit<PendingPhotoUpload, "id" | "photoId" | "accountId" | "createdAt" | "state" | "attempts" | "fileName" | "mimeType" | "blob"> & { file: File };

/** `crypto.randomUUID` não existe em Safari antigo nem fora de HTTPS: a foto não pode depender dele. */
function newPhotoId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** Grava no disco. Sem espaço, abre mão antes das cópias que o servidor já confirmou. */
async function store(context: StorageContext, photo: PendingPhotoUpload): Promise<void> {
  const disk = offlineStoreFor(context);
  try {
    await disk.queuePhotoUpload(photo);
  } catch (error) {
    if ((error as Error | null)?.name !== "QuotaExceededError") throw error;
    await disk.purgeConfirmedPhotos(new Date());
    await disk.queuePhotoUpload(photo);
  }
}

/** Resolve com o resultado EFETIVO da gravação. `false`: o disco recusou, e a foto só existe na memória. */
async function save(context: StorageContext, photo: PendingPhotoUpload): Promise<boolean> {
  const item: MemoryPhoto = { context, photo: { ...photo, lastError: null }, state: "saving" };
  inMemory.set(photo.id, item);
  const show = (local: LocalPhoto) => notify({ inspectionId: photo.inspectionId, local, inMemory: countPhotosInMemory(context) });
  show(item);
  let failure: string | null = null;
  try {
    if (photo.blob.size === 0) throw new Error("A câmera entregou um arquivo vazio.");
    await store(context, item.photo);
  } catch (error) {
    failure = describeDiskError(error);
  }
  const dropped = droppedWhileSaving.delete(photo.id);
  // Ausente: o usuário a removeu, ou a sessão acabou. O resultado não pode trazê-la de volta.
  const present = inMemory.get(photo.id) === item;
  if (present && failure === null) {
    // Só aqui, com a gravação confirmada, a cópia da memória é dispensada.
    inMemory.delete(photo.id);
    show({ photo: item.photo, state: "stored" });
  } else if (present) {
    const refused: MemoryPhoto = { ...item, photo: { ...photo, lastError: failure }, state: "unprotected" };
    inMemory.set(photo.id, refused);
    show(refused);
  } else {
    if (dropped && failure === null) await offlineStoreFor(context).removePhotoUpload(photo.id).catch(() => undefined);
    notify({ inspectionId: photo.inspectionId, removedId: photo.id, inMemory: countPhotosInMemory(context) });
  }
  return failure === null || !present;
}

function describeDiskError(error: unknown): string {
  const { name, message } = error as { name?: string; message?: string };
  if (name === "QuotaExceededError") return "Sem espaço neste aparelho.";
  return message || "O aparelho recusou a gravação.";
}

/**
 * Guarda a foto recém-capturada, com o arquivo original, antes de qualquer outra coisa.
 * `onSlow`: a gravação passou do normal, mas continua; o resultado ainda virá.
 */
export async function capturePhoto(
  context: StorageContext,
  { file, ...input }: CapturedPhoto,
  { onSlow }: { onSlow?: () => void } = {},
): Promise<{ id: string; saved: boolean }> {
  const id = newPhotoId();
  const createdAt = new Date().toISOString();
  const slow = onSlow && setTimeout(onSlow, DISK_TIMEOUT_MS);
  const saved = await save(context, {
    ...input,
    id,
    photoId: id,
    accountId: context.accountId,
    fileName: file.name || `${id}.jpg`,
    mimeType: file.type || "image/jpeg",
    blob: file,
    createdAt,
    state: "stored",
    attempts: 0,
  });
  clearTimeout(slow);
  return { id, saved };
}

/** Nova tentativa de guardar uma foto que o disco recusou. `false`: continua só na memória. */
export async function protectAgain(id: string): Promise<boolean> {
  const item = inMemory.get(id);
  // Com a gravação em andamento não há o que repetir: o resultado dela é que vale.
  return item?.state !== "unprotected" || save(item.context, item.photo);
}

// ─── Leitura ─────────────────────────────────────────────────────────────────

export type LocalPhotoState = "saving" | "stored" | "sending" | "confirmed" | "failed" | "unprotected";
export interface LocalPhoto {
  photo: PendingPhotoUpload;
  state: LocalPhotoState;
}

/** Envios em andamento NESTA página: recarregada, nenhum está. */
const sending = new Map<string, AbortController>();

function stateOf(photo: PendingPhotoUpload): LocalPhotoState {
  if (photo.state === "confirmed") return "confirmed";
  if (sending.has(photo.id)) return "sending";
  return photo.state === "failed" ? "failed" : "stored";
}

/**
 * Resultado da leitura do aparelho. `waiting` não é falha: o disco está ocupado (em geral com uma
 * gravação) e a resposta ainda virá. `failed`: ele recusou. Nos dois, pode haver fotos guardadas
 * que não aparecem.
 */
export type DiskReading = "ok" | "waiting" | "failed";

export interface LocalPhotosReport {
  photos: LocalPhoto[];
  disk: DiskReading;
  /** Fotos que só existem na memória desta página, em qualquer vistoria: fechá-la as perde. */
  inMemory: number;
}

/** Lê sem abandonar a leitura que demora: quando ela responder, a tela é avisada. */
async function readDisk(context: StorageContext): Promise<{ rows: PendingPhotoUpload[]; disk: DiskReading }> {
  let late = false;
  const reading = offlineStoreFor(context).listPhotoUploads().then(
    (rows) => ({ rows, disk: "ok" as const }),
    () => ({ rows: [], disk: "failed" as const }),
  );
  void reading.then(() => {
    if (late && context.isCurrent()) notify({});
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting = new Promise<{ rows: PendingPhotoUpload[]; disk: DiskReading }>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve({ rows: [], disk: "waiting" });
    }, DISK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([reading, waiting]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fotos no aparelho, só da conta e da empresa dadas, na ordem da captura. Sem `inspectionId`:
 * de todas as vistorias, inclusive as que já não existem no servidor.
 */
export async function listLocalPhotos(
  context: StorageContext,
  { inspectionId, tenantId, userId }: { inspectionId?: string; tenantId: string; userId: string },
): Promise<LocalPhotosReport> {
  const mine = (photo: PendingPhotoUpload) =>
    (inspectionId === undefined || photo.inspectionId === inspectionId) &&
    photo.tenantId === tenantId &&
    (photo.accountId ?? userId) === userId &&
    (photo.uploadedBy ?? userId) === userId &&
    !photo.removedAt;
  const { rows: stored, disk } = await readDisk(context);
  const saved = new Set(stored.map(({ id }) => id));
  const photos: LocalPhoto[] = [
    ...stored.filter(mine).map((photo) => ({ photo, state: stateOf(photo) })),
    // Já está no disco, e só o aviso de conclusão não chegou: vale a do disco.
    ...memoryOf(context).filter(({ photo }) => mine(photo) && !saved.has(photo.id)).map(({ photo, state }) => ({ photo, state })),
  ];
  return { photos: photos.sort((a, b) => (a.photo.createdAt ?? "").localeCompare(b.photo.createdAt ?? "")), disk, inMemory: countPhotosInMemory(context) };
}

const readStored = async (context: StorageContext) =>
  typeof indexedDB === "undefined" ? [] : withDeadline(DISK_TIMEOUT_MS, () => offlineStoreFor(context).listPhotoUploads());

/** Fotos ainda por enviar, por vistoria. Lança se não der para saber. */
export async function pendingPhotosByInspection(context: StorageContext): Promise<Map<string, number>> {
  const pending = new Map((await readStored(context)).filter((photo) => isPhotoPending(photo) && !photo.removedAt).map((photo) => [photo.id, photo.inspectionId]));
  for (const { photo } of memoryOf(context)) pending.set(photo.id, photo.inspectionId);
  const counts = new Map<string, number>();
  for (const inspectionId of pending.values()) counts.set(inspectionId, (counts.get(inspectionId) ?? 0) + 1);
  return counts;
}

/**
 * Vistorias com QUALQUER foto neste aparelho: na memória, por enviar, em envio, confirmada ou em
 * remoção. Confirmar um envio não autoriza apagar a vistoria. Lança se não der para saber.
 */
export async function inspectionsWithLocalPhotos(context: StorageContext): Promise<Set<string>> {
  const stored = await readStored(context);
  return new Set([...stored, ...memoryOf(context).map(({ photo }) => photo)].map(({ inspectionId }) => inspectionId));
}

/** Excluir a vistoria deixaria as fotos pendentes sem destino: lança se houver alguma, ou se não der para saber. */
export async function assertNoPendingPhotos(context: StorageContext, inspectionId: string): Promise<void> {
  const count = (await pendingPhotosByInspection(context)).get(inspectionId) ?? 0;
  if (count === 0) return;
  throw new Error(
    `Esta vistoria tem ${count === 1 ? "1 foto ainda não enviada" : `${count} fotos ainda não enviadas`} neste aparelho. Em “Fotos no aparelho”, no topo da tela, envie-as, ou salve o arquivo e remova-as, antes de excluir.`,
  );
}

// ─── Envio ───────────────────────────────────────────────────────────────────

type SendResult = "confirmed" | "failed" | "skipped";
const queued = new Set<string>();

/** Envia uma foto já guardada. Chamadas repetidas para a mesma foto não se somam. */
export async function sendPhoto(context: StorageContext, id: string, backend: PhotoBackend, { steal = false } = {}): Promise<SendResult> {
  if (queued.has(id)) return "skipped";
  queued.add(id);
  try {
    return await runPhotoSend(() => sendNow(context, id, backend, steal));
  } finally {
    queued.delete(id);
  }
}

async function sendNow(context: StorageContext, id: string, backend: PhotoBackend, steal: boolean): Promise<SendResult> {
  const store = offlineStoreFor(context);
  const claimed = await store.tryClaimPhotoUpload(id, new Date(), { steal });
  if (!claimed) return "skipped";
  const { inspectionId } = claimed;
  const cancel = new AbortController();
  sending.set(id, cancel);
  notify({ inspectionId });
  try {
    const row = await withDeadline(
      SEND_TIMEOUT_MS,
      async () => {
        // Houve um envio antes: a foto pode já estar lá, e só a resposta se perdeu.
        const uploaded = (claimed.attempts ?? 0) > 1 ? await backend.reconcile(claimed) : null;
        return uploaded ?? backend.send(claimed, cancel.signal);
      },
      SEND_TIMEOUT_MESSAGE,
    );
    const photo = await store.confirmPhotoUpload(id);
    if (photo?.removedAt) await discardPhoto(context, photo, backend);
    sending.delete(id);
    notify({ inspectionId, ...(photo && !photo.removedAt ? { confirmed: row } : {}) });
    return "confirmed";
  } catch (error) {
    // Sessão trocada no meio não é falha da foto: ela só volta a esperar.
    if (!context.isCurrent()) await store.releasePhotoUploadClaim(id);
    else {
      const photo = await store.failPhotoUpload(id, error instanceof Error ? error.message : String(error));
      if (photo?.removedAt) await discardPhoto(context, photo, backend).catch(() => undefined);
    }
    return "failed";
  } finally {
    // O que ainda estiver rodando (prazo vencido) não começa mais nenhuma etapa.
    cancel.abort();
    if (sending.delete(id)) notify({ inspectionId });
  }
}

/**
 * Confere no servidor, pelo UUID, as fotos que já tiveram algum envio, sem reenviar nada. As que
 * estão lá por completo deixam de ser pendentes. Sem resposta, tudo fica como está.
 */
export async function reconcilePhotos(context: StorageContext, backend: Pick<PhotoBackend, "reconcile">, inspectionId?: string): Promise<void> {
  const store = offlineStoreFor(context);
  const attempted = (await readStored(context)).filter(
    (photo) => photo.state !== "confirmed" && !photo.removedAt && photo.photoId && photo.attempts && !queued.has(photo.id) && (inspectionId === undefined || photo.inspectionId === inspectionId),
  );
  await Promise.all(
    attempted.map(async (photo) => {
      const row = await backend.reconcile(photo).catch(() => null);
      if (row === null || !context.isCurrent()) return;
      const confirmed = await store.confirmPhotoUpload(photo.id);
      notify({ inspectionId: photo.inspectionId, ...(confirmed && !confirmed.removedAt ? { confirmed: row } : {}) });
    }),
  );
}

/** Apaga no servidor e, só depois, a marca neste aparelho. */
async function discardPhoto(context: StorageContext, photo: PendingPhotoUpload, backend: PhotoBackend): Promise<void> {
  await withDeadline(DISCARD_TIMEOUT_MS, () => backend.discard(photo), "A remoção no servidor não respondeu a tempo.");
  await offlineStoreFor(context).removePhotoUpload(photo.id);
}

/**
 * Trata tudo o que está pendente: remoções, envios e a limpeza das confirmadas antigas.
 * Uma falha não interrompe as outras. `force`: ignora a espera entre tentativas.
 */
export async function flushPhotos(context: StorageContext, backend: PhotoBackend, { force = false, now = new Date() } = {}): Promise<{ synced: number; failed: number }> {
  const store = offlineStoreFor(context);
  await store.purgeConfirmedPhotos(new Date(now.getTime() - CONFIRMED_RETENTION_MS));
  const photos = (await store.listPhotoUploads()).filter((photo) => isPhotoPending(photo) && !queued.has(photo.id) && (force || isDue(photo, now.getTime())));
  photos.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const results = await Promise.all(
    photos.map(async (photo): Promise<SendResult> => {
      if (!context.isCurrent()) return "skipped";
      try {
        if (!photo.removedAt) return await sendPhoto(context, photo.id, backend);
        await discardPhoto(context, photo, backend);
        return "confirmed";
      } catch {
        return "failed";
      }
    }),
  );
  const count = (wanted: SendResult) => results.filter((result) => result === wanted).length;
  return { synced: count("confirmed"), failed: count("failed") };
}

/** Remove SÓ esta foto do aparelho e, se algum envio dela começou, também do servidor. */
export async function removeLocalPhoto(context: StorageContext, photo: Pick<PendingPhotoUpload, "id" | "inspectionId">, backend: PhotoBackend): Promise<void> {
  const item = inMemory.get(photo.id);
  if (item) {
    inMemory.delete(photo.id);
    if (item.state === "saving") droppedWhileSaving.add(photo.id);
  }
  let removed: PendingPhotoUpload | null = null;
  try {
    // Gravação em andamento: ela mesma apaga o registro ao concluir. Esperar o disco travaria a tela.
    if (item?.state !== "saving") removed = await offlineStoreFor(context).requestPhotoRemoval(photo.id);
  } catch (error) {
    // Foto que o disco recusou não está nele: a falha do disco não impede descartá-la.
    if (!item) throw error;
  }
  notify({ inspectionId: photo.inspectionId, removedId: photo.id, inMemory: countPhotosInMemory(context) });
  // Em envio agora: não começa etapa nova, e quem envia vê a marca e descarta ao terminar.
  sending.get(photo.id)?.abort();
  if (removed && !sending.has(photo.id)) await discardPhoto(context, removed, backend).catch(() => undefined);
}
