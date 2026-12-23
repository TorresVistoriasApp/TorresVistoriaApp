import { createHash } from "node:crypto";
import type { Database } from "../../infra/database/postgres.ts";
import { PhotoStorageError, type PhotoStorage } from "../../infra/storage/photo-storage.ts";
import { LAUDO_OBJECT_KEY_PATTERN, VERIFICATION_CODE_PATTERN } from "../vistoria/laudos/laudo-requirements.ts";
import { findLaudoByVerificationCode, type VerifiedLaudoRecord } from "./laudo-verification-repository.ts";

/**
 * Validação pública do laudo (P1.7.4), sem sessão nem empresa.
 *
 * 1. Código fora do formato do CHECK: `{ valid: false }`, sem consultar o banco.
 * 2. Busca pela função do banco (igualdade exata). Sem laudo: `{ valid: false }`, a MESMA resposta do item 1.
 * 3. Laudo encontrado: o PDF GRAVADO é lido do armazenamento privado e conferido (tamanho e SHA-256) contra o
 *    registro da emissão:
 *    - `OK`: arquivo lido e igual ao registro;
 *    - `FALHA`: arquivo lido, mas tamanho ou SHA-256 diferente (substituído ou adulterado);
 *    - `INDISPONIVEL`: sem armazenamento configurado, objeto ausente, erro ou prazo do armazenamento, chave fora do
 *      formato, ou leituras demais em andamento. Nunca vira `OK` nem `FALHA` por suposição.
 *
 * Proteção do processo: no máximo `maxConcurrent` leituras ao mesmo tempo e `maxQueued` esperando; além disso, a
 * conferência é `INDISPONIVEL` na hora. Prazo TOTAL (espera + leitura) de `timeoutMs`: vencido, a resposta sai como
 * `INDISPONIVEL`; a leitura já iniciada ocupa a vaga até terminar (a memória continua limitada), e a que ainda
 * esperava vaga desiste sem ler.
 *
 * A resposta só identifica o laudo: número, data da emissão, empresa, data da vistoria e integridade. Nunca cliente,
 * placa, chassi, responsável, ids internos, chave do objeto, SHA-256 ou digest. Logs: só códigos fixos; nunca o
 * código de verificação, a chave do objeto ou o conteúdo.
 */

export type LaudoIntegrity = "OK" | "FALHA" | "INDISPONIVEL";
export const LAUDO_INTEGRITY_STATES: readonly LaudoIntegrity[] = Object.freeze(["OK", "FALHA", "INDISPONIVEL"]);

export interface LaudoNotFound {
  valid: false;
}

export interface LaudoFound {
  valid: true;
  laudoNumber: string;
  issuedAt: string;
  companyName: string | null;
  inspectionDate: string | null;
  integrity: LaudoIntegrity;
}

export type LaudoVerification = LaudoNotFound | LaudoFound;

export interface LaudoVerificationService {
  verify(code: string): Promise<LaudoVerification>;
}

export interface LaudoVerificationLogger {
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface LaudoVerificationLimits {
  maxConcurrent: number;
  maxQueued: number;
  timeoutMs: number;
}

export const LAUDO_VERIFICATION_LIMITS: Readonly<LaudoVerificationLimits> = Object.freeze({ maxConcurrent: 2, maxQueued: 6, timeoutMs: 10_000 });

export interface LaudoVerificationServiceOptions {
  db: Pick<Database, "query">;
  /** `null` sem armazenamento configurado: laudos encontrados saem com integridade `INDISPONIVEL`. */
  storage: PhotoStorage | null;
  logger?: LaudoVerificationLogger;
  limits?: Partial<LaudoVerificationLimits>;
}

const NOT_FOUND: LaudoNotFound = Object.freeze({ valid: false as const });

/** Prazo vencido: quem ainda espera vaga desiste (`onAbandon`) e quem já lê termina sem mudar a resposta. */
interface AbandonSignal {
  abandoned: boolean;
  onAbandon?: () => void;
}

/**
 * Vagas de leitura: `enter` resolve `true` com a vaga, `false` se a fila está cheia ou se a espera foi abandonada.
 * Quem desiste sai da contagem da fila na hora e é pulado quando uma vaga se abre (nunca recebe vaga sem uso).
 */
function createReadSlots(maxConcurrent: number, maxQueued: number) {
  let active = 0;
  const waiting: Array<{ grant: () => void; abandoned: boolean }> = [];
  return {
    enter(signal: AbandonSignal): Promise<boolean> {
      if (active < maxConcurrent) {
        active += 1;
        return Promise.resolve(true);
      }
      if (waiting.filter((entry) => !entry.abandoned).length >= maxQueued) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const entry = { abandoned: false, grant: () => resolve(true) };
        waiting.push(entry);
        signal.onAbandon = () => {
          entry.abandoned = true;
          resolve(false);
        };
      });
    },
    leave(): void {
      let next = waiting.shift();
      while (next?.abandoned) next = waiting.shift();
      if (next) next.grant();
      else active -= 1;
    },
  };
}

