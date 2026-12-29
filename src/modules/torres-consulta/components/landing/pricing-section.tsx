import { ScrollReveal } from "./scroll-reveal";
import { SectionHeader } from "./section-header";
import { PricingCarousel } from "./pricing-carousel";
import { LandingSection } from "./landing-ui";

export function PricingSection() {
  return (
    <LandingSection id="planos" tone="surface" aria-labelledby="planos-title">
      <ScrollReveal>
        <SectionHeader
          align="left"
          title="Pague só pela consulta que precisar"
          description="Sem assinatura e sem fidelidade. Todos os planos incluem download na hora e cópia salva na sua conta."
          titleId="planos-title"
        />
      </ScrollReveal>

      <ScrollReveal delayMs={60}>
        <PricingCarousel />
      </ScrollReveal>
    </LandingSection>
  );
}
