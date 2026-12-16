import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import {
  catalogPagination,
  catalogRetryAction,
  describeCatalogError,
  formatInspectionTypePrice,
  inspectionTypesQueryOptions,
} from "@/app/torres/torres-catalog";
import { createTorresVistoriaApi } from "@/infra/torres-api";
import { Button } from "@/shared/ui/button";

/**
 * Catálogo de tipos de vistoria da empresa da sessão (P1.4.4.2). Só leitura.
 * Montado dentro da área da empresa, que remonta a cada empresa (`key`).
 */
export function TorresInspectionTypesCatalog() {
  const { revalidate } = useTorresAuth();
  // ID único por instância, ligando a seção ao seu título (aria-labelledby).
  const titleId = useId();
  // Cliente sem estado (não faz requisição ao ser criado); um por montagem.
  const [api] = useState(() => createTorresVistoriaApi());
  const [offset, setOffset] = useState(0);
  const query = useQuery(inspectionTypesQueryOptions(api, offset));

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
    content = <p role="status">Nenhum tipo de vistoria ativo cadastrado para esta empresa.</p>;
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
            <li key={type.id} className="py-2">
              {type.name} · {formatInspectionTypePrice(type.price)}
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
      <h2 id={titleId} className="mb-3 text-base font-bold text-foreground">
        Tipos de vistoria
      </h2>
      {content}
    </section>
  );
}
