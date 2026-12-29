import { AuthSplitLayout } from "@/core/auth/layouts/auth-split-layout";
import { ConsultaBrandLogo } from "@/modules/torres-consulta/components/landing/consulta-brand-logo";

/** Acesso do consumidor (Torres Consulta). */
export function ConsumerAuthLayout() {
  return (
    <AuthSplitLayout
      logo={<ConsultaBrandLogo size="sm" showSubtitle={false} onDark />}
      logoAriaLabel="Torres Consulta, início"
      title="Seus relatórios, sempre à mão."
      description="Consulte por placa ou chassi e guarde cada resultado na sua conta."
    />
  );
}
