import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import {
  catalogPagination,
  catalogRetryAction,
  describeCatalogError,
  describeCatalogSaveError,
  digitsFromPrice,
  formatInspectionTypePrice,
  formatPriceDigits,
  inspectionTypesQueryOptions,
  priceDigits,
  TORRES_INSPECTION_TYPES_QUERY_KEY,
  validateInspectionTypeForm,
  type InspectionTypeFormErrors,
} from "@/app/torres/torres-catalog";
import { createTorresVistoriaApi, INSPECTION_TYPE_NAME_MAX, type TorresInspectionType, type TorresVistoriaApi } from "@/infra/torres-api";
import { FormField } from "@/shared/components/forms/form-field";
import { useToast } from "@/shared/hooks/use-toast";
import { Button } from "@/shared/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/shared/ui/dialog";
import { Input } from "@/shared/ui/input";

/**
 * Catálogo de tipos de vistoria da empresa da sessão (P1.4.4.2), montado dentro da área da empresa, que remonta a
 * cada empresa (`key`).
 *
 * Cadastro e edição (P1.7.5): só para SUPER_ADMIN (o backend recusa os demais com 403; aqui os botões nem aparecem).
 * Nome e valor de referência, como no formulário antigo. Sem exclusão nem desativação. Depois de salvar, o catálogo
 * (inclusive a lista usada na criação e na edição de vistorias) é recarregado. Nenhuma nova tentativa automática: um
 * cadastro sem resposta pode ter sido gravado, e a tela pede para conferir o catálogo antes de repetir.
 */
