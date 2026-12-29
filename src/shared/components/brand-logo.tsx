import { PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { BrandMark } from "@/shared/components/brand-mark";
import { cn } from "@/shared/lib/utils";

interface BrandLogoProps {
  className?: string;
  showTagline?: boolean;
  align?: "left" | "center";
  size?: "sm" | "md" | "lg" | "xl";
  /** `mark` exibe apenas o símbolo (sidebar recolhida). */
  variant?: "full" | "mark";
  /** Fundo escuro: versão laranja e branca. */
  onDark?: boolean;
}

const sizeStyles = {
  sm: { image: "h-10", tagline: "text-xs" },
  md: { image: "h-10 sm:h-12", tagline: "text-sm" },
  lg: { image: "h-14 sm:h-16", tagline: "text-sm" },
  xl: {
    image: "h-[4.25rem] sm:h-24 lg:h-28 xl:h-32",
    tagline: "text-base font-semibold tracking-wide sm:text-lg",
  },
};

const markSizeStyles = {
  sm: "h-10 w-10",
  md: "h-14 w-14",
  lg: "h-16 w-16",
  xl: "h-20 w-20",
};

/** Logo da Torres Vistoria. A da Torres Consulta é `ConsultaBrandLogo`. */
export function BrandLogo({
  className,
  showTagline = false,
  align = "left",
  size = "md",
  variant = "full",
  onDark = false,
}: BrandLogoProps) {
  const s = sizeStyles[size];
  const centered = align === "center";

  if (variant === "mark") {
    return (
      <div
        className={cn(
          "flex items-center justify-center",
          className ?? markSizeStyles[size],
          centered && "mx-auto",
        )}
      >
        <BrandMark className="h-full w-full" onDark={onDark} />
      </div>
    );
  }

  const { stacked, stackedOnDark } = PUBLIC_IMAGES.brand.vistoria;

  return (
    <div className={cn("flex flex-col gap-2", centered && "items-center text-center", className)}>
      <img
        src={onDark ? stackedOnDark : stacked}
        alt="Torres Vistoria"
        className={cn(
          "w-auto max-w-full shrink-0 object-contain",
          s.image,
          centered ? "mx-auto object-center" : "self-start object-left",
        )}
        width={289}
        height={102}
        decoding="async"
        draggable={false}
      />
      {showTagline && (
        <p className={cn("text-muted-foreground", s.tagline)}>Vistoria cautelar veicular</p>
      )}
    </div>
  );
}
