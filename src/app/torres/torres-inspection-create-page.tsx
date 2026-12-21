import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { useForm, type Resolver } from "react-hook-form";
import { Link, useNavigate } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { activeInspectionTypesQueryOptions, catalogRetryAction, describeCatalogError } from "@/app/torres/torres-catalog";
import { useDiscardGuard } from "@/app/torres/torres-discard-guard";
import { createInspectionCreator, type InspectionCreateOutcome } from "@/app/torres/torres-inspection-create";
import { inspectionQueryOptions } from "@/app/torres/torres-inspection-detail";
import { TorresInspectionFields, type InspectionTypesState } from "@/app/torres/torres-inspection-fields";
import { emptyInspectionForm, prepareInspectionCreation, type InspectionFormErrors, type InspectionFormValues } from "@/app/torres/torres-inspection-form";
import { TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import { ROUTES } from "@/config/routes";
import { createTorresVistoriaApi, INSPECTION_CONTENT_FIELDS } from "@/infra/torres-api";
import { PageHeader } from "@/shared/components/page-header";
import { Button } from "@/shared/ui/button";

const toFieldErrors = (errors: InspectionFormErrors) =>
  Object.fromEntries(Object.entries(errors).map(([name, message]) => [name, { type: "validate", message }]));

/** As regras são as da preparação do envio. Formulário vazio não é erro de campo: é tratado no envio. */
const resolver: Resolver<InspectionFormValues> = (values) => {
  const prepared = prepareInspectionCreation(values);
  return !prepared.ok && prepared.reason === "invalid" ? { values: {}, errors: toFieldErrors(prepared.errors) } : { values, errors: {} };
};

/** O que a tela diz depois de um envio que não criou a vistoria. */
export type InspectionCreateNotice = { kind: "error"; message: string; sessionEnded: boolean } | { kind: "uncertain" };

/** Nova vistoria, em rascunho (P1.6.4.3). O que é digitado vive só neste formulário. */
export function TorresInspectionCreatePage() {
  const { revalidate } = useTorresAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [api] = useState(() => createTorresVistoriaApi());
  const [create] = useState(() => createInspectionCreator(api));
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<InspectionCreateNotice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  const { register, handleSubmit, getValues, setValue, setError, setFocus, formState } = useForm<InspectionFormValues>({ defaultValues: emptyInspectionForm(), resolver });
  const { errors, isDirty } = formState;
  const uncertain = notice?.kind === "uncertain";
  const guard = useDiscardGuard(
    isDirty,
    sending
      ? "A vistoria está sendo criada. Se você sair agora, ela pode ser criada mesmo assim: confira em Vistorias."
      : "Os dados preenchidos nesta tela não foram salvos e serão perdidos.",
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
  /** Tipo recusado: a lista é recarregada, e o que não estiver mais nela sai do formulário. Os outros campos ficam. */
  const reloadTypes = async () => {
    const { data, isSuccess } = await catalog.refetch();
    if (!mounted.current) return;
    // Sem a lista, a tela também não mostra o tipo: mantê-lo no formulário o enviaria de novo, sem ninguém ver.
    if (!isSuccess || !data.some((type) => type.id === getValues("inspectionTypeId"))) setValue("inspectionTypeId", "", { shouldDirty: true });
  };
  const finish = (outcome: InspectionCreateOutcome) => {
    if (outcome.status === "created" || outcome.status === "uncertain") {
      // A listagem guardada não tem a vistoria nova (ou a que talvez exista).
      void queryClient.invalidateQueries({ queryKey: TORRES_INSPECTIONS_QUERY_KEY });
    }
    // A pessoa saiu, ou a sessão mudou: nada desta tela aparece na seguinte.
    if (!mounted.current) return;
    setSending(false);
    switch (outcome.status) {
      case "created":
        queryClient.setQueryData(inspectionQueryOptions(api, outcome.inspection.id).queryKey, outcome.inspection);
        guard.release();
        void navigate(ROUTES.inspection(outcome.inspection.id), { replace: true });
        return;
      case "uncertain":
        return setNotice({ kind: "uncertain" });
      case "empty":
        return setNotice({ kind: "error", message: "Preencha ao menos um campo para criar a vistoria.", sessionEnded: false });
      case "invalid":
        return showFieldErrors(outcome.errors);
      case "refused":
        setNotice({ kind: "error", message: outcome.message, sessionEnded: outcome.sessionEnded });
        showFieldErrors(outcome.errors);
        if (outcome.errors.inspectionTypeId) void reloadTypes();
    }
  };

  const send = handleSubmit(async (values) => {
    const attempt = create(values);
    if (!attempt) return; // clique repetido: o primeiro envio decide
    setSending(true);
    finish(await attempt);
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Aviso da tentativa anterior. O de resultado incerto fica: ele encerra os envios desta tela.
    if (!uncertain) setNotice(null);
    // Data ou hora pela metade chega vazia ao formulário: sem isto, seria descartada em silêncio.
    const partial = [...event.currentTarget.elements].find((element): element is HTMLInputElement => element instanceof HTMLInputElement && element.validity.badInput);
    if (partial) {
      const name = partial.name as keyof InspectionFormValues;
      setError(name, { type: "validate", message: "Complete o preenchimento ou apague." });
      return setFocus(name);
    }
    void send(event);
  };

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader title="Nova vistoria" description="Todos os campos são opcionais, mas preencha ao menos um. A vistoria é criada como rascunho." testId="nova-vistoria-heading" />
      <InspectionCreateNoticeView
        ref={noticeRef}
        notice={notice}
        onCheckList={() => {
          guard.release();
          void navigate(ROUTES.inspections);
        }}
        onSession={() => void revalidate()}
      />
      <form noValidate autoComplete="off" aria-label="Nova vistoria" aria-busy={sending} onSubmit={submit} className="space-y-6">
        {/* Margem de rolagem: o campo que recebe o foco não pode ficar atrás do cabeçalho ou do menu fixos. */}
        <fieldset disabled={sending || uncertain} className="min-w-0 space-y-6 [&_input]:scroll-my-32 [&_select]:scroll-my-32">
          <legend className="sr-only">Dados da nova vistoria</legend>
          <TorresInspectionFields register={register} errors={errors} types={types} />
        </fieldset>
        {uncertain ? null : (
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button asChild variant="outline">
              <Link to={ROUTES.inspections}>Cancelar</Link>
            </Button>
            <Button type="submit" disabled={sending}>
              {sending ? "Criando…" : "Criar vistoria"}
            </Button>
          </div>
        )}
      </form>
      {guard.dialog}
    </div>
  );
}

export function InspectionCreateNoticeView({
  notice,
  ref,
  onCheckList,
  onSession,
}: {
  notice: InspectionCreateNotice | null;
  ref?: RefObject<HTMLDivElement | null>;
  onCheckList: () => void;
  onSession: () => void;
}) {
  if (!notice) return null;
  if (notice.kind === "uncertain") {
    return (
      <div ref={ref} tabIndex={-1} role="alert" className="surface scroll-mt-32 space-y-3 border-warning/40 p-5 focus-visible:outline-none sm:p-6">
        <h2 className="text-base font-bold text-foreground">Não foi possível confirmar se a vistoria foi criada</h2>
        <p className="text-sm text-muted-foreground">
          A resposta do servidor não chegou, e a vistoria pode ter sido criada. Antes de criar outra, confira se ela aparece em Vistorias. O que você
          preencheu continua abaixo, só para consulta, e será descartado ao sair desta tela.
        </p>
        <Button type="button" onClick={onCheckList}>
          Conferir em Vistorias
        </Button>
      </div>
    );
  }
  return (
    <div ref={ref} tabIndex={-1} role="alert" className="surface scroll-mt-32 space-y-3 p-5 focus-visible:outline-none">
      <p className="text-sm font-medium text-destructive">{notice.message}</p>
      {notice.sessionEnded ? (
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
