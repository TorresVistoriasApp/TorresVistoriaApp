import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, FileDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { catalogRetryAction } from "@/app/torres/torres-catalog";
import { useDiscardGuard } from "@/app/torres/torres-discard-guard";
import { describeInspectionError, inspectionQueryOptions, isInspectionNotFound } from "@/app/torres/torres-inspection-detail";
import {
  assessmentDraftError,
  assessmentDraftOf,
  describeLaudoError,
  isAssessmentDirty,
  laudoFileName,
  laudoQueryOptions,
  OPINION_LABELS,
  requirementLink,
  shouldReloadAfterCompletionError,
  torresLaudoQueryKey,
  type AssessmentDraft,
} from "@/app/torres/torres-inspection-laudo";
import { saveReportFile } from "@/app/torres/torres-inspection-report";
import { TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import { ROUTES } from "@/config/routes";
import {
  createTorresVistoriaApi,
  TORRES_INSPECTION_OPINIONS,
  TORRES_TECHNICAL_NOTES_LIMITS,
  type TorresInspection,
  type TorresLaudo,
  type TorresLaudoOverview,
  type TorresVistoriaApi,
} from "@/infra/torres-api";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { ConfirmDialog } from "@/shared/components/confirm-dialog";
import { EmptyState } from "@/shared/components/empty-state";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PageHeader } from "@/shared/components/page-header";
import { formatDateTime } from "@/shared/lib/formatters";
import { selectInputClass } from "@/shared/lib/form-styles";
import { useToast } from "@/shared/hooks/use-toast";
import { Button } from "@/shared/ui/button";

/**
 * Laudo e conclusão da vistoria (P1.6.10): avaliação técnica (parecer e observações), o que falta para concluir (com
 * o caminho para corrigir), a conclusão com confirmação e o laudo emitido para baixar. A API decide: os requisitos
 * vêm dela e a conclusão é conferida de novo no servidor e no banco. Nada do laudo fica guardado no aparelho.
 */
export function TorresInspectionLaudoPage() {
  const { id = "" } = useParams();
  return (
    <div className="min-w-0 space-y-6">
      <Button asChild variant="outline" size="sm">
        <Link to={ROUTES.inspection(id)}>
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Voltar para a vistoria
        </Link>
      </Button>
      <LaudoLoader key={id} inspectionId={id} />
    </div>
  );
}

function LaudoLoader({ inspectionId }: { inspectionId: string }) {
  const { revalidate } = useTorresAuth();
  const [api] = useState(() => createTorresVistoriaApi());
  const inspection = useQuery({ ...inspectionQueryOptions(api, inspectionId), refetchOnMount: "always" });
  const overview = useQuery({ ...laudoQueryOptions(api, inspectionId), enabled: Boolean(inspection.data) && !inspection.error });
  const error = inspection.error ?? overview.error;
  const retry = () => {
    if (catalogRetryAction(error) === "revalidate") return void revalidate();
    void (inspection.error ? inspection.refetch() : overview.refetch());
  };

  if (isInspectionNotFound(error)) {
    return (
      <div role="alert">
        <EmptyState title="Vistoria não encontrada" description="Ela pode ter sido excluída ou não estar disponível para a sua conta nesta empresa." />
      </div>
    );
  }
  if (error) {
    return (
      <div className="surface space-y-4 p-6">
        <p role="alert" className="text-sm text-destructive">
          {inspection.error ? describeInspectionError(inspection.error) : "Não foi possível carregar o laudo da vistoria."}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          Tentar novamente
        </Button>
      </div>
    );
  }
  if (!inspection.data || !overview.data) return <LoadingSpinner label="Carregando laudo…" />;
  return (
    <LaudoEditor
      api={api}
      inspection={inspection.data}
      overview={overview.data}
      reload={async () => {
        await Promise.all([inspection.refetch(), overview.refetch()]);
      }}
    />
  );
}

interface LaudoEditorProps {
  api: TorresVistoriaApi;
  inspection: TorresInspection;
  overview: TorresLaudoOverview;
  reload: () => Promise<void>;
}