export function TorresInspectionTypesCatalog({
  canEdit = false,
}: {
  /** SUPER_ADMIN da empresa (decidido pela página, a partir da sessão): mostra cadastro e edição. */
  canEdit?: boolean;
} = {}) {
  const { revalidate } = useTorresAuth();
  // ID único por instância, ligando a seção ao seu título (aria-labelledby).
  const titleId = useId();
  // Cliente sem estado (não faz requisição ao ser criado); um por montagem.
  const [api] = useState(() => createTorresVistoriaApi());
  const [offset, setOffset] = useState(0);
  const query = useQuery(inspectionTypesQueryOptions(api, offset));
  // `undefined`: diálogo fechado; `null`: novo tipo; tipo: edição.
  const [editing, setEditing] = useState<TorresInspectionType | null | undefined>(undefined);

  let content;
  if (query.isPending) {
    content = <p role="status">Carregando tipos de vistoria…</p>;
  } else if (query.isError) {
    const action = catalogRetryAction(query.error);
    content = (
      <div>
        <p role="alert" className="mb-3 text-sm text-destructive">
          {describeCatalogError(query.error)}
        </p>
        <Button type="button" variant="outline" size="sm" disabled={query.isFetching} onClick={() => void (action === "revalidate" ? revalidate() : query.refetch())}>
          Tentar novamente
        </Button>
      </div>
    );
  } else if (query.data.page.total === 0) {
    content = (
      <p role="status">
        {canEdit ? "Nenhum tipo de vistoria ativo cadastrado. Cadastre o primeiro em “Novo tipo”." : "Nenhum tipo de vistoria ativo cadastrado para esta empresa."}
      </p>
    );
  } else if (query.data.items.length === 0) {
    content = (
      <p role="status">
        Esta página não tem itens.{" "}
        <Button type="button" variant="outline" size="sm" onClick={() => setOffset(0)}>
          Voltar ao início
        </Button>
      </p>
    );
  } else {
    const pagination = catalogPagination(query.data);
    content = (
      <>
        <ul className="divide-y divide-border text-sm">
          {query.data.items.map((type) => (
            <li key={type.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0 break-words">
                {type.name} · {formatInspectionTypePrice(type.price)}
              </span>
              {canEdit && (
                <Button type="button" variant="outline" size="sm" aria-label={`Editar o tipo ${type.name}`} onClick={() => setEditing(type)}>
                  Editar
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p className="my-3 text-xs text-muted-foreground">
          Mostrando {pagination.from}–{pagination.to} de {pagination.total}
        </p>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pagination.previousOffset === null || query.isFetching}
            onClick={() => pagination.previousOffset !== null && setOffset(pagination.previousOffset)}
          >
            Anterior
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pagination.nextOffset === null || query.isFetching}
            onClick={() => pagination.nextOffset !== null && setOffset(pagination.nextOffset)}
          >
            Próxima
          </Button>
        </div>
      </>
    );
  }

  return (
    <section aria-labelledby={titleId} className="surface p-6">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 id={titleId} className="text-base font-bold text-foreground">
          Tipos de vistoria
        </h2>
        {canEdit && (
          <Button type="button" size="sm" onClick={() => setEditing(null)}>
            Novo tipo
          </Button>
        )}
      </div>
      {content}
      {canEdit && editing !== undefined && (
        <InspectionTypeDialog key={editing?.id ?? "novo"} api={api} type={editing} onClose={() => setEditing(undefined)} />
      )}
    </section>
  );
}

function InspectionTypeDialog({
  api,
  type,
  onClose,
}: {
  api: Pick<TorresVistoriaApi, "createInspectionType" | "updateInspectionType">;
  /** `null`: cadastro. */
  type: TorresInspectionType | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const nameId = useId();
  const priceId = useId();
  const mode = type ? "edit" : "create";
  const [name, setName] = useState(type?.name ?? "");
  const [digits, setDigits] = useState(type ? digitsFromPrice(type.price) : "");
  const [errors, setErrors] = useState<InspectionTypeFormErrors>({});

  const save = useMutation({
    mutationFn: (input: { name: string; price: string }) => {
      if (!type) return api.createInspectionType(input);
      // Edição: só o que mudou (o backend aceita nome e/ou preço).
      const changes = { ...(input.name !== type.name ? { name: input.name } : {}), ...(input.price !== type.price ? { price: input.price } : {}) };
      return Object.keys(changes).length === 0 ? Promise.resolve(type) : api.updateInspectionType(type.id, changes);
    },
    retry: false,
    onSuccess: () => {
      // Catálogo inteiro (páginas e a lista "ativos" da criação/edição de vistorias).
      void queryClient.invalidateQueries({ queryKey: TORRES_INSPECTION_TYPES_QUERY_KEY });
      toast({ title: type ? "Tipo de vistoria atualizado." : "Tipo de vistoria cadastrado.", type: "success" });
      onClose();
    },
    onError: (error) => setErrors(describeCatalogSaveError(error, mode)),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    const checked = validateInspectionTypeForm({ name, priceDigits: digits });
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    save.mutate(checked.input);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent className="w-[calc(100%-1rem)] max-w-md">
        <DialogHeader>
          <DialogTitle>{type ? "Editar tipo de vistoria" : "Novo tipo de vistoria"}</DialogTitle>
          <DialogDescription>Defina o nome e o valor de referência do tipo de vistoria desta empresa.</DialogDescription>
        </DialogHeader>
        <form className="space-y-5" noValidate onSubmit={submit} data-testid="inspection-type-form">
          <FormField label="Nome do tipo" htmlFor={nameId} error={errors.name}>
            <Input
              id={nameId}
              value={name}
              maxLength={INSPECTION_TYPE_NAME_MAX + 20}
              placeholder="Ex.: Vistoria cautelar"
              aria-invalid={errors.name ? true : undefined}
              disabled={save.isPending}
              onChange={(event) => setName(event.target.value)}
            />
          </FormField>
          <FormField label="Valor de referência (R$)" htmlFor={priceId} error={errors.price}>
            <Input
              id={priceId}
              inputMode="numeric"
              value={formatPriceDigits(digits)}
              placeholder="R$ 0,00"
              aria-invalid={errors.price ? true : undefined}
              disabled={save.isPending}
              onChange={(event) => setDigits(priceDigits(event.target.value))}
            />
          </FormField>
          {errors.form && (
            <p role="alert" className="text-sm text-destructive">
              {errors.form}
            </p>
          )}
          <DialogFooter className="gap-2 pt-2 sm:justify-end">
            <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? "Salvando..." : type ? "Salvar alterações" : "Cadastrar tipo"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
