import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { catalogRetryAction } from "@/app/torres/torres-catalog";
import { useDiscardGuard } from "@/app/torres/torres-discard-guard";
import {
  checkChecklistCompletion,
  checklistQueryOptions,
  createChecklistEditor,
  effectiveAnswer,
  hasUnsavedChecklist,
  normalizeChecklistNotes,
  summarizeChecklistState,
  torresChecklistQueryKey,
  type ChecklistBlock,
  type ChecklistEditor,
  type ChecklistItemState,
  type ChecklistSummary,
} from "@/app/torres/torres-inspection-checklist";
import { inspectionQueryOptions } from "@/app/torres/torres-inspection-detail";
import { InspectionDetailView } from "@/app/torres/torres-inspection-detail-page";
import { ROUTES } from "@/config/routes";
import { createTorresVistoriaApi, type TorresChecklist, type TorresVistoriaApi } from "@/infra/torres-api";
import { ChecklistIssuePicker } from "@/modules/torres-vistoria/components/checklist/checklist-issue-picker";
import { ChecklistStatusToggle } from "@/modules/torres-vistoria/components/checklist/checklist-status-toggle";
import {
  formatChecklistIssueNotes,
  getChecklistIssueOptions,
  parseChecklistIssueNotes,
} from "@/modules/torres-vistoria/domain/checklist/checklist-issue-options";
import { getChecklistStatusLabel, getChecklistStatusMeta } from "@/modules/torres-vistoria/domain/checklist/checklist-status";
import { PageHeader } from "@/shared/components/page-header";
import { useToast } from "@/shared/hooks/use-toast";
import { cn } from "@/shared/lib/utils";
import { Button } from "@/shared/ui/button";

const DISCARD_TEXTS = { title: "Sair do checklist?", cancelLabel: "Continuar no checklist" };

/** Checklist de uma vistoria da empresa da sessão (P1.6.5). Cada resposta é salva sozinha, no servidor. */
export function TorresInspectionChecklistPage() {
  const { id = "" } = useParams();
  return (
    <div className="min-w-0 space-y-6">
      <Button asChild variant="outline" size="sm">
        <Link to={ROUTES.inspection(id)}>
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Voltar para a vistoria
        </Link>
      </Button>
      <ChecklistLoader key={id} id={id} />
    </div>
  );
}

/**
 * Busca o checklist sempre no servidor (o guardado pode estar velho) e entrega UMA versão ao editor. Depois disso a
 * consulta fica desligada: nenhuma atualização em segundo plano troca as respostas de quem está preenchendo.
 */
function ChecklistLoader({ id }: { id: string }) {
  const { revalidate } = useTorresAuth();
  const queryClient = useQueryClient();
  const [api] = useState(() => createTorresVistoriaApi());
  const [opened, setOpened] = useState<TorresChecklist | null>(null);
  const query = useQuery({ ...checklistQueryOptions(api, id), staleTime: 0, refetchOnMount: "always", enabled: opened === null });
  if (opened === null && query.isFetchedAfterMount && query.isSuccess) setOpened(query.data);
  // Ao sair, o detalhe e a próxima abertura releem o que foi salvo.
  useEffect(() => () => void queryClient.invalidateQueries({ queryKey: torresChecklistQueryKey(id) }), [queryClient, id]);

  if (opened === null) {
    return (
      <InspectionDetailView
        data={undefined}
        error={query.error}
        currentAccountId={null}
        onRetry={() => void (catalogRetryAction(query.error) === "revalidate" ? revalidate() : query.refetch())}
      />
    );
  }
  return <ChecklistForm api={api} checklist={opened} />;
}

