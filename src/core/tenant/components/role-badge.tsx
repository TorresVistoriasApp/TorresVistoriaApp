import { UserRole } from "@/core/rbac/roles";
import { getRoleLabel } from "@/core/rbac/roles";
import { cn } from "@/shared/lib/utils";

const ROLE_STYLES: Record<string, string> = {
  [UserRole.SUPER_ADMIN]: "border-brand-border bg-brand-subtle text-brand-emphasis",
  [UserRole.INSPECTOR]: "border-border bg-muted text-muted-foreground",
};

type RoleBadgeProps = {
  role: string;
  className?: string;
};

/** Badge visual do papel do usuário no tenant. */
export function RoleBadge({ role, className }: RoleBadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium",
        ROLE_STYLES[role] ?? "bg-muted text-muted-foreground border-border",
        className,
      )}
    >
      {getRoleLabel(role)}
    </span>
  );
}
