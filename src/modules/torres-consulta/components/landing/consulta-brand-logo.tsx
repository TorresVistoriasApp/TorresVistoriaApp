import { PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { cn } from "@/shared/lib/utils";

interface ConsultaBrandLogoProps {
  className?: string;
  size?: "sm" | "md";
  showSubtitle?: boolean;
  /** Fundo escuro: versão laranja e branca. */
  onDark?: boolean;
}

const sizeStyles = {
  sm: { image: "h-8", sub: "text-[10px]" },
  md: { image: "h-9", sub: "text-[11px]" },
};

/** Logo da Torres Consulta. A da Torres Vistoria é `BrandLogo`. */
export function ConsultaBrandLogo({
  className,
  size = "md",
  showSubtitle = true,
  onDark = false,
}: ConsultaBrandLogoProps) {
  const s = sizeStyles[size];
  const { horizontal, horizontalOnDark } = PUBLIC_IMAGES.brand.consulta;

  return (
    <div className={cn("flex min-w-0 flex-col items-start gap-2", className)}>
      <img
        src={onDark ? horizontalOnDark : horizontal}
        alt="Torres Consulta"
        width={507}
        height={90}
        decoding="async"
        draggable={false}
        className={cn("w-auto max-w-full object-contain object-left", s.image)}
      />
      {showSubtitle && (
        <span
          className={cn(
            "font-medium tracking-wide",
            onDark ? "text-white/45" : "text-muted-foreground",
            s.sub,
          )}
        >
          Consulta veicular com confiança
        </span>
      )}
    </div>
  );
}
