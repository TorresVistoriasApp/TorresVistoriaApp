import { cn } from "@/shared/lib/utils";

/** Grid responsivo padrão para formulários */
export const formGridClass = cn(
  "grid grid-cols-1 gap-x-5 gap-y-5",
  "sm:grid-cols-2 sm:gap-x-6",
  "lg:gap-x-8 lg:gap-y-6",
);

export const formGridFullWidthClass = "sm:col-span-2";

/** Grid denso para Avaliação Técnica — mobile 1 col, desktop 2–3 cols */
export const evaluationGridClass = cn(
  "grid grid-cols-1 gap-3",
  "sm:grid-cols-2 sm:gap-x-4",
  "lg:grid-cols-3 lg:gap-x-4 lg:gap-y-3",
);

export const evaluationSpan2 = "sm:col-span-2";
export const evaluationSpan3 = "lg:col-span-3 sm:col-span-2";

export const selectInputClass = cn(
  "flex h-11 w-full min-h-[44px] rounded-md border border-border-strong bg-card px-3.5 text-base text-foreground touch-target sm:text-sm",
  "transition-colors duration-150 focus-visible:border-primary focus-visible:outline-none",
  "focus-visible:ring-3 focus-visible:ring-ring/25",
  "disabled:cursor-not-allowed disabled:opacity-60",
);

export const textareaInputClass = cn(
  "w-full min-h-[120px] rounded-md border border-border-strong bg-card px-3.5 py-3 text-base leading-relaxed text-foreground sm:text-sm",
  "placeholder:text-subtle-foreground",
  "transition-colors duration-150 focus-visible:border-primary focus-visible:outline-none",
  "focus-visible:ring-3 focus-visible:ring-ring/25",
);

export const formIntroClass =
  "border-l-2 border-primary bg-muted px-4 py-3 text-sm sm:px-5 sm:py-3.5";
