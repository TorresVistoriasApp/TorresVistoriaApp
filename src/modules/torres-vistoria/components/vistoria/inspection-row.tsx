import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { PlateTag } from "@/shared/components/plate-tag";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";

export interface InspectionRowProps {
  to: string;
  /** Número já formatado (ex.: `#128`). */
  number: string;
  vehicle: string;
  plate: string;
  client: string;
  date: string;
  status: string;
}

const PLATE_PATTERN = /^[A-Z0-9-]{7,8}$/i;

/** Placa desenhada quando é uma placa; caso contrário, o texto recebido (ex.: não informada). */
export function InspectionPlate({ plate }: { plate: string }) {
  return PLATE_PATTERN.test(plate) ? (
    <PlateTag plate={plate} size="sm" />
  ) : (
    <span className="text-sm text-muted-foreground">{plate}</span>
  );
}

/** Linha de vistoria do dashboard e dos resultados de relatórios. */
export function InspectionRow({
  to,
  number,
  vehicle,
  plate,
  client,
  date,
  status,
}: InspectionRowProps) {
  return (
    <Link
      to={to}
      className="group grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 px-5 py-3.5 transition-colors duration-150 hover:bg-muted sm:grid-cols-[3rem_6.5rem_1fr_auto_1.25rem] md:px-6"
    >
      <span className="ui-icon-box ui-metric hidden! h-auto justify-start! border-0! bg-transparent! text-sm font-medium text-muted-foreground! sm:flex!">
        {number}
      </span>
      <span className="order-3 sm:order-none">
        <InspectionPlate plate={plate} />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[15px] font-semibold text-foreground">{vehicle}</span>
        <span className="block truncate text-sm text-muted-foreground">{client}</span>
      </span>
      <span className="contents sm:block sm:text-right">
        <span className="justify-self-end">
          <VistoriaStatusBadge status={status} />
        </span>
        <span className="order-4 justify-self-end text-[13px] tabular-nums text-muted-foreground sm:mt-1 sm:block">
          {date}
        </span>
      </span>
      <ChevronRight
        className="hidden h-5 w-5 text-subtle-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground sm:block"
        aria-hidden
      />
    </Link>
  );
}

/** Espaço reservado enquanto as linhas carregam. */
export function InspectionRowsSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex items-center gap-4 px-5 py-4 md:px-6" aria-hidden>
          <div className="h-9 w-20 rounded-md bg-muted" />
          <div className="flex-1 space-y-2">
            <div className="h-4 w-40 max-w-full rounded-sm bg-muted" />
            <div className="h-3 w-56 max-w-full rounded-sm bg-muted" />
          </div>
        </div>
      ))}
    </>
  );
}
