import type { ReactNode } from "react";
import { cn } from "@/shared/lib/utils";
import { LandingEyebrow } from "@/modules/torres-consulta/components/landing/landing-ui";

interface MarketingHeroProps {
  eyebrow?: string;
  title: string;
  description?: string;
  children?: ReactNode;
  compact?: boolean;
  className?: string;
}

export function MarketingHero({
  eyebrow,
  title,
  description,
  children,
  compact = false,
  className,
}: MarketingHeroProps) {
  return (
    <section
      className={cn(
        "landing-hero-bg border-b border-border",
        compact ? "pt-28 pb-10 sm:pt-32 sm:pb-12" : "pt-28 pb-12 sm:pt-36 sm:pb-16",
        className,
      )}
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {eyebrow && <LandingEyebrow className="mb-2">{eyebrow}</LandingEyebrow>}
        <h1
          className={cn(
            "max-w-3xl text-balance font-semibold text-foreground",
            compact
              ? "text-[2rem] leading-[1.06] sm:text-[2.75rem]"
              : "text-[2.25rem] leading-[1.06] sm:text-[3rem] lg:text-[3.5rem]",
          )}
        >
          {title}
        </h1>
        {description && (
          <p className="mt-4 max-w-2xl text-pretty text-base leading-relaxed text-muted-foreground sm:text-lg">
            {description}
          </p>
        )}
        {children && <div className="mt-7">{children}</div>}
      </div>
    </section>
  );
}
