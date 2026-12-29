import { ScopeNote } from "@/modules/torres-vistoria/components/scope-note";
import { useDashboardScope } from "@/modules/torres-vistoria/hooks/use-dashboard-scope";

export function DashboardScopeBanner() {
  const { isPersonalView } = useDashboardScope();

  if (!isPersonalView) return null;

  return (
    <ScopeNote
      title="Seu painel pessoal."
      description="Métricas, gráficos e histórico limitados às vistorias criadas por você."
    />
  );
}
