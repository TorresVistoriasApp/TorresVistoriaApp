import { PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { cn } from "@/shared/lib/utils";

/** Símbolo “T” da marca Torres, comum aos dois produtos — sidebar recolhida. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <img
      src={PUBLIC_IMAGES.brand.symbol}
      alt="Torres Vistoria"
      draggable={false}
      decoding="async"
      width={100}
      height={100}
      className={cn("shrink-0 select-none object-contain", className)}
    />
  );
}
