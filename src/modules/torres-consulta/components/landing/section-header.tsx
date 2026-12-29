import { cn } from "@/shared/lib/utils";
import { LandingEyebrow } from "./landing-ui";

interface SectionHeaderProps {
  eyebrow?: string;
  title: string;
  description?: string;
  align?: "center" | "left";
  className?: string;
  titleId?: string;
  onDark?: boolean;
}

export function SectionHeader({
  eyebrow,
  title,
  description,
  align = "center",
  className,
  titleId,
  onDark = false,
}: SectionHeaderProps) {
  return (
    <div className={cn("max-w-2xl", align === "center" && "mx-auto text-center", className)}>
      {eyebrow && <LandingEyebrow onDark={onDark}>{eyebrow}</LandingEyebrow>}
      <h2
        id={titleId}
        className={cn(
          "text-balance text-[2rem] font-semibold leading-[1.08] sm:text-[2.5rem] lg:text-[3rem]",
          onDark ? "text-white" : "text-foreground",
          eyebrow && "mt-3",
        )}
      >
        {title}
      </h2>
      {description && (
        <p
          className={cn(
            "mt-4 max-w-xl text-pretty text-base leading-relaxed sm:text-lg",
            align === "center" && "mx-auto",
            onDark ? "text-ink-muted" : "text-muted-foreground",
          )}
        >
          {description}
        </p>
      )}
    </div>
  );
}
