import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from "react";
import { useForm, type Resolver } from "react-hook-form";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { activeInspectionTypesQueryOptions, catalogRetryAction, describeCatalogError } from "@/app/torres/torres-catalog";
import { useDiscardGuard } from "@/app/torres/torres-discard-guard";
import {
  describeConflictValue,
  INSPECTION_FIELD_LABELS,
  loadInspectionConflict,
  pendingConflicts,
  resolveInspectionConflict,
  type InspectionConflictChoice,
  type InspectionConflictChoices,
  type InspectionConflictReview,
} from "@/app/torres/torres-inspection-conflict";
import { inspectionQueryOptions } from "@/app/torres/torres-inspection-detail";
import { InspectionDetailView } from "@/app/torres/torres-inspection-detail-page";
import { createInspectionEditor, type InspectionEditOutcome } from "@/app/torres/torres-inspection-edit";
import { TorresInspectionFields, type InspectionTypesState } from "@/app/torres/torres-inspection-fields";
import { InspectionPhotosSummary } from "@/app/torres/torres-inspection-photos-page";
import { toInspectionForm, type InspectionFormErrors, type InspectionFormValues } from "@/app/torres/torres-inspection-form";
import { TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import { ROUTES } from "@/config/routes";
import { createTorresVistoriaApi, INSPECTION_CONTENT_FIELDS, type TorresInspection, type TorresVistoriaApi } from "@/infra/torres-api";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { PageHeader } from "@/shared/components/page-header";
import { useToast } from "@/shared/hooks/use-toast";
import { Button } from "@/shared/ui/button";

const DISCARD_TEXTS = { title: "Descartar as alterações?", cancelLabel: "Continuar editando" };

/** Edição de um rascunho da empresa da sessão (P1.6.4.4). O que é digitado vive só neste formulário. */
export function TorresInspectionEditPage() {
  const { id = "" } = useParams();
  return (
    <div className="min-w-0 space-y-6">
      <Button asChild variant="outline" size="sm">
        <Link to={ROUTES.inspection(id)}>
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Voltar para a vistoria
        </Link>
      </Button>
      <InspectionEditLoader key={id} id={id} />
    </div>
  );
}

/**
 * Busca a vistoria sempre no servidor (a do cache pode ter versão antiga) e entrega UMA versão ao formulário. Depois
 * disso a consulta fica desligada: nenhuma atualização troca a versão nem os dados por baixo de quem está digitando.
 */
function InspectionEditLoader({ id }: { id: string }) {
  const { revalidate } = useTorresAuth();
  const [api] = useState(() => createTorresVistoriaApi());
  const [opened, setOpened] = useState<TorresInspection | null>(null);
  const query = useQuery({ ...inspectionQueryOptions(api, id), refetchOnMount: "always", enabled: opened === null });
  if (opened === null && query.isFetchedAfterMount && query.isSuccess) setOpened(query.data);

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
  if (opened.status !== "DRAFT") return <InspectionNotEditable inspection={opened} />;
  return (
    <>
      <InspectionEditForm api={api} inspection={opened} />
      {/* Fotos (P1.6.7): enviadas uma a uma, à parte do formulário (não dependem de "Salvar"). */}
      <InspectionPhotosSummary api={api} inspectionId={opened.id} />
    </>
  );
}

export function InspectionNotEditable({ inspection }: { inspection: Pick<TorresInspection, "number" | "status"> }) {
  return (
    <>
      <PageHeader title={`Vistoria nº ${inspection.number}`} testId="editar-vistoria-heading" actions={<VistoriaStatusBadge status={inspection.status} />} />
      <p role="alert" className="surface p-6 text-sm text-muted-foreground">
        Só vistorias em rascunho podem ser editadas.
      </p>
    </>
  );
}

/** O que a tela diz depois de um envio que não salvou, ou depois de reconciliar com a versão atual. */
export type InspectionEditNotice =
  | Extract<InspectionEditOutcome, { status: "unchanged" | "refused" | "failed" | "conflict" }>
  /** `pending`: o formulário tem alterações a salvar sobre a versão atual. */
  | { status: "rebased"; pending: boolean };

/** Resolução de um conflito de versão (P1.6.4.5): busca da versão atual e decisões da pessoa. */
export type InspectionConflictState =
  | { phase: "loading" }
  | { phase: "failed"; message: string; sessionEnded: boolean }
  | { phase: "review"; review: InspectionConflictReview; choices: InspectionConflictChoices };

function InspectionEditForm({ api, inspection }: { api: TorresVistoriaApi; inspection: TorresInspection }) {
  const { revalidate } = useTorresAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [editor] = useState(() => createInspectionEditor(api, inspection));
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<InspectionEditNotice | null>(null);
  const [resolution, setResolution] = useState<InspectionConflictState | null>(null);
  /** Tipo da versão sobre a qual se edita: a opção dele aparece sempre. */
  const [baseTypeId, setBaseTypeId] = useState(inspection.inspectionTypeId);
  const noticeRef = useRef<HTMLDivElement>(null);
  const resolutionRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const fetching = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      fetching.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  /** As regras são as da preparação do envio. Nenhuma alteração não é erro de campo: é tratada no envio. */
  const resolver: Resolver<InspectionFormValues> = (values) => {
    const prepared = editor.prepare(values);
    if (prepared.ok || prepared.reason === "unchanged") return { values, errors: {} };
    return { values: {}, errors: Object.fromEntries(Object.entries(prepared.errors).map(([name, message]) => [name, { type: "validate", message }])) };
  };
  const { register, handleSubmit, getValues, setValue, setError, setFocus, reset, formState } = useForm<InspectionFormValues>({
    defaultValues: toInspectionForm(inspection),
    resolver,
  });
  const { errors, isDirty } = formState;
  const conflict = notice?.status === "conflict";
  // Do conflito até aplicar as decisões, os campos ficam como estão: as decisões valem para o que foi comparado.
  const resolving = resolution?.phase === "loading" || resolution?.phase === "review";
  const guard = useDiscardGuard(
    isDirty,
    sending
      ? "As alterações estão sendo salvas. Se você sair agora, elas podem ser salvas mesmo assim: confira na vistoria."
      : "As alterações feitas nesta tela não foram salvas e serão perdidas.",
    DISCARD_TEXTS,
  );

  const catalog = useQuery(activeInspectionTypesQueryOptions(api));
  const types: InspectionTypesState = catalog.isPending
    ? { status: "loading" }
    : catalog.isError
      ? {
          status: "error",
          message: describeCatalogError(catalog.error),
          onRetry: () => void (catalogRetryAction(catalog.error) === "revalidate" ? revalidate() : catalog.refetch()),
        }
      : { status: "ready", types: catalog.data };

  const showFieldErrors = (fieldErrors: InspectionFormErrors) => {
    for (const name of INSPECTION_CONTENT_FIELDS) if (fieldErrors[name]) setError(name, { type: "server", message: fieldErrors[name] });
  };
  /** Tipo recusado: a lista é recarregada e, se ele não estiver mais nela, volta o tipo que a vistoria já tem. */
  const reloadTypes = async () => {
    const { data, isSuccess } = await catalog.refetch();
    if (!mounted.current) return;
    if (!isSuccess || !data.some((type) => type.id === getValues("inspectionTypeId"))) {
      setValue("inspectionTypeId", toInspectionForm(editor.original()).inspectionTypeId, { shouldDirty: true });
    }
  };
  const finish = (outcome: InspectionEditOutcome) => {
    if (outcome.status === "saved" || outcome.status === "failed" || outcome.status === "conflict") {
      // Listagem e detalhe guardados estão (ou podem estar) desatualizados.
      void queryClient.invalidateQueries({ queryKey: TORRES_INSPECTIONS_QUERY_KEY });
    }
    // A pessoa saiu, ou a sessão mudou: nada desta tela aparece na seguinte.
    if (!mounted.current) return;
    setSending(false);
    switch (outcome.status) {
      case "saved":
        queryClient.setQueryData(inspectionQueryOptions(api, outcome.inspection.id).queryKey, outcome.inspection);
        guard.release();
        reset(toInspectionForm(outcome.inspection));
        toast({ title: "Alterações salvas.", type: "success" });
        void navigate(ROUTES.inspection(outcome.inspection.id), { replace: true });
        return;
      case "invalid":
        return showFieldErrors(outcome.errors);
      case "unchanged":
        // Diferença só de escrita (ex.: placa com hífen): volta ao texto salvo, e não há o que descartar.
        reset(toInspectionForm(editor.original()));
        return setNotice(outcome);
      case "refused":
        setNotice(outcome);
        showFieldErrors(outcome.errors);
        if (outcome.errors.inspectionTypeId) void reloadTypes();
        return;
      default:
        setNotice(outcome);
    }
  };

  /** Pedido da pessoa: busca a versão atual e compara. Nada é enviado. */
  const fetchCurrent = async () => {
    if (fetching.current) return;
    const controller = new AbortController();
    fetching.current = controller;
    setResolution({ phase: "loading" });
    const loaded = await loadInspectionConflict(api, editor.original(), getValues(), controller.signal);
    fetching.current = null;
    // A pessoa saiu, ou a sessão mudou: a resposta é descartada.
    if (!mounted.current || controller.signal.aborted) return;
    setResolution(loaded.status === "failed" ? { phase: "failed", message: loaded.message, sessionEnded: loaded.sessionEnded } : { phase: "review", review: loaded.review, choices: {} });
    resolutionRef.current?.focus();
  };
  const choose = (field: keyof InspectionFormValues, choice: InspectionConflictChoice) =>
    setResolution((state) => (state?.phase === "review" ? { ...state, choices: { ...state.choices, [field]: choice } } : state));
  /** Decisões completas: o formulário passa a ser o reconciliado, sobre a versão atual. Salvar continua com a pessoa. */
  const applyResolution = () => {
    if (resolution?.phase !== "review") return;
    const resolved = resolveInspectionConflict(resolution.review, resolution.choices);
    if (!resolved.ok || !editor.adopt(resolved.current)) return;
    const base = toInspectionForm(resolved.current);
    setBaseTypeId(resolved.current.inspectionTypeId);
    // A versão atual vira a referência do "não salvo": o que difere dela continua protegido contra descarte.
    reset(base);
    reset(resolved.values, { keepDefaultValues: true });
    setResolution(null);
    setNotice({ status: "rebased", pending: editor.prepare(resolved.values).ok || INSPECTION_CONTENT_FIELDS.some((name) => resolved.values[name] !== base[name]) });
  };

  const send = handleSubmit(async (values) => {
    const attempt = editor.save(values);
    if (!attempt) return; // clique repetido, ou conflito
    setSending(true);
    finish(await attempt);
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (conflict || resolving) return; // o aviso fica: sem resolver o conflito, esta tela não envia
    setNotice(null);
    setResolution(null);
    // Data ou hora pela metade chega vazia ao formulário: sem isto, apagaria em silêncio o valor salvo.
    const partial = [...event.currentTarget.elements].find((element): element is HTMLInputElement => element instanceof HTMLInputElement && element.validity.badInput);
    if (partial) {
      const name = partial.name as keyof InspectionFormValues;
      setError(name, { type: "validate", message: "Complete o preenchimento ou apague." });
      return setFocus(name);
    }
    void send(event);
  };

  const title = `Editar vistoria nº ${inspection.number}`;
  return (
    <>
      <PageHeader
        title={title}
        description="Altere o que precisar e salve. O que você não mudar continua como está."
        testId="editar-vistoria-heading"
        actions={<VistoriaStatusBadge status={inspection.status} />}
      />
      <InspectionEditNoticeView
        ref={noticeRef}
        notice={notice}
        onOpenCurrent={() => void navigate(ROUTES.inspection(inspection.id))}
        onSession={() => void revalidate()}
        {...(resolution === null ? { onFetchCurrent: () => void fetchCurrent() } : {})}
      />
      <InspectionConflictPanel
        ref={resolutionRef}
        state={resolution}
        typeNames={new Map(types.status === "ready" ? types.types.map((type) => [type.id, type.name] as const) : [])}
        onChoose={choose}
        onApply={applyResolution}
        onRetry={() => void fetchCurrent()}
        onOpenCurrent={() => void navigate(ROUTES.inspection(inspection.id))}
        onSession={() => void revalidate()}
      />
      <form noValidate autoComplete="off" aria-label={title} aria-busy={sending} onSubmit={submit} className="space-y-6">
        {/* Margem de rolagem: o campo que recebe o foco não pode ficar atrás do cabeçalho ou do menu fixos. */}
        <fieldset disabled={sending || resolving} className="min-w-0 space-y-6 [&_input]:scroll-my-32 [&_select]:scroll-my-32">
          <legend className="sr-only">Dados da vistoria em edição</legend>
          <TorresInspectionFields register={register} errors={errors} types={types} currentTypeId={baseTypeId} />
        </fieldset>
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button asChild variant="outline">
            <Link to={ROUTES.inspection(inspection.id)}>Cancelar</Link>
          </Button>
          <Button type="submit" disabled={sending || conflict || resolving}>
            {sending ? "Salvando…" : "Salvar alterações"}
          </Button>
        </div>
      </form>
      {guard.dialog}
    </>
  );
}

export function InspectionEditNoticeView({
  notice,
  ref,
  onOpenCurrent,
  onSession,
  onFetchCurrent,
}: {
  notice: InspectionEditNotice | null;
  ref?: RefObject<HTMLDivElement | null>;
  /** Abre o detalhe, com a versão atual. A saída passa pela pergunta de descarte. */
  onOpenCurrent: () => void;
  onSession: () => void;
  /** Conflito de versão: busca a versão atual para comparar. Ausente enquanto a resolução está aberta. */
  onFetchCurrent?: () => void;
}) {
  if (!notice) return null;
  if (notice.status === "rebased") {
    return (
      <div ref={ref} tabIndex={-1} role="status" className="surface scroll-mt-32 space-y-2 p-5 focus-visible:outline-none">
        <p className="text-sm font-medium text-foreground">
          {notice.pending
            ? "O formulário foi atualizado com a versão atual e com as suas decisões. Nada foi salvo ainda: revise e clique em Salvar alterações."
            : "O formulário agora é igual à versão atual. Não há alterações para salvar."}
        </p>
      </div>
    );
  }
  if (notice.status === "conflict") {
    return (
      <div ref={ref} tabIndex={-1} role="alert" className="surface scroll-mt-32 space-y-3 border-warning/40 p-5 focus-visible:outline-none sm:p-6">
        <h2 className="text-base font-bold text-foreground">
          {notice.reason === "changed" ? "A vistoria foi alterada em outro lugar" : "Esta vistoria não é mais um rascunho"}
        </h2>
        <p className="text-sm text-muted-foreground">
          {notice.reason === "changed" ? "Para não sobrescrever a outra alteração, a sua não foi salva." : "Só rascunhos podem ser editados, e suas alterações não foram salvas."}
          {notice.unconfirmed ? " A outra alteração pode ser a sua tentativa anterior, que ficou sem resposta." : ""} O que você digitou continua abaixo
          {notice.reason === "changed"
            ? ". Busque a versão atual para comparar e decidir o que manter; nada é enviado sem você clicar em Salvar."
            : ", para consulta, e será descartado ao sair desta tela."}
        </p>
        <div className="flex flex-wrap gap-2">
          {notice.reason === "changed" && onFetchCurrent ? (
            <Button type="button" onClick={onFetchCurrent}>
              Buscar a versão atual
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={onOpenCurrent}>
            Ver a versão atual
          </Button>
        </div>
      </div>
    );
  }
  if (notice.status === "unchanged") {
    return (
      <div ref={ref} tabIndex={-1} role="status" className="surface scroll-mt-32 space-y-3 p-5 focus-visible:outline-none">
        <p className="text-sm font-medium text-foreground">
          Nenhuma alteração para salvar.
          {notice.unconfirmed ? " Uma tentativa anterior ficou sem resposta e pode ter sido salva: confira a versão atual." : ""}
        </p>
        {notice.unconfirmed ? (
          <Button type="button" variant="outline" size="sm" onClick={onOpenCurrent}>
            Ver a versão atual
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div ref={ref} tabIndex={-1} role="alert" className="surface scroll-mt-32 space-y-3 p-5 focus-visible:outline-none">
      <p className="text-sm font-medium text-destructive">{notice.message}</p>
      {notice.status === "refused" && notice.sessionEnded ? (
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

export function InspectionConflictPanel({
  state,
  ref,
  typeNames,
  onChoose,
  onApply,
  onRetry,
  onOpenCurrent,
  onSession,
}: {
  state: InspectionConflictState | null;
  ref?: RefObject<HTMLDivElement | null>;
  /** Nomes dos tipos ativos, para mostrar o tipo pelo nome. */
  typeNames: ReadonlyMap<string, string>;
  onChoose: (field: keyof InspectionFormValues, choice: InspectionConflictChoice) => void;
  onApply: () => void;
  onRetry: () => void;
  onOpenCurrent: () => void;
  onSession: () => void;
}) {
  if (!state) return null;
  const box = "surface scroll-mt-32 space-y-4 p-5 focus-visible:outline-none sm:p-6";
  if (state.phase === "loading") {
    return (
      <div ref={ref} tabIndex={-1} role="status" className={box}>
        <p className="text-sm text-muted-foreground">Buscando a versão atual…</p>
      </div>
    );
  }
  if (state.phase === "failed") {
    return (
      <div ref={ref} tabIndex={-1} role="alert" className={box}>
        <p className="text-sm font-medium text-destructive">{state.message}</p>
        <div className="flex flex-wrap gap-2">
          {state.sessionEnded ? (
            <>
              <p className="text-xs text-muted-foreground">Se a sessão tiver terminado, o que está nesta tela será descartado ao verificar.</p>
              <Button type="button" variant="outline" size="sm" onClick={onSession}>
                Verificar minha sessão
              </Button>
            </>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Buscar de novo
            </Button>
          )}
        </div>
      </div>
    );
  }
  const { review, choices } = state;
  if (!review.editable) {
    return (
      <div ref={ref} tabIndex={-1} role="alert" className={box}>
        <h2 className="text-base font-bold text-foreground">Esta vistoria não é mais um rascunho</h2>
        <p className="text-sm text-muted-foreground">Só rascunhos podem ser editados. Suas alterações não foram salvas e continuam abaixo, para consulta.</p>
        <Button type="button" variant="outline" size="sm" onClick={onOpenCurrent}>
          Ver a versão atual
        </Button>
      </div>
    );
  }
  const pending = pendingConflicts(review, choices).length;
  const show = (field: keyof InspectionFormValues, text: string) => describeConflictValue(field, text, typeNames);
  return (
    <section ref={ref} tabIndex={-1} aria-labelledby="conflito-titulo" className={box}>
      <h2 id="conflito-titulo" className="text-base font-bold text-foreground">
        Compare com a versão atual
      </h2>
      {review.conflicts.length > 0 ? (
        <p className="text-sm text-muted-foreground">
          Estes campos foram alterados aqui e em outro lugar, com valores diferentes. Escolha, em cada um, qual valor fica.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">Nenhum campo foi alterado aqui e em outro lugar com valores diferentes.</p>
      )}
      {review.conflicts.map(({ field, mine, current }) => (
        <ConflictChoice
          key={field}
          label={INSPECTION_FIELD_LABELS[field]}
          mine={show(field, mine)}
          current={show(field, current)}
          choice={choices[field]}
          onChoose={(choice) => onChoose(field, choice)}
        />
      ))}
      {review.updatedFromServer.length > 0 ? (
        <p className="text-sm text-muted-foreground">
          Atualizados com a versão atual, sem conflito: {review.updatedFromServer.map((field) => INSPECTION_FIELD_LABELS[field]).join(", ")}.
        </p>
      ) : null}
      <p role="status" className={pending > 0 ? "text-sm font-medium text-warning" : "text-sm font-medium text-foreground"}>
        {pending > 0 ? `Falta decidir ${pending === 1 ? "1 campo" : `${pending} campos`}.` : review.conflicts.length > 0 ? "Todos os conflitos foram resolvidos." : "Não há decisões a tomar."}
      </p>
      <p className="text-sm text-muted-foreground">Aplicar só atualiza o formulário. Para enviar, clique depois em Salvar alterações.</p>
      <Button type="button" disabled={pending > 0} onClick={onApply}>
        Aplicar ao formulário
      </Button>
    </section>
  );
}

function ConflictChoice({
  label,
  mine,
  current,
  choice,
  onChoose,
}: {
  label: string;
  mine: string;
  current: string;
  choice: InspectionConflictChoice | undefined;
  onChoose: (choice: InspectionConflictChoice) => void;
}) {
  const name = useId();
  const option = (value: InspectionConflictChoice, title: string, text: string) => (
    <label className="grid min-w-0 cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 rounded-lg border border-border p-3 has-[:checked]:border-primary">
      <input type="radio" name={name} value={value} checked={choice === value} onChange={() => onChoose(value)} className="mt-1" />
      <span className="text-sm font-medium text-foreground">{title}</span>
      <span className="col-start-2 break-words text-sm text-muted-foreground">{text}</span>
    </label>
  );
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-2 text-sm font-semibold text-foreground">{label}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {option("mine", "Manter minha alteração", mine)}
        {option("server", "Usar o valor atual do servidor", current)}
      </div>
    </fieldset>
  );
}
