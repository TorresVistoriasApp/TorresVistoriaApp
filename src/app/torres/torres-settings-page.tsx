import { TorresInspectionTypesCatalog } from "@/app/torres/torres-inspection-types";
import { torresRoleLabel } from "@/app/torres/torres-forms";
import { useUser } from "@/core/auth/user-context";
import { useTenantContext } from "@/core/tenant/tenant-context";
import { PageHeader } from "@/shared/components/page-header";

/** Configurações no modo Torres: só o que a API já fornece, em leitura. */
export function TorresSettingsPage() {
  const { email, fullName, role, isSuperAdmin } = useUser();
  const { company } = useTenantContext();
  const rows = [
    ["Empresa", company?.trade_name ?? "—"],
    ["E-mail da conta", email ?? "—"],
    ["Nome", fullName ?? "Não informado"],
    ["Papel na empresa", torresRoleLabel(role)],
  ] as const;

  return (
    <div className="space-y-6">
      <PageHeader title="Configurações" description="Dados da conta e da empresa, somente para consulta." />
      <section className="surface p-6" aria-label="Conta e empresa">
        <dl className="grid gap-4 sm:grid-cols-2">
          {rows.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs font-semibold text-muted-foreground">{label}</dt>
              <dd className="mt-1 break-words text-sm font-medium text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <TorresInspectionTypesCatalog canEdit={isSuperAdmin} />
      <p className="text-sm text-muted-foreground">
        Edição da empresa e do perfil, troca de senha, autenticador e privacidade ainda não estão disponíveis no modo Torres.
      </p>
    </div>
  );
}