function ChecklistForm({ api, checklist }: { api: TorresVistoriaApi; checklist: TorresChecklist }) {
  const { revalidate } = useTorresAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const [editor] = useState<ChecklistEditor>(() => createChecklistEditor(api, checklist));
  // Reversível: o StrictMode monta, desmonta e monta de novo o mesmo componente em desenvolvimento.
  useEffect(() => {
    editor.resume();
    return () => editor.dispose();
  }, [editor]);
  const state = useSyncExternalStore(editor.subscribe, editor.getState, editor.getState);
  const inspection = useQuery(inspectionQueryOptions(api, checklist.inspectionId));
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [notice, setNotice] = useState<ChecklistNotice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  const unsaved = hasUnsavedChecklist(state);
  const sending = state.categories.some((category) => category.items.some((item) => item.sending));
  const guard = useDiscardGuard(
    unsaved,
    sending
      ? "Há respostas sendo salvas. Se você sair agora, elas podem ser salvas mesmo assim: confira ao voltar."
      : "Há respostas que ainda não foram salvas e serão perdidas.",
    DISCARD_TEXTS,
  );
  const summary = summarizeChecklistState(state);
  const writable = state.editable && state.blocked === null;

  const conclude = () => {
    const result = checkChecklistCompletion(state);
    if (result.ok) {
      toast({ title: "Checklist completo.", type: "success" });
      void navigate(ROUTES.inspection(state.inspectionId));
      return;
    }
    if (result.reason === "incomplete") setOnlyOpen(true);
    setNotice(result.reason === "unsaved" ? { kind: "unsaved" } : { kind: "incomplete", pending: result.pending, missingNotes: result.missingNotes });
  };

  const number = inspection.data?.number;
  return (
    <>
      <PageHeader
        title={number ? `Checklist da vistoria nº ${number}` : "Checklist da vistoria"}
        description={
          state.editable
            ? "Cada resposta é salva assim que você escolhe; a observação, ao sair do campo. Para concluir, avalie todos os itens."
            : "Somente para consulta: só rascunhos recebem respostas."
        }
        testId="checklist-heading"
      />
      <ChecklistBlockView block={state.blocked} onSession={() => void revalidate()} />
      <ChecklistSummaryView summary={summary} unsaved={unsaved} />
      <ChecklistNoticeView ref={noticeRef} notice={notice} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex items-center gap-2 text-sm text-foreground">
          <input type="checkbox" checked={onlyOpen} onChange={(event) => setOnlyOpen(event.target.checked)} />
          Mostrar só pendências e apontamentos sem observação
        </label>
      </div>
      {state.categories.map((category) => {
        const items = onlyOpen ? category.items.filter(needsAttention) : category.items;
        if (items.length === 0) return null;
        return (
          <ChecklistCategoryView key={category.key} label={category.label} description={category.description} items={items} total={category.items.length}>
            {items.map((item) => (
              <ChecklistItemView key={item.name} item={item} disabled={!writable} editor={editor} />
            ))}
          </ChecklistCategoryView>
        );
      })}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button asChild variant="outline">
          <Link to={ROUTES.inspection(state.inspectionId)}>Voltar para a vistoria</Link>
        </Button>
        {state.editable ? (
          <Button type="button" onClick={conclude} disabled={state.blocked !== null}>
            Concluir checklist
          </Button>
        ) : null}
      </div>
      {guard.dialog}
    </>
  );
}

const needsAttention = (item: ChecklistItemState) => {
  const answer = effectiveAnswer(item);
  return answer.status === "PENDENTE" || (answer.status === "NAO_CONFORME" && !answer.notes?.trim()) || item.problem !== null || item.local !== null;
};

export type ChecklistNotice = { kind: "unsaved" } | { kind: "incomplete"; pending: number; missingNotes: number };

export function ChecklistNoticeView({ notice, ref }: { notice: ChecklistNotice | null; ref?: RefObject<HTMLDivElement | null> }) {
  if (!notice) return null;
  const parts =
    notice.kind === "unsaved"
      ? ["Há respostas ainda não salvas. Aguarde a confirmação ou resolva os itens indicados antes de concluir."]
      : [
          notice.pending > 0 ? `${notice.pending === 1 ? "1 item pendente" : `${notice.pending} itens pendentes`}.` : null,
          notice.missingNotes > 0
            ? `${notice.missingNotes === 1 ? "1 item com apontamento precisa" : `${notice.missingNotes} itens com apontamento precisam`} de observação.`
            : null,
        ].filter((part): part is string => part !== null);
  return (
    <div ref={ref} tabIndex={-1} role="alert" className="surface scroll-mt-32 space-y-1 border-warning/40 p-5 focus-visible:outline-none">
      <p className="text-sm font-semibold text-foreground">Ainda não dá para concluir o checklist.</p>
      {parts.map((part) => (
        <p key={part} className="text-sm text-muted-foreground">
          {part}
        </p>
      ))}
    </div>
  );
}

export function ChecklistBlockView({ block, onSession }: { block: ChecklistBlock | null; onSession: () => void }) {
  if (!block) return null;
  return (
    <div role="alert" className="surface space-y-3 border-warning/40 p-5">
      <p className="text-sm font-medium text-foreground">{block.message}</p>
      {block.reason === "session" ? (
        <>
          <p className="text-xs text-muted-foreground">Se a sessão tiver terminado, o que está nesta tela será descartado ao verificar.</p>
          <Button type="button" variant="outline" size="sm" onClick={onSession}>
            Verificar minha sessão
          </Button>
        </>
      ) : null}
    </div>
  );
}

