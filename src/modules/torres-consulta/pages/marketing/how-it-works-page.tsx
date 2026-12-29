import { Link } from "react-router-dom";
import { CreditCard, Download, FileText, Mail, Search, UserPlus } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { MarketingShell } from "@/modules/torres-consulta/components/marketing/marketing-shell";
import { ConversionCta } from "@/modules/torres-consulta/components/marketing/conversion-cta";

const STEPS = [
  {
    icon: Search,
    title: "Informe placa ou chassi",
    description:
      "Digite o identificador do veículo na página inicial. Validamos o formato antes de seguir.",
  },
  {
    icon: UserPlus,
    title: "Crie sua conta",
    description:
      "Cadastro grátis com email. Você precisa estar logado para acessar e baixar relatórios.",
  },
  {
    icon: FileText,
    title: "Escolha o relatório",
    description: "Selecione o plano que atende sua necessidade: Básico, Completo ou Premium.",
  },
  {
    icon: CreditCard,
    title: "Realize o pagamento",
    description: "Pagamento seguro via cartão ou PIX. Confirmação na hora após a aprovação.",
  },
  {
    icon: Download,
    title: "Acesse o relatório",
    description: "O relatório fica disponível na hora na área do cliente, com download em PDF.",
  },
  {
    icon: Mail,
    title: "Receba por email",
    description:
      "Enviamos um email com o link de acesso e o resumo da consulta para o seu registro.",
  },
];

export function HowItWorksPage() {
  return (
    <MarketingShell
      seo={{
        title: "Como Funciona",
        description:
          "Entenda como consultar um veículo na Torres Consulta: da busca ao download do relatório completo em poucos minutos.",
        canonicalPath: ROUTES.comoFunciona,
        schema: {
          "@context": "https://schema.org",
          "@type": "HowTo",
          name: "Como consultar um veículo na Torres Consulta",
          step: STEPS.map((s, i) => ({
            "@type": "HowToStep",
            position: i + 1,
            name: s.title,
            text: s.description,
          })),
        },
      }}
      breadcrumb={[{ label: "Como funciona" }]}
      hero={{
        eyebrow: "Simples e transparente",
        title: "Do cadastro ao relatório em minutos",
        description:
          "Um fluxo pensado para quem quer segurança na compra do carro usado, sem burocracia e com a clareza da Torres.",
      }}
      fullWidth
    >
      <ol className="grid gap-x-8 gap-y-10 md:grid-cols-2 lg:grid-cols-3">
        {STEPS.map((step, index) => (
          <li key={step.title} className="border-t-2 border-foreground pt-5">
            <div className="flex items-center justify-between">
              <span className="font-display text-3xl font-semibold text-foreground">
                {index + 1}
              </span>
              <step.icon className="h-6 w-6 text-primary" strokeWidth={1.75} aria-hidden />
            </div>
            <h2 className="mt-5 text-xl font-semibold">{step.title}</h2>
            <p className="mt-2 text-base leading-relaxed text-muted-foreground">
              {step.description}
            </p>
          </li>
        ))}
      </ol>

      <div className="mt-14 border-t border-border pt-8">
        <p className="font-display text-2xl font-semibold text-foreground">
          Quer ver o resultado antes de comprar?
        </p>
        <p className="mt-2 text-base text-muted-foreground">
          Confira nosso relatório de exemplo com dados fictícios.
        </p>
        <Link
          to={ROUTES.relatorioExemplo}
          className="inline-flex min-h-11 items-center font-semibold text-foreground underline decoration-primary decoration-2 underline-offset-4"
        >
          Ver relatório de exemplo
        </Link>
      </div>

      <div className="mt-12">
        <ConversionCta />
      </div>
    </MarketingShell>
  );
}
