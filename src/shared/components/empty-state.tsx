import { Inbox } from "lucide-react";

export function EmptyState({ title, description }: { title: string; description?: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border-strong bg-card px-6 py-14 text-center">
      <span className="ui-icon-box ui-icon-box-neutral mb-4 h-12 w-12">
        <Inbox className="h-5 w-5" strokeWidth={1.75} aria-hidden />
      </span>
      <p className="font-display text-xl font-semibold text-foreground">{title}</p>
      {description && (
        <p className="mt-1.5 max-w-sm text-base leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
    </div>
  );
}
