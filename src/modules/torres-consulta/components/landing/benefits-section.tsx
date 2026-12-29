import { Check } from "lucide-react";
import { ScrollReveal } from "./scroll-reveal";
import { SectionHeader } from "./section-header";
import { LandingSection } from "./landing-ui";

const CATEGORIES = [
  {
    title: "O que já aconteceu",
    description: "A história real do carro, para você não descobrir depois de pagar.",
    items: ["Leilão e sinistros", "Histórico de proprietários", "Recall e manutenções"],
  },
  {
    title: "O que pode travar a compra",
    description: "Pendências que impedem a transferência ou viram custo seu.",
    items: ["Roubo e furto", "Restrições financeiras", "Gravames e débitos"],
  },
  {
    title: "O que ajuda a decidir",
    description: "Dados técnicos para comparar o anúncio com o carro de verdade.",
    items: ["Score veicular", "Decodificação do chassi", "Fotos históricas"],
  },
] as const;

export function BenefitsSection() {
  return (
    <LandingSection tone="surface" aria-labelledby="beneficios-title">
      <ScrollReveal>
        <SectionHeader
          align="left"
          title="Compre sabendo o que o carro esconde"
          description="Cada plano reúne um nível de análise. Juntos, eles respondem às três perguntas de quem compra um usado."
          titleId="beneficios-title"
        />
      </ScrollReveal>

      <div className="mt-12 grid gap-10 lg:mt-16 lg:grid-cols-3 lg:gap-8">
        {CATEGORIES.map((category, index) => (
          <ScrollReveal key={category.title} delayMs={index * 60}>
            <div className="border-t-2 border-foreground pt-6">
              <h3 className="text-2xl font-semibold">{category.title}</h3>
              <p className="mt-2 max-w-sm text-base leading-relaxed text-muted-foreground">
                {category.description}
              </p>
              <ul className="mt-6 divide-y divide-border">
                {category.items.map((item) => (
                  <li
                    key={item}
                    className="flex items-center gap-3 py-3.5 text-base font-medium text-foreground"
                  >
                    <Check
                      className="h-5 w-5 shrink-0 text-primary"
                      strokeWidth={2.25}
                      aria-hidden
                    />
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          </ScrollReveal>
        ))}
      </div>
    </LandingSection>
  );
}
