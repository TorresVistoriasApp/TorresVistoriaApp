import { Link } from "react-router-dom";
import type { Inspection } from "@/modules/torres-vistoria/services/inspection-service";
import { InspectionPlate } from "@/modules/torres-vistoria/components/vistoria/inspection-row";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { VistoriaActionsMenu } from "@/modules/torres-vistoria/components/vistoria/vistoria-actions-menu";
import { formatDate } from "@/shared/lib/formatters";
import { ROUTES } from "@/config/routes";

/** Vistoria na listagem: linha no desktop, bloco compacto no celular. O link cobre a linha inteira. */
export function VistoriaCard({ inspection }: { inspection: Inspection }) {
  return (
    <li className="relative grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-3 px-4 py-4 transition-colors duration-150 focus-within:bg-muted hover:bg-muted sm:px-5 md:grid-cols-[7rem_1.4fr_1fr_6.5rem_7rem_2.75rem] md:py-3">
      <span className="order-1 md:order-none">
        <InspectionPlate plate={inspection.plate} />
      </span>
      <div className="order-3 col-span-2 min-w-0 md:order-none md:col-span-1">
        <Link
          to={ROUTES.inspection(inspection.id)}
          className="block truncate text-[15px] font-semibold text-foreground after:absolute after:inset-0"
          aria-label={`Vistoria #${inspection.inspection_number}, ${inspection.plate}`}
        >
          {inspection.brand} {inspection.model}
        </Link>
        <p className="text-sm text-muted-foreground">Vistoria #{inspection.inspection_number}</p>
      </div>
      <p className="order-4 min-w-0 truncate text-sm text-foreground md:order-none">
        {inspection.client_name}
      </p>
      <p className="order-5 text-right text-sm tabular-nums text-muted-foreground md:order-none md:text-left">
        {formatDate(inspection.inspection_date)}
      </p>
      <span className="hidden md:block">
        <VistoriaStatusBadge status={inspection.status} />
      </span>
      <span className="relative z-10 order-2 flex items-center gap-1 justify-self-end md:order-none">
        <span className="md:hidden">
          <VistoriaStatusBadge status={inspection.status} />
        </span>
        <VistoriaActionsMenu inspection={inspection} triggerClassName="h-11 w-11" />
      </span>
    </li>
  );
}