function LaudoEditor({ api, inspection, overview, reload }: LaudoEditorProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [draft, setDraft] = useState<AssessmentDraft>(() => assessmentDraftOf(overview));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [confirming, setConfirming] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<unknown>(null);
  const shown = useRef(overview.assessment.rowVersion);
  const dirty = overview.editable && isAssessmentDirty(draft, overview);
  const guard = useDiscardGuard(dirty || completing, completing ? "A conclusão está em andamento. Se você sair agora, confira o resultado ao voltar." : "O parecer e as observações técnicas ainda não foram salvos.", {
    title: completing ? "Interromper a conclusão?" : "Descartar a avaliação técnica?",
    cancelLabel: completing ? "Continuar aqui" : "Continuar editando",
  });

  // Outra versão chegou do servidor (recarga depois de conflito): a tela passa a mostrar o que está gravado.
  useEffect(() => {
    if (overview.assessment.rowVersion !== shown.current) {
      shown.current = overview.assessment.rowVersion;
      setDraft(assessmentDraftOf(overview));
    }
  }, [overview]);

  const localError = assessmentDraftError(draft);

  async function save() {
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await api.saveInspectionAssessment(inspection.id, {
        opinion: draft.opinion === "" ? null : draft.opinion,
        technicalNotes: draft.technicalNotes.trim() === "" ? null : draft.technicalNotes,
        rowVersion: overview.assessment.rowVersion,
      });
      shown.current = saved.assessment.rowVersion;
      setDraft(assessmentDraftOf(saved));
      queryClient.setQueryData(torresLaudoQueryKey(inspection.id), saved);
      toast({ title: "Avaliação técnica salva." });
    } catch (error) {
      setSaveError(error);
      if (shouldReloadAfterCompletionError(error)) await reload();
    } finally {
      setSaving(false);
    }
  }

  async function complete() {
    setConfirming(false);
    setCompleting(true);
    setCompleteError(null);
    try {
      const done = await api.completeInspection(inspection.id, inspection.rowVersion);
      await queryClient.invalidateQueries({ queryKey: TORRES_INSPECTIONS_QUERY_KEY });
      await reload();
      toast({ title: "Vistoria concluída.", description: `Laudo nº ${done.laudo.laudoNumber} emitido.` });
    } catch (error) {
      setCompleteError(error);
      if (shouldReloadAfterCompletionError(error)) await reload();
    } finally {
      setCompleting(false);
    }
  }

  const missing = overview.requirements.missing;
  const canComplete = overview.editable && overview.requirements.ready && !dirty && !saving && !completing;

  return (
    <>
      <PageHeader
        title={`Laudo — Vistoria nº ${inspection.number}`}
        description={overview.editable ? "Avalie a vistoria e conclua para emitir o laudo oficial." : "Vistoria fora de rascunho: somente consulta."}
        testId="laudo-vistoria-heading"
        actions={<VistoriaStatusBadge status={inspection.status} />}
      />
      {overview.laudo ? <IssuedLaudoCard api={api} inspection={inspection} laudo={overview.laudo} /> : null}
      <AssessmentSection
        editable={overview.editable}
        draft={draft}
        onChange={setDraft}
        saving={saving}
        dirty={dirty}
        localError={localError}
        error={saveError}
        onSave={() => void save()}
        assessment={overview.assessment}
      />
      {overview.editable ? (
        <section aria-labelledby="concluir-titulo" className="surface space-y-4 p-6">
          <h2 id="concluir-titulo" className="text-base font-bold text-foreground">
            Concluir e emitir o laudo
          </h2>
          {missing.length > 0 ? (
            <div className="space-y-2">
              <p className="text-sm text-foreground">Ainda falta, para concluir:</p>
              <ul className="space-y-2" aria-label="Pendências para concluir">
                {missing.map((item) => {
                  const link = requirementLink(item, inspection.id);
                  return (
                    <li key={item.code} data-requirement={item.code} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-foreground">
                      <span>{item.message}</span>
                      {link ? (
                        <Link to={link.to} className="font-semibold text-primary underline-offset-2 hover:underline">
                          {link.label}
                        </Link>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <p className="flex items-center gap-2 text-sm text-foreground">
              <CheckCircle2 aria-hidden className="h-4 w-4 text-green-600" />
              Tudo pronto: dados, checklist, fotos e avaliação técnica.
            </p>
          )}
          {dirty ? <p className="text-sm text-muted-foreground">Salve a avaliação técnica antes de concluir.</p> : null}
          {completeError ? (
            <p role="alert" className="text-sm text-destructive">
              {describeLaudoError(completeError)}
            </p>
          ) : null}
          {completing ? (
            <p role="status" className="text-sm text-muted-foreground">
              Concluindo e emitindo o laudo… isso pode levar alguns segundos.
            </p>
          ) : null}
          <Button type="button" disabled={!canComplete} onClick={() => setConfirming(true)}>
            {completing ? "Concluindo…" : "Concluir vistoria e emitir laudo"}
          </Button>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title="Concluir a vistoria?"
            description="O laudo oficial é emitido e guardado. Depois disso, dados, checklist, fotos e avaliação técnica não podem mais ser alterados."
            confirmLabel="Concluir e emitir laudo"
            cancelLabel="Voltar"
            loading={completing}
            onConfirm={() => void complete()}
          />
        </section>
      ) : !overview.laudo ? (
        <p role="status" className="surface p-6 text-sm text-muted-foreground">
          Esta vistoria não está em rascunho e não tem laudo emitido.
        </p>
      ) : null}
      {guard.dialog}
    </>
  );
}

interface AssessmentSectionProps {
  editable: boolean;
  draft: AssessmentDraft;
  onChange: (draft: AssessmentDraft) => void;
  saving: boolean;
  dirty: boolean;
  localError: string | null;
  error: unknown;
  onSave: () => void;
  assessment: TorresLaudoOverview["assessment"];
}

function AssessmentSection({ editable, draft, onChange, saving, dirty, localError, error, onSave, assessment }: AssessmentSectionProps) {
  const titleId = useId();
  const opinionId = useId();
  const notesId = useId();
  const notesLength = [...draft.technicalNotes.trim()].length;
  if (!editable) {
    return (
      <section aria-labelledby={titleId} className="surface space-y-3 p-6">
        <h2 id={titleId} className="text-base font-bold text-foreground">
          Avaliação técnica
        </h2>
        <dl className="grid gap-4 sm:grid-cols-2">
          <div>
            <dt className="text-xs font-semibold text-muted-foreground">Parecer técnico</dt>
            <dd className="mt-1 text-sm font-medium text-foreground">{assessment.opinion ? OPINION_LABELS[assessment.opinion] : "Não informado"}</dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-xs font-semibold text-muted-foreground">Observações técnicas</dt>
            <dd className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">{assessment.technicalNotes ?? "Não informado"}</dd>
          </div>
        </dl>
      </section>
    );
  }
  return (
    <section aria-labelledby={titleId} className="surface space-y-4 p-6">
      <h2 id={titleId} className="text-base font-bold text-foreground">
        Avaliação técnica
      </h2>
      <div className="space-y-1">
        <label htmlFor={opinionId} className="text-sm font-semibold text-foreground">
          Parecer técnico
        </label>
        <select
          id={opinionId}
          className={selectInputClass}
          value={draft.opinion}
          disabled={saving}
          onChange={(event) => onChange({ ...draft, opinion: event.target.value as AssessmentDraft["opinion"] })}
        >
          <option value="">Selecione o parecer</option>
          {TORRES_INSPECTION_OPINIONS.map((opinion) => (
            <option key={opinion} value={opinion}>
              {OPINION_LABELS[opinion]}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1">
        <label htmlFor={notesId} className="text-sm font-semibold text-foreground">
          Observações técnicas
        </label>
        <textarea
          id={notesId}
          value={draft.technicalNotes}
          disabled={saving}
          rows={6}
          maxLength={TORRES_TECHNICAL_NOTES_LIMITS.max + 200}
          aria-describedby={`${notesId}-ajuda`}
          onChange={(event) => onChange({ ...draft, technicalNotes: event.target.value })}
          className="w-full resize-y rounded-md border border-border bg-card px-3 py-2 text-sm"
        />
        <p id={`${notesId}-ajuda`} className="text-xs text-muted-foreground">
          Mínimo de {TORRES_TECHNICAL_NOTES_LIMITS.completionMin} caracteres para concluir · {notesLength}/{TORRES_TECHNICAL_NOTES_LIMITS.max}
        </p>
      </div>
      {localError ? (
        <p role="alert" className="text-sm text-destructive">
          {localError}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {describeLaudoError(error)}
        </p>
      ) : null}
      <Button type="button" variant="outline" disabled={!dirty || saving || localError !== null} onClick={onSave}>
        {saving ? "Salvando…" : "Salvar avaliação técnica"}
      </Button>
    </section>
  );
}

function IssuedLaudoCard({ api, inspection, laudo }: { api: Pick<TorresVistoriaApi, "downloadInspectionLaudo">; inspection: TorresInspection; laudo: TorresLaudo }) {
  const titleId = useId();
  const [state, setState] = useState<{ status: "idle" | "downloading" | "done" } | { status: "failed"; error: unknown }>({ status: "idle" });
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function download() {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setState({ status: "downloading" });
    try {
      const file = await api.downloadInspectionLaudo(inspection.id, { signal: current.signal });
      if (current.signal.aborted) return;
      saveReportFile(file, laudoFileName(inspection));
      setState({ status: "done" });
    } catch (error) {
      if (!current.signal.aborted) setState({ status: "failed", error });
    }
  }

  return (
    <section aria-labelledby={titleId} className="surface space-y-3 p-6">
      <h2 id={titleId} className="text-base font-bold text-foreground">
        Laudo emitido
      </h2>
      <dl className="grid gap-4 sm:grid-cols-3">
        <div>
          <dt className="text-xs font-semibold text-muted-foreground">Número do laudo</dt>
          <dd className="mt-1 text-sm font-medium text-foreground">{laudo.laudoNumber}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold text-muted-foreground">Código de verificação</dt>
          <dd className="mt-1 break-all text-sm font-medium text-foreground">{laudo.verificationCode}</dd>
        </div>
        <div>
          <dt className="text-xs font-semibold text-muted-foreground">Emitido em</dt>
          <dd className="mt-1 text-sm font-medium text-foreground">{formatDateTime(laudo.issuedAt)}</dd>
        </div>
      </dl>
      {state.status === "failed" ? (
        <p role="alert" className="text-sm text-destructive">
          {describeLaudoError(state.error)}
        </p>
      ) : null}
      {state.status === "done" ? (
        <p role="status" className="text-sm text-foreground">
          Download do laudo iniciado.
        </p>
      ) : null}
      <Button type="button" variant="outline" size="sm" disabled={state.status === "downloading"} onClick={() => void download()}>
        <FileDown aria-hidden className="mr-2 h-4 w-4" />
        {state.status === "downloading" ? "Baixando laudo…" : "Baixar laudo (PDF)"}
      </Button>
    </section>
  );
}

/** Resumo no detalhe da vistoria: situação do laudo e o caminho para a tela do laudo. */
export function InspectionLaudoSummary({ api, inspection }: { api: TorresVistoriaApi; inspection: Pick<TorresInspection, "id" | "status"> }) {
  const titleId = useId();
  const query = useQuery(laudoQueryOptions(api, inspection.id));
  const overview = query.data;
  return (
    <section aria-labelledby={titleId} className="surface space-y-3 p-6">
      <h2 id={titleId} className="text-base font-bold text-foreground">
        Laudo
      </h2>
      {query.error ? (
        <p role="alert" className="text-sm text-destructive">
          Não foi possível carregar a situação do laudo.
        </p>
      ) : !overview ? (
        <p role="status" className="text-sm text-muted-foreground">
          Carregando laudo…
        </p>
      ) : overview.laudo ? (
        <p className="text-sm text-foreground">
          Laudo nº {overview.laudo.laudoNumber} emitido em {formatDateTime(overview.laudo.issuedAt)}.
        </p>
      ) : overview.editable ? (
        <p className="text-sm text-foreground">
          {overview.requirements.ready
            ? "Pronta para concluir e emitir o laudo."
            : `${overview.requirements.missing.length} ${overview.requirements.missing.length === 1 ? "pendência" : "pendências"} para concluir.`}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">Sem laudo emitido.</p>
      )}
      <Button asChild size="sm" variant={overview?.editable ? "default" : "outline"}>
        <Link to={ROUTES.inspectionReport(inspection.id)}>{overview?.laudo ? "Ver laudo" : "Avaliar e concluir"}</Link>
      </Button>
    </section>
  );
}
