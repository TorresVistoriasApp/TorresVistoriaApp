import { createContext, createElement, useContext, useState, type ReactNode } from "react";
import { EMPTY_INSPECTION_FILTER_DRAFT, type InspectionFilterDraft, type InspectionFilters } from "@/app/torres/torres-inspections";

/**
 * Estado da listagem de vistorias que sobrevive à ida ao detalhe e à volta (P1.6.6): filtros aplicados, o que está
 * no formulário e a página. Só em memória: nada vai para o armazenamento do navegador nem para a URL.
 *
 * O provedor fica dentro da árvore da sessão (`TorresAppSessionProviders`), que remonta a cada sessão, conta ou
 * empresa (`key` em torres-app.tsx): a outra empresa começa sempre do zero, sem pesquisa nenhuma da anterior.
 */

export interface InspectionsViewState {
  filters: InspectionFilters;
  draft: InspectionFilterDraft;
  offset: number;
}

const INITIAL_INSPECTIONS_VIEW: Readonly<InspectionsViewState> = Object.freeze({ filters: {}, draft: EMPTY_INSPECTION_FILTER_DRAFT, offset: 0 });

interface ViewStore {
  current: InspectionsViewState;
}

const InspectionsViewContext = createContext<ViewStore | null>(null);

export function TorresInspectionsViewProvider({ children }: { children: ReactNode }) {
  const [store] = useState<ViewStore>(() => ({ current: INITIAL_INSPECTIONS_VIEW }));
  return createElement(InspectionsViewContext.Provider, { value: store }, children);
}

/** Como `useState`, guardando também na área da sessão. Sem o provedor, vale só enquanto a tela estiver montada. */
export function useInspectionsView(): [InspectionsViewState, (update: (state: InspectionsViewState) => InspectionsViewState) => void] {
  const shared = useContext(InspectionsViewContext);
  const [local] = useState<ViewStore>(() => ({ current: INITIAL_INSPECTIONS_VIEW }));
  const store = shared ?? local;
  const [state, setState] = useState(store.current);
  const update = (change: (state: InspectionsViewState) => InspectionsViewState) => {
    store.current = change(store.current);
    setState(store.current);
  };
  return [state, update];
}
