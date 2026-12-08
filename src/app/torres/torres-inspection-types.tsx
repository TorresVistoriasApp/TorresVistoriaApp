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
        <p role="alert" style={{ color: "#b91c1c" }}>
          {describeCatalogError(query.error)}
        </p>
        <button type="button" disabled={query.isFetching} onClick={() => void (action === "revalidate" ? revalidate() : query.refetch())}>
          Tentar novamente
        </button>
      </div>
    );
  } else if (query.data.page.total === 0) {
    content = <p role="status">Nenhum tipo de vistoria ativo cadastrado para esta empresa.</p>;
  } else if (query.data.items.length === 0) {
    content = (
      <p role="status">
        Esta página não tem itens.{" "}
        <button type="button" onClick={() => setOffset(0)}>
          Voltar ao início
        </button>
      </p>
    );
  } else {
    const pagination = catalogPagination(query.data);
    content = (
      <>
        <ul style={{ paddingLeft: 18 }}>
          {query.data.items.map((type) => (
            <li key={type.id}>
              {type.name} · {formatInspectionTypePrice(type.price)}
            </li>
          ))}
        </ul>
        <p style={{ fontSize: 14, color: "#555" }}>
          Mostrando {pagination.from}–{pagination.to} de {pagination.total}
        </p>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            disabled={pagination.previousOffset === null || query.isFetching}
            onClick={() => pagination.previousOffset !== null && setOffset(pagination.previousOffset)}
          >
            Anterior
          </button>
          <button
            type="button"
            disabled={pagination.nextOffset === null || query.isFetching}
            onClick={() => pagination.nextOffset !== null && setOffset(pagination.nextOffset)}
          >
            Próxima
          </button>
        </div>
      </>
    );
  }

  return (
    <section aria-labelledby={titleId} style={{ marginTop: 16 }}>
      <h3 id={titleId} style={{ fontSize: 18 }}>
        Tipos de vistoria
      </h3>
      {content}
    </section>
  );
}
