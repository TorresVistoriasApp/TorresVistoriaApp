import { Link, useNavigate } from "react-router-dom";
import { PhotoSyncBadge } from "@/modules/torres-vistoria/components/photos/photo-sync-badge";
import { useInspectionContext } from "@/modules/torres-vistoria/hooks/use-inspection-context";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { PermissionGuard } from "@/core/rbac/components/permission-guard";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PlateTag } from "@/shared/components/plate-tag";
import { Button } from "@/shared/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/shared/ui/card";
import { formatDate, formatKM, formatPlate } from "@/shared/lib/formatters";
import { redactDocument, redactEmail, redactPhone, redactChassis } from "@/shared/lib/pii";
import { hasLaudoValue } from "@/modules/torres-vistoria/domain/laudo/laudo-field-utils";
import { cn } from "@/shared/lib/utils";
import { ROUTES } from "@/config/routes";
import { Camera, ChevronRight, ClipboardList, Edit, FileText, ArrowLeft } from "lucide-react";
import { VistoriaActionsMenu } from "@/modules/torres-vistoria/components/vistoria/vistoria-actions-menu";

export function InspectionDetailPage() {
  const navigate = useNavigate();
  const { inspection, photos, checklist, isLoading, error } = useInspectionContext();

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <LoadingSpinner />
      </div>
    );
  }

  if (error || !inspection) {
    return (
      <div className="space-y-4 text-center py-12">
        <p className="text-muted-foreground">Vistoria não encontrada</p>
        <Button onClick={() => navigate(ROUTES.inspections)}>Voltar</Button>
      </div>
    );
  }

  const conformeCount = checklist.filter((i) => i.status === "CONFORME").length;

  const steps = [
    {
      label: "Fotos",
      detail: photos.length === 1 ? "1 registrada" : `${photos.length} registradas`,
      icon: Camera,
      to: ROUTES.inspectionPhotos(inspection.id),
    },
    {
      label: "Avaliação",
      detail:
        checklist.length > 0
          ? `${conformeCount}/${checklist.length} itens aprovados`
          : "Dados, checklist e parecer",
      icon: ClipboardList,
      to: ROUTES.inspectionChecklist(inspection.id),
    },
    {
      label: "Laudo",
      detail: "Revisão e PDF",
      icon: FileText,
      to: ROUTES.inspectionReport(inspection.id),
    },
  ];

  const vehicleFields = [
    ["Marca / Modelo", `${inspection.brand} ${inspection.model}`],
    ["Ano", `${inspection.manufacture_year}/${inspection.model_year}`],
    ["Cor", inspection.color],
    ["Quilometragem", formatKM(inspection.mileage)],
    ["Situação", inspection.situation.replace(/_/g, " ")],
    ["Chassi", redactChassis(inspection.chassis)],
  ] as const;

  return (
    <div className="space-y-6">
      <div>
        <Link
          to={ROUTES.inspections}
          className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-muted-foreground transition-colors duration-150 hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Vistorias
        </Link>
        <div className="mt-1 flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3">
            <PlateTag plate={formatPlate(inspection.plate)} size="lg" />
            <div className="min-w-0">
              <h1 className="text-balance text-2xl font-semibold leading-tight sm:text-[1.75rem]">
                {inspection.brand} {inspection.model}
              </h1>
              <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground">
                <span className="tabular-nums">Vistoria #{inspection.inspection_number}</span>
                <span className="tabular-nums">{formatDate(inspection.inspection_date)}</span>
                <VistoriaStatusBadge status={inspection.status} />
              </p>
            </div>
          </div>

          <div className="flex w-full shrink-0 items-center gap-2 lg:w-auto">
            <Button asChild variant="outline" className="flex-1 lg:flex-none">
              <Link to={ROUTES.inspectionEdit(inspection.id)}>
                <Edit className="h-4 w-4" aria-hidden />
                Editar
              </Link>
            </Button>
            <Button asChild className="flex-1 lg:flex-none">
              <Link to={ROUTES.inspectionReport(inspection.id)}>
                <FileText className="h-4 w-4" aria-hidden />
                Gerar laudo
              </Link>
            </Button>
            <VistoriaActionsMenu inspection={inspection} redirectOnDelete />
          </div>
        </div>
      </div>

      <nav aria-label="Etapas da vistoria">
        <ul className="ui-grid-hairline lg:grid-cols-3">
          {steps.map(({ label, detail, icon: Icon, to }) => (
            <li key={label} className="bg-card">
              <Link
                to={to}
                className="group flex h-full items-center gap-4 px-5 py-4 transition-colors duration-150 hover:bg-muted"
              >
                <Icon className="h-6 w-6 shrink-0 text-primary" strokeWidth={1.75} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block font-display text-lg font-semibold text-foreground">
                    {label}
                  </span>
                  <span className="block truncate text-sm text-muted-foreground">{detail}</span>
                </span>
                <ChevronRight
                  className="h-5 w-5 shrink-0 text-subtle-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                  aria-hidden
                />
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:items-start">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>Veículo</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-5 xl:grid-cols-3">
              {vehicleFields.map(([label, value]) => (
                <div
                  key={label}
                  className={cn("min-w-0", label === "Chassi" && "col-span-2 xl:col-span-1")}
                >
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="mt-0.5 break-words text-[15px] font-medium text-foreground">
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle>Cliente</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5 text-[15px]">
            <p className="font-medium">{inspection.client_name}</p>
            {hasLaudoValue(inspection.client_document) && (
              <p className="text-muted-foreground">{redactDocument(inspection.client_document)}</p>
            )}
            {inspection.client_phone && (
              <p className="text-muted-foreground">{redactPhone(inspection.client_phone)}</p>
            )}
            {inspection.client_email && (
              <p className="text-muted-foreground">{redactEmail(inspection.client_email)}</p>
            )}
          </CardContent>
        </Card>
      </div>

      {inspection.opinion && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>Parecer</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm font-medium">{inspection.opinion.replace(/_/g, " ")}</p>
            {inspection.technical_notes && (
              <p className="mt-2 text-sm text-muted-foreground">{inspection.technical_notes}</p>
            )}
          </CardContent>
        </Card>
      )}

      {photos.length > 0 && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>Fotos ({photos.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
              {photos.slice(0, 6).map((photo) => (
                <div key={photo.id} className="relative aspect-square overflow-hidden rounded-lg bg-muted">
                  <PhotoSyncBadge photo={photo} className="absolute inset-x-1 bottom-1" />
                  {photo.public_url && (
                    <img
                      src={photo.public_url}
                      alt={photo.category}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  )}
                </div>
              ))}
            </div>
            <Button asChild variant="ghost" className="mt-2 px-0">
              <Link to={ROUTES.inspectionPhotos(inspection.id)}>Ver todas</Link>
            </Button>
          </CardContent>
        </Card>
      )}


      <PermissionGuard permission="inspections.read.all">
        {inspection.internal_notes && (
          <Card className="border-warning-border bg-warning-subtle">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm text-warning">
                Comentários internos
              </CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm">{inspection.internal_notes}</p>
            </CardContent>
          </Card>
        )}
      </PermissionGuard>
    </div>
  );
}
