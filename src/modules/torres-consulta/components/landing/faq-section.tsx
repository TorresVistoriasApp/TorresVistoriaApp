import { useState } from "react";
import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { ScrollReveal } from "./scroll-reveal";
import { SectionHeader } from "./section-header";
import { LandingSection } from "./landing-ui";
import { cn } from "@/shared/lib/utils";

const FAQ_ITEMS = [
  {
    question: "Por que consultar na Torres antes de comprar?",
    answer:
      "Porque um carro bonito pode esconder leilão, sinistro, roubo ou restrição. A Torres Consulta junta essas informações em um relatório claro para você decidir com segurança.",
  },
  {
    question: "Quanto tempo demora para sair o relatório?",
    answer:
      "Assim que o pagamento é confirmado, o relatório já fica disponível para download na sua conta.",
  },
  {
    question: "Posso consultar por placa ou chassi?",
    answer:
      "Sim. Use a placa do carro ou o chassi com 17 caracteres. Os dois levam ao mesmo veículo.",
  },
  {
    question: "Posso confiar nos dados?",
    answer:
      "Trabalhamos com bases oficiais e parceiros do setor. As informações são atualizadas com frequência para você comprar com mais tranquilidade.",
  },
  {
    question: "Preciso criar conta?",
    answer:
      "Sim, mas o cadastro é grátis. Assim você guarda, baixa e consulta seus relatórios quando quiser.",
  },
  {
    question: "Qual a diferença entre Torres Consulta e Torres Vistoria?",
    answer:
      "A Torres Consulta é para quem vai comprar um carro e quer ver o histórico antes de fechar negócio. A Torres Vistoria é para profissionais e empresas que fazem vistoria cautelar e precisam emitir laudo em PDF.",
  },
  {
    question: "Como peço para apagar meus dados?",
    answer:
      "Nas configurações da sua conta você pode solicitar a exclusão. O pedido segue os prazos da LGPD.",
  },
] as const;

export function FaqSection() {
  const [openIndex, setOpenIndex] = useState<number | null>(0);

  return (
    <LandingSection id="faq" tone="surface" aria-labelledby="faq-title">
      <div className="grid gap-10 lg:grid-cols-[0.7fr_1.3fr] lg:gap-16">
        <ScrollReveal className="lg:sticky lg:top-28 lg:self-start">
          <SectionHeader align="left" title="Perguntas frequentes" titleId="faq-title" />
          <p className="mt-4 text-base text-muted-foreground">
            Não achou a sua?{" "}
            <Link
              to={ROUTES.ajuda}
              className="font-semibold text-foreground underline decoration-primary decoration-2 underline-offset-4"
            >
              Veja a central de ajuda
            </Link>
          </p>
        </ScrollReveal>

        <div className="border-t-2 border-foreground">
          {FAQ_ITEMS.map((item, index) => {
            const isOpen = openIndex === index;
            const panelId = `faq-panel-${index}`;

            return (
              <div key={item.question} className="border-b border-border">
                <h3>
                  <button
                    type="button"
                    className="flex w-full items-center justify-between gap-4 py-5 text-left"
                    onClick={() => setOpenIndex(isOpen ? null : index)}
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                  >
                    <span className="font-display text-lg font-medium text-foreground sm:text-xl">
                      {item.question}
                    </span>
                    <Plus
                      className={cn(
                        "h-5 w-5 shrink-0 transition-transform duration-200",
                        isOpen ? "rotate-45 text-primary" : "text-subtle-foreground",
                      )}
                      aria-hidden
                    />
                  </button>
                </h3>
                <div
                  id={panelId}
                  role="region"
                  aria-hidden={!isOpen}
                  inert={!isOpen}
                  className={cn(
                    "grid transition-[grid-template-rows] duration-200 ease-out",
                    isOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
                  )}
                >
                  <div className="overflow-hidden">
                    <p className="max-w-2xl pb-6 pr-10 text-base leading-relaxed text-muted-foreground">
                      {item.answer}
                    </p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </LandingSection>
  );
}
