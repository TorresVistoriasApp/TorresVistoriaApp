import { cn } from "@/shared/lib/utils";

interface PlateTagProps {
  plate: string;
  className?: string;
  size?: "sm" | "md" | "lg";
}

/** Placa do veículo no desenho Mercosul. Mostra o texto recebido, sem reformatar. */
export function PlateTag({ plate, className, size = "md" }: PlateTagProps) {
  return (
    <span className={cn("plate shrink-0", className)}>
      <span className={cn("plate-band", size === "sm" ? "h-1.5" : size === "md" ? "h-2.5" : "h-4")} aria-hidden />
      <span
        className={cn(
          "plate-code leading-none",
          size === "sm" && "px-1.5 py-1 text-[13px]",
          size === "md" && "px-2.5 py-1.5 text-lg",
          size === "lg" && "px-4 py-2.5 text-[1.75rem]",
        )}
      >
        {plate}
      </span>
    </span>
  );
}
