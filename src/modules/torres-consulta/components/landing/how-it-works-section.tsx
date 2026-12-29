import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { Button } from "@/shared/ui/button";
import { ScrollReveal } from "./scroll-reveal";
import { SectionHeader } from "./section-header";
import { LandingSection } from "./landing-ui";

const STEPS = [
  {
    title: "Informe a placa ou o chassi",
    description: "Digite os dados do carro e crie sua conta grátis em poucos segundos.",
  },
  {
    title: "Escolha o plano e pague",
    description: "Básico, Completo ou Premium, com cartão ou PIX. A confirmação sai na hora.",
  },
  {
    title: "Baixe o relatório e decida",
    description: "O PDF fica salvo na sua conta e uma cópia do acesso vai para o seu email.",
  },
] as const;

export function HowItWorksSection() {
  return (
    <LandingSection id="como-funciona" aria-labelledby="como-funciona-title">
      <ScrollReveal>
        <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
          <SectionHeader
            align="left"
            title="Da placa ao relatório em três passos"
            titleId="como-funciona-title"
          />
          <Button variant="outline" size="lg" className="self-start md:self-auto" asChild>
            <Link to={ROUTES.comoFunciona}>
              Ver como funciona
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>
          </Button>
        </div>
      </ScrollReveal>

      <ol className="mt-12 grid lg:mt-16 lg:grid-cols-3">
        {STEPS.map((step, index) => (
          <li
            key={step.title}
            className="relative grid grid-cols-[3rem_1fr] gap-x-5 pb-10 last:pb-0 lg:block lg:pb-0 lg:pr-10"
          >
            {index < STEPS.length - 1 && (
              <span
                className="absolute bottom-0 left-6 top-12 w-px bg-border-strong lg:bottom-auto lg:left-12 lg:right-0 lg:top-6 lg:h-px lg:w-auto"
                aria-hidden
              />
            )}
            <span className="relative flex h-12 w-12 items-center justify-center rounded-md bg-ink font-display text-xl font-semibold text-white">
              {index + 1}
            </span>
            <div className="lg:mt-7">
              <h3 className="text-xl font-semibold sm:text-2xl">{step.title}</h3>
              <p className="mt-2 max-w-sm text-base leading-relaxed text-muted-foreground">
                {step.description}
              </p>
            </div>
          </li>
        ))}
      </ol>
    </LandingSection>
  );
}