export function ChecklistSummaryView({ summary, unsaved }: { summary: ChecklistSummary; unsaved: boolean }) {
  const evaluated = summary.total - summary.pending;
  return (
    <section aria-label="Resumo do checklist" className="surface space-y-2 p-5">
      <p className="text-sm font-semibold text-foreground">
        {evaluated} de {summary.total} itens avaliados
        {summary.complete && !unsaved ? " · checklist completo" : ""}
      </p>
      <p role="status" className="text-sm text-muted-foreground">
        {[
          `${summary.pending} pendente${summary.pending === 1 ? "" : "s"}`,
          `${summary.conforme} aprovado${summary.conforme === 1 ? "" : "s"}`,
          `${summary.naoConforme} com apontamento`,
          `${summary.naoAplicavel} não avaliado${summary.naoAplicavel === 1 ? "" : "s"}`,
          summary.missingNotes > 0 ? `${summary.missingNotes} sem observação` : null,
          unsaved ? "há respostas não salvas" : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
    </section>
  );
}

function ChecklistCategoryView({ label, description, items, total, children }: { label: string; description: string; items: readonly ChecklistItemState[]; total: number; children: ReactNode }) {
  const titleId = useId();
  const evaluated = items.filter((item) => effectiveAnswer(item).status !== "PENDENTE").length;
  return (
    <section aria-labelledby={titleId} className="surface space-y-4 p-5 sm:p-6">
      <div>
        <h2 id={titleId} className="text-base font-bold text-foreground">
          {label}
        </h2>
        <p className="text-sm text-muted-foreground">
          {description} {items.length === total ? `${evaluated}/${total} avaliados.` : ""}
        </p>
      </div>
      <ul className="space-y-3">{children}</ul>
    </section>
  );
}

/** Um item: status, apontamentos/observação e o estado do salvamento. */
export function ChecklistItemView({ item, disabled, editor }: { item: ChecklistItemState; disabled: boolean; editor: Pick<ChecklistEditor, "edit" | "commit" | "keepMine" | "useServer" | "retry"> }) {
  const answer = effectiveAnswer(item);
  const titleId = useId();
  const notesId = useId();
  const isIssue = answer.status === "NAO_CONFORME";
  const options = getChecklistIssueOptions(item.category, item.name);
  const parsed = parseChecklistIssueNotes(item.category, item.name, answer.notes);
  const [showNotes, setShowNotes] = useState(() => Boolean(answer.notes?.trim()));
  const meta = getChecklistStatusMeta(answer.status);
  const edit = (status: typeof answer.status, notes: string | null, send = true) => editor.edit(item.category, item.name, { status, notes }, { send });
  const missingNotes = isIssue && !answer.notes?.trim();

  return (
    <li aria-labelledby={titleId} className={cn("rounded-lg border p-3 sm:p-4", meta.itemCard)}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p id={titleId} className="text-sm font-semibold text-foreground">
            {item.name}
          </p>
          <p className="text-xs text-muted-foreground">{item.criteria}</p>
          <p className="mt-1 text-xs font-medium text-foreground">{getChecklistStatusLabel(answer.status)}</p>
        </div>
        <ChecklistStatusToggle
          value={answer.status}
          disabled={disabled}
          className="shrink-0"
          onChange={(status) => edit(status as typeof answer.status, status === "NAO_CONFORME" || showNotes ? answer.notes : null)}
        />
      </div>

      {isIssue ? (
        <div className="mt-3">
          <ChecklistIssuePicker
            itemId={`${item.category}-${item.name}`}
            options={options}
            selectedCodes={parsed.issueCodes}
            manualObservation={parsed.manualObservation}
            disabled={disabled}
            showValidation={missingNotes}
            onToggleCode={(code) => {
              const codes = parsed.issueCodes.includes(code) ? parsed.issueCodes.filter((entry) => entry !== code) : [...parsed.issueCodes, code];
              edit("NAO_CONFORME", formatChecklistIssueNotes(item.category, item.name, codes, parsed.manualObservation));
            }}
            onManualChange={(manual) => edit("NAO_CONFORME", formatChecklistIssueNotes(item.category, item.name, parsed.issueCodes, manual), false)}
            onManualBlur={() => editor.commit(item.category, item.name)}
          />
          {missingNotes ? <p className="mt-1 text-xs font-medium text-warning">Informe o apontamento identificado.</p> : null}
        </div>
      ) : answer.status !== "PENDENTE" ? (
        showNotes ? (
          <div className="mt-3 space-y-1">
            <label htmlFor={notesId} className="text-xs font-medium text-foreground">
              Observação
            </label>
            <textarea
              id={notesId}
              value={answer.notes ?? ""}
              disabled={disabled}
              rows={2}
              maxLength={1000}
              onChange={(event) => edit(answer.status, event.target.value, false)}
              onBlur={() => editor.commit(item.category, item.name)}
              className="w-full resize-y rounded-md border border-border bg-card px-2 py-1.5 text-sm"
            />
          </div>
        ) : (
          <button type="button" disabled={disabled} onClick={() => setShowNotes(true)} className="mt-2 text-xs font-medium text-muted-foreground underline">
            Adicionar observação
          </button>
        )
      ) : null}

      {answer.status !== "PENDENTE" && !disabled ? (
        <button type="button" onClick={() => edit("PENDENTE", null)} className="mt-2 block text-xs font-medium text-muted-foreground underline">
          Voltar para pendente
        </button>
      ) : null}

      <ItemSaveState item={item} editor={editor} disabled={disabled} />
    </li>
  );
}

function ItemSaveState({ item, editor, disabled }: { item: ChecklistItemState; editor: Pick<ChecklistEditor, "keepMine" | "useServer" | "retry">; disabled: boolean }) {
  const { problem } = item;
  if (item.sending) {
    return (
      <p role="status" className="mt-2 text-xs text-muted-foreground">
        Salvando…
      </p>
    );
  }
  if (problem?.kind === "conflict") {
    const current = problem.current;
    return (
      <div role="alert" className="mt-3 space-y-2 rounded-md border border-warning-border bg-warning-subtle p-3">
        <p className="text-sm font-semibold text-foreground">Este item foi alterado em outro lugar</p>
        <p className="text-sm text-muted-foreground">
          Valor atual: {getChecklistStatusLabel(current.status)}
          {current.notes ? ` — ${current.notes}` : ""}. Sua resposta não foi salva: escolha qual fica.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={disabled} onClick={() => editor.keepMine(item.category, item.name)}>
            Manter minha resposta
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => editor.useServer(item.category, item.name)}>
            Usar a do servidor
          </Button>
        </div>
      </div>
    );
  }
  if (problem) {
    return (
      <div role="alert" className="mt-2 space-y-1">
        <p className="text-xs font-medium text-destructive">{problem.message}</p>
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => editor.retry(item.category, item.name)}>
          Tentar de novo
        </Button>
      </div>
    );
  }
  if (item.local && normalizeChecklistNotes(item.local.notes) !== normalizeChecklistNotes(item.saved.notes) && item.local.status === item.saved.status) {
    return <p className="mt-2 text-xs text-muted-foreground">Observação ainda não salva: ela é salva ao sair do campo.</p>;
  }
  return null;
}