export function createLaudoVerificationService(options: LaudoVerificationServiceOptions): LaudoVerificationService {
  const { db, storage } = options;
  const logger = options.logger ?? { warn: () => undefined, error: () => undefined };
  const limits = { ...LAUDO_VERIFICATION_LIMITS, ...options.limits };
  const slots = createReadSlots(limits.maxConcurrent, limits.maxQueued);

  async function readAndCompare(store: PhotoStorage, record: VerifiedLaudoRecord, signal: AbandonSignal): Promise<LaudoIntegrity> {
    if (!(await slots.enter(signal))) {
      if (!signal.abandoned) logger.warn({ code: "LAUDO_CHECK_BUSY" }, "leituras demais em andamento; integridade não conferida");
      return "INDISPONIVEL";
    }
    try {
      if (signal.abandoned) return "INDISPONIVEL";
      let pdf: Buffer;
      try {
        pdf = await store.get(record.objectKey);
      } catch (error) {
        const storageCode = error instanceof PhotoStorageError ? error.code : "unexpected";
        logger.warn({ code: "LAUDO_CHECK_READ_FAILED", storage: storageCode }, "PDF do laudo não lido; integridade não conferida");
        return "INDISPONIVEL";
      }
      const matches = pdf.length === record.sizeBytes && createHash("sha256").update(pdf).digest("hex") === record.sha256;
      if (!matches) logger.error({ code: "LAUDO_CHECK_MISMATCH", laudoNumber: record.laudoNumber }, "PDF do laudo diferente do registrado na emissão");
      return matches ? "OK" : "FALHA";
    } finally {
      slots.leave();
    }
  }

  async function integrityOf(record: VerifiedLaudoRecord): Promise<LaudoIntegrity> {
    if (!storage) return "INDISPONIVEL";
    if (!LAUDO_OBJECT_KEY_PATTERN.test(record.objectKey)) {
      logger.error({ code: "LAUDO_CHECK_INVALID_KEY" }, "chave do PDF do laudo fora do formato; integridade não conferida");
      return "INDISPONIVEL";
    }
    const signal: AbandonSignal = { abandoned: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<LaudoIntegrity>((resolve) => {
      timer = setTimeout(() => {
        signal.abandoned = true;
        signal.onAbandon?.();
        logger.warn({ code: "LAUDO_CHECK_TIMEOUT" }, "conferência do PDF do laudo excedeu o prazo");
        resolve("INDISPONIVEL");
      }, limits.timeoutMs);
    });
    try {
      return await Promise.race([readAndCompare(storage, record, signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async verify(code) {
      if (typeof code !== "string" || !VERIFICATION_CODE_PATTERN.test(code)) return NOT_FOUND;
      const record = await findLaudoByVerificationCode(db, code);
      if (!record) return NOT_FOUND;
      return {
        valid: true,
        laudoNumber: record.laudoNumber,
        issuedAt: record.issuedAt,
        companyName: record.companyName,
        inspectionDate: record.inspectionDate,
        integrity: await integrityOf(record),
      };
    },
  };
}
