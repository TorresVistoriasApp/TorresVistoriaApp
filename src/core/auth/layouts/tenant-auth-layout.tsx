import { AuthSplitLayout } from "@/core/auth/layouts/auth-split-layout";
import { BrandLogo } from "@/shared/components/brand-logo";

/** Acesso do vistoriador (Torres Vistoria). */
export function TenantAuthLayout() {
  return (
    <AuthSplitLayout
      logo={<BrandLogo size="sm" onDark />}
      logoAriaLabel="Torres Vistoria, início"
      title="Da inspeção ao laudo, no mesmo lugar."
      description="Checklist por etapa, fotos com data e local e laudo em PDF para o seu cliente."
    />
  );
}
