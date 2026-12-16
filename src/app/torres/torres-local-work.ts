import type { TorresLocalWork } from "@/app/torres/torres-local-data";
import { retentionOf } from "@/modules/torres-vistoria/draft/lib/local-retention";

/** Textos e regras do trabalho guardado no aparelho, sem React. */

const plural = (count: number, one: string, many: string) => (count === 0 ? [] : [`${count} ${count === 1 ? one : many}`]);

/** "2 vistorias alteradas, 1 foto e 1 rascunho". */
export function describeWork({ updates, photos, drafts }: Pick<TorresLocalWork, "updates" | "photos" | "drafts">): string {
  const parts = [...plural(updates, "vistoria alterada", "vistorias alteradas"), ...plural(photos, "foto", "fotos"), ...plural(drafts, "rascunho", "rascunhos")];
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} e ${parts.at(-1)}`;
}

/** Só o que está a vencer ou vencido. Nada aqui apaga sem o usuário confirmar. */
export function workNeedingAttention(work: readonly TorresLocalWork[], now: Date = new Date()) {
  return work.flatMap((item) => {
    const { status, lastActivityAt, deadline } = retentionOf(item.lastActivityAt, now);
    return (status === "expiring" || status === "overdue") && lastActivityAt && deadline ? [{ item, status, lastActivityAt, deadline }] : [];
  });
}
