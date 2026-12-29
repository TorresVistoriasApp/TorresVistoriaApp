import type { ReactNode } from "react";
import { cn } from "@/shared/lib/utils";

interface PhotoSubsectionPanelProps {
  title: string;
  children: ReactNode;
  className?: string;
}

export function PhotoSubsectionPanel({ title, children, className }: PhotoSubsectionPanelProps) {
  return (
    <section className={cn("space-y-2", className)}>
      <h4 className="text-xs font-semibold text-muted-foreground">
        {title}
      </h4>
      {children}
    </section>
  );
}
