import { useUser } from "@/core/auth/user-context";
import { UserAvatar } from "@/shared/components/user-avatar";
import { getRoleLabel } from "@/core/rbac/roles";
import { cn } from "@/shared/lib/utils";

export function SidebarProfile({
  className,
  collapsed,
}: {
  className?: string;
  collapsed?: boolean;
}) {
  const { fullName, email, avatarUrl, role, loading } = useUser();
  const name = fullName ?? (loading ? "Carregando…" : (email ?? "Usuário"));

  if (collapsed) {
    return (
      <div
        className={cn("flex justify-center border-t border-white/10 pt-4", className)}
        title={name}
      >
        <UserAvatar name={name} avatarUrl={avatarUrl} size="sm" />
      </div>
    );
  }

  return (
    <div className={cn("flex items-center gap-3 border-t border-white/10 px-2 pt-4", className)}>
      <UserAvatar name={name} avatarUrl={avatarUrl} size="md" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-white">{name}</p>
        {role ? (
          <p className="truncate text-[13px] text-ink-muted">{getRoleLabel(role)}</p>
        ) : (
          <p className="truncate text-xs text-muted-foreground">{loading ? "…" : "Sem perfil"}</p>
        )}
      </div>
    </div>
  );
}
