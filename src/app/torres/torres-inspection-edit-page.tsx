import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { useForm, type Resolver } from "react-hook-form";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { activeInspectionTypesQueryOptions, catalogRetryAction, describeCatalogError } from "@/app/torres/torres-catalog";
import { useDiscardGuard } from "@/app/torres/torres-discard-guard";
import { inspectionQueryOptions } from "@/app/torres/torres-inspection-detail";
import { InspectionDetailView } from "@/app/torres/torres-inspection-detail-page";
import { createInspectionEditor, type InspectionEditOutcome } from "@/app/torres/torres-inspection-edit";
import { TorresInspectionFields, type InspectionTypesState } from "@/app/torres/torres-inspection-fields";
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
  return opened.status === "DRAFT" ? <InspectionEditForm api={api} inspection={opened} /> : <InspectionNotEditable inspection={opened} />;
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

/** O que a tela diz depois de um envio que não salvou. */
export type InspectionEditNotice = Extract<InspectionEditOutcome, { status: "unchanged" | "refused" | "failed" | "conflict" }>;

function InspectionEditForm({ api, inspection }: { api: TorresVistoriaApi; inspection: TorresInspection }) {
  const { revalidate } = useTorresAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [editor] = useState(() => createInspectionEditor(api, inspection));
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<InspectionEditNotice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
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

  const send = handleSubmit(async (values) => {
    const attempt = editor.save(values);
    if (!attempt) return; // clique repetido, ou conflito
    setSending(true);
    finish(await attempt);
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (conflict) return; // o aviso fica: esta tela não envia mais
    setNotice(null);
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
      />
      <form noValidate autoComplete="off" aria-label={title} aria-busy={sending} onSubmit={submit} className="space-y-6">
        {/* Margem de rolagem: o campo que recebe o foco não pode ficar atrás do cabeçalho ou do menu fixos. */}
        <fieldset disabled={sending} className="min-w-0 space-y-6 [&_input]:scroll-my-32 [&_select]:scroll-my-32">
          <legend className="sr-only">Dados da vistoria em edição</legend>
          <TorresInspectionFields register={register} errors={errors} types={types} currentTypeId={inspection.inspectionTypeId} />
        </fieldset>
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button asChild variant="outline">
            <Link to={ROUTES.inspection(inspection.id)}>Cancelar</Link>
          </Button>
          <Button type="submit" disabled={sending || conflict}>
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
}: {
  notice: InspectionEditNotice | null;
  ref?: RefObject<HTMLDivElement | null>;
  /** Abre o detalhe, com a versão atual. A saída passa pela pergunta de descarte. */
  onOpenCurrent: () => void;
  onSession: () => void;
}) {
  if (!notice) return null;
  if (notice.status === "conflict") {
    return (
      <div ref={ref} tabIndex={-1} role="alert" className="surface scroll-mt-32 space-y-3 border-warning/40 p-5 focus-visible:outline-none sm:p-6">
        <h2 className="text-base font-bold text-foreground">
          {notice.reason === "changed" ? "A vistoria foi alterada em outro lugar" : "Esta vistoria não é mais um rascunho"}
        </h2>
        <p className="text-sm text-muted-foreground">
          {notice.reason === "changed" ? "Para não sobrescrever a outra alteração, a sua não foi salva." : "Só rascunhos podem ser editados, e suas alterações não foram salvas."}
          {notice.unconfirmed ? " A outra alteração pode ser a sua tentativa anterior, que ficou sem resposta." : ""} O que você digitou continua abaixo, para
          consulta, e será descartado ao sair desta tela.
        </p>
        <Button type="button" variant="outline" onClick={onOpenCurrent}>
          Ver a versão atual
        </Button>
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
        <Button type="button" variant="outline" size="sm" onClick={onSession}>
          Verificar minha sessão
        </Button>
      ) : null}
    </div>
  );
}
