import { cn } from "@/shared/lib/utils";
import { PHOTO_STATE_LABELS } from "@/modules/torres-vistoria/draft/lib/local-photos";
import type { InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";

const TONES = {
  saving: "bg-card text-foreground",
  stored: "bg-card text-foreground",
  sending: "bg-card text-primary",
  confirmed: "bg-success text-white",
  failed: "bg-warning text-black",
  unprotected: "bg-destructive text-white",
} as const;

/**
 * Estado real da foto. A que veio do servidor está confirmada: nas grades basta o ✓, e o
 * selo só aparece com `showConfirmed` (foto aberta).
 */
export function PhotoSyncBadge({
  photo,
  className,
  showConfirmed = false,
}: {
  photo: InspectionPhoto | undefined;
  className?: string;
  showConfirmed?: boolean;
}) {
  if (!photo || (!photo.local && !showConfirmed)) return null;
  const state = photo.local?.state ?? "confirmed";
  return (
    <span
      role="status"
      className={cn(
        "block rounded-md border border-border px-1.5 py-0.5 text-center text-[10px] font-semibold leading-tight shadow-soft",
        TONES[state],
        className,
      )}
    >
      {PHOTO_STATE_LABELS[state]}
    </span>
  );
}
