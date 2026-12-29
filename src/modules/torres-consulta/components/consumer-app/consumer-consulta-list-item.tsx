import { Link } from "react-router-dom";
import { ChevronRight, Download } from "lucide-react";
import { ROUTES } from "@/config/routes";
import type { ConsumerConsulta } from "@/modules/torres-consulta/domain/entities/consumer-consulta";
import {
  canDownloadConsumerConsulta,
  formatConsumerConsultaDate,
  getConsumerConsultaIdentifier,
  getConsumerConsultaStatusClass,
  getConsumerConsultaStatusLabel,
} from "@/modules/torres-consulta/utils/consumer-consulta-presentation";
import { PlateTag } from "@/shared/components/plate-tag";

interface ConsumerConsultaListItemProps {
  consulta: ConsumerConsulta;
}

/** Linha de consulta: a linha inteira abre o detalhe; o download é uma ação à parte. */
export function ConsumerConsultaListItem({ consulta }: ConsumerConsultaListItemProps) {
  const identifier = getConsumerConsultaIdentifier(consulta);
  const downloadable = canDownloadConsumerConsulta(consulta);

  return (
    <article className="group relative flex items-center gap-4 px-5 py-4 transition-colors duration-150 hover:bg-muted sm:gap-6 sm:px-6">
      {consulta.plate ? (
        <PlateTag plate={identifier} size="sm" className="w-[5.75rem]" />
      ) : (
        <span className="w-[5.75rem] shrink-0 truncate font-mono text-[13px] font-semibold text-foreground">
          {identifier}
        </span>
      )}

      <div className="min-w-0 flex-1">
        <Link
          to={ROUTES.consultaAppConsultaDetail(consulta.id)}
          aria-label={`Ver detalhes da consulta ${identifier}`}
          className="block truncate text-[15px] font-semibold text-foreground after:absolute after:inset-0"
        >
          Plano {consulta.planName}
        </Link>
        <p className="mt-0.5 text-sm tabular-nums text-muted-foreground">
          {formatConsumerConsultaDate(consulta.createdAt)}
        </p>
        <span className="mt-2 block sm:hidden">
          <span className={getConsumerConsultaStatusClass(consulta.status)}>
            {getConsumerConsultaStatusLabel(consulta.status)}
          </span>
        </span>
      </div>

      <span className="hidden shrink-0 sm:block">
        <span className={getConsumerConsultaStatusClass(consulta.status)}>
            {getConsumerConsultaStatusLabel(consulta.status)}
          </span>
      </span>

      <div className={downloadable ? "w-11 shrink-0" : "hidden w-11 shrink-0 sm:block"}>
        {downloadable && (
          <a
            href={consulta.documentUrl!}
            target="_blank"
            rel="noopener noreferrer"
            className="relative z-10 inline-flex h-11 w-11 items-center justify-center rounded-md border border-border-strong bg-card text-foreground transition-colors duration-150 hover:border-foreground/40 hover:text-primary"
            aria-label={`Baixar relatório ${identifier}`}
          >
            <Download className="h-[18px] w-[18px]" aria-hidden />
          </a>
        )}
      </div>

      <ChevronRight
        className="hidden h-5 w-5 shrink-0 text-subtle-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground sm:block"
        aria-hidden
      />
    </article>
  );
}
