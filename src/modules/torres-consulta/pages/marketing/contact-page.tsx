import { useState } from "react";
import { Clock, Mail, MapPin, Phone } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { MarketingShell } from "@/modules/torres-consulta/components/marketing/marketing-shell";
import { Button } from "@/shared/ui/button";
import { textareaInputClass } from "@/shared/lib/form-styles";
import { Input } from "@/shared/ui/input";
import { Label } from "@/shared/ui/label";

const QUICK_FAQ = [
  {
    q: "Qual o prazo de resposta?",
    a: "Respondemos em até 1 dia útil por e-mail.",
  },
  {
    q: "Atendem fins de semana?",
    a: "O suporte por formulário funciona 24h; respostas em dias úteis.",
  },
  {
    q: "Preciso de ajuda com um relatório?",
    a: "Informe o protocolo da consulta na mensagem para agilizar.",
  },
];

export function ContactPage() {
  const [sent, setSent] = useState(false);

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSent(true);
  };

  return (
    <MarketingShell
      seo={{
        title: "Contato",
        description:
          "Entre em contato com a Torres Consulta. Tire dúvidas sobre consultas veiculares, pagamentos e suporte.",
        canonicalPath: ROUTES.contato,
        schema: {
          "@context": "https://schema.org",
          "@type": "ContactPage",
          name: "Contato Torres Consulta",
        },
      }}
      breadcrumb={[{ label: "Contato" }]}
      hero={{
        eyebrow: "Fale conosco",
        title: "Estamos aqui para ajudar",
        description:
          "Dúvidas sobre consultas, pagamentos ou sua conta? Envie uma mensagem e nossa equipe retorna em breve.",
        compact: true,
      }}
      fullWidth
    >
      <div className="grid gap-10 lg:grid-cols-5">
        <div className="lg:col-span-3">
          {sent ? (
            <div
              role="status"
              className="rounded-xl border border-success-border bg-success-subtle p-8"
            >
              <p className="font-display text-xl font-semibold text-success">Mensagem enviada!</p>
              <p className="mt-2 text-sm text-muted-foreground">
                Retornaremos em até 1 dia útil no e-mail informado.
              </p>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="ui-panel space-y-5 p-5 sm:p-8">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="nome">Nome</Label>
                  <Input id="nome" name="nome" required placeholder="Seu nome completo" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="email">E-mail</Label>
                  <Input
                    id="email"
                    name="email"
                    type="email"
                    required
                    placeholder="seu@email.com"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="telefone">Telefone</Label>
                <Input id="telefone" name="telefone" type="tel" placeholder="(00) 00000-0000" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="mensagem">Mensagem</Label>
                <textarea
                  id="mensagem"
                  name="mensagem"
                  required
                  rows={5}
                  placeholder="Como podemos ajudar?"
                  className={textareaInputClass}
                />
              </div>
              <Button type="submit" size="lg" className="w-full sm:w-auto">
                Enviar mensagem
              </Button>
            </form>
          )}
        </div>

        <aside className="space-y-6 lg:col-span-2">
          <div className="ui-panel p-6">
            <h2 className="text-xl font-semibold">Horário de atendimento</h2>
            <p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4 text-primary" />
              Segunda a sexta, 9h às 18h
            </p>
            <ul className="mt-4 space-y-3 text-sm text-muted-foreground">
              <li className="flex items-center gap-2">
                <Mail className="h-4 w-4 shrink-0 text-primary" />
                contato@torresconsultas.com.br
              </li>
              <li className="flex items-center gap-2">
                <Phone className="h-4 w-4 shrink-0 text-primary" />
                (11) 4000-0000
              </li>
              <li className="flex items-center gap-2">
                <MapPin className="h-4 w-4 shrink-0 text-primary" />
                Atendimento 100% digital, em todo o Brasil
              </li>
            </ul>
          </div>

          <div className="ui-panel p-6">
            <h2 className="text-xl font-semibold">FAQ rápido</h2>
            <dl className="mt-4 space-y-4">
              {QUICK_FAQ.map((item) => (
                <div key={item.q}>
                  <dt className="text-sm font-semibold text-foreground">{item.q}</dt>
                  <dd className="mt-1 text-sm text-muted-foreground">{item.a}</dd>
                </div>
              ))}
            </dl>
          </div>
        </aside>
      </div>
    </MarketingShell>
  );
}
