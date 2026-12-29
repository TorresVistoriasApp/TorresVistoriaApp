import { ScopeNote } from "@/modules/torres-vistoria/components/scope-note";
import { useFinancialScope } from "@/modules/torres-vistoria/hooks/use-financial-scope";

export function FinancialScopeBanner() {
  const { isPersonalView } = useFinancialScope();

  if (!isPersonalView) return null;

  return (
    <ScopeNote
      title="Seu financeiro pessoal."
      description="Receitas e lançamentos limitados às vistorias criadas por você. Despesas e custos da empresa não são exibidos."
    />
  );
}