/** Resumo do checklist no detalhe da vistoria, com o caminho para preencher. */
export function InspectionChecklistCard({ inspectionId, checklist, error, onRetry }: { inspectionId: string; checklist: TorresChecklist | undefined; error: unknown; onRetry: () => void }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="surface space-y-3 p-6">
      <h2 id={titleId} className="text-base font-bold text-foreground">
        Checklist
      </h2>
      {error ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            Não foi possível carregar o checklist.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Tentar novamente
          </Button>
        </div>
      ) : !checklist ? (
        <p role="status" className="text-sm text-muted-foreground">
          Carregando checklist…
        </p>
      ) : (
        <>
          <p className="text-sm text-foreground">
            {checklist.summary.total - checklist.summary.pending} de {checklist.summary.total} itens avaliados ·{" "}
            {checklist.summary.complete
              ? "checklist completo"
              : [
                  checklist.summary.pending > 0 ? `${checklist.summary.pending} pendente${checklist.summary.pending === 1 ? "" : "s"}` : null,
                  checklist.summary.missingNotes > 0 ? `${checklist.summary.missingNotes} apontamento(s) sem observação` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </p>
          <Button asChild size="sm" variant={checklist.editable ? "default" : "outline"}>
            <Link to={ROUTES.inspectionChecklist(inspectionId)}>{checklist.editable ? "Preencher checklist" : "Ver checklist"}</Link>
          </Button>
        </>
      )}
    </section>
  );
}
