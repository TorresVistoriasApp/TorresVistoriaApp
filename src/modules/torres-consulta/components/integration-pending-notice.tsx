import { PlugZap } from "lucide-react";
import {
  ConsultaUnavailableReason,
  missingIntegrations,
} from "@/modules/torres-consulta/services/consulta-service";

const REASON_LABELS: Record<ConsultaUnavailableReason, string> = {
  [ConsultaUnavailableReason.PROVIDER]: "Provedor de consulta veicular",
};

/**
 * Estado exibido enquanto as integrações do módulo não têm adaptador.
 *
 * A arquitetura do Torres Consulta está pronta; o que falta é conectar os
 * provedores externos. Explicitar isso na tela evita a impressão de erro.
 */
export function IntegrationPendingNotice() {
  const pending = missingIntegrations();
  if (pending.length === 0) return null;

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-warning-border bg-warning-subtle p-5 sm:flex-row sm:p-6">
      <PlugZap className="h-6 w-6 shrink-0 text-warning" strokeWidth={1.75} aria-hidden />
      <div className="min-w-0">
        <p className="font-display text-lg font-semibold text-foreground">Integração pendente</p>
        <p className="mt-1 max-w-2xl text-[15px] leading-relaxed text-muted-foreground">
          O Torres Consulta já está integrado à plataforma, mas ainda aguarda a conexão dos serviços
          externos abaixo.
        </p>
        <ul className="mt-3 space-y-1 text-[15px] font-medium text-foreground">
          {pending.map((reason) => (
            <li key={reason}>{REASON_LABELS[reason]}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
