/**
 * Catálogo do checklist da vistoria (P1.6.5): categorias e itens FIXOS, iguais para todo tipo de vistoria, os
 * mesmos do legado (src/modules/torres-vistoria/domain/checklist/checklist-catalog.ts). O backend é a fonte de
 * verdade: só aceita respostas para estes itens e devolve o catálogo junto com elas. Mudar um item exige mudar
 * os dois lados; o teste tests/unit/server/checklist-catalog-parity.test.ts compara item a item.
 *
 * Sem banco: o catálogo é código versionado, não dado de empresa.
 */

export interface ChecklistCatalogItem {
  readonly name: string;
  /** Critério de avaliação exibido ao vistoriador. */
  readonly criteria: string;
}

export interface ChecklistCatalogCategory {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly items: readonly ChecklistCatalogItem[];
}

const freeze = <T>(value: T): T => Object.freeze(value);

export const CHECKLIST_CATALOG: readonly ChecklistCatalogCategory[] = freeze(
  [
    {
      key: "ESTRUTURA",
      label: "Estrutura e Longarinas",
      description: "Integridade estrutural, critério decisivo em perícias e transferências.",
      items: [
        { name: "Longarina dianteira", criteria: "Sem deformação, solda irregular ou reparo estrutural." },
        { name: "Longarina traseira", criteria: "Sem deformação, solda irregular ou reparo estrutural." },
        { name: "Coluna A (dianteira)", criteria: "Sem amassado, corte, solda ou substituição não original." },
        { name: "Coluna B (central)", criteria: "Sem amassado, corte, solda ou substituição não original." },
        { name: "Coluna C (traseira)", criteria: "Sem amassado, corte, solda ou substituição não original." },
        { name: "Painel dianteiro", criteria: "Sem deformação, reparo ou substituição indevida." },
        { name: "Painel traseiro", criteria: "Sem deformação, reparo ou substituição indevida." },
        { name: "Assoalho / tanque", criteria: "Sem corrosão perfurante, deformação ou reparo estrutural." },
        { name: "Torres de amarração", criteria: "Pontos originais de fixação preservados." },
        { name: "Caixa de ar / soleira", criteria: "Sem deformação, corrosão severa ou reparo." },
        { name: "Teto / vigia", criteria: "Sem deformação, reparo ou substituição não original." },
      ],
    },
    {
      key: "PINTURA",
      label: "Pintura e Acabamento",
      description: "Espessura, repintura e indícios de reparo oculto.",
      items: [
        { name: "Pintura original de fábrica", criteria: "Acabamento uniforme, sem indícios de repintura." },
        { name: "Repintura localizada", criteria: "Área repintada identificada e documentada." },
        { name: "Repintura total", criteria: "Repintura completa identificada. Registre o motivo." },
        { name: "Repintura com massa plástica", criteria: "Ausência de massa excessiva em áreas estruturais." },
        { name: "Corrosão / oxidação", criteria: "Sem corrosão ativa em áreas visíveis e estruturais." },
        { name: "Alinhamento de painéis", criteria: "Folgas e encaixes dentro do padrão de fábrica." },
      ],
    },
    {
      key: "VIDROS",
      label: "Vidros e Etiquetas",
      description: "Originalidade e conformidade com normas CONTRAN.",
      items: [
        { name: "Para-brisa", criteria: "Sem trinca, delaminação ou substituição não homologada." },
        { name: "Vidros laterais dianteiros", criteria: "Integridade e marcação original quando aplicável." },
        { name: "Vidros laterais traseiros", criteria: "Integridade e marcação original quando aplicável." },
        { name: "Vidro traseiro", criteria: "Sem trinca, delaminação ou substituição não homologada." },
        { name: "Etiquetas CONTRAN nos vidros", criteria: "Etiquetas legíveis e compatíveis com o veículo." },
      ],
    },
    {
      key: "IDENTIFICACAO",
      label: "Identificação Veicular",
      description: "Numerações e plaquetas exigidas pelo DETRAN e perícia judicial.",
      items: [
        { name: "Gravação do chassi", criteria: "Legível, íntegra, no local original e sem indícios de adulteração." },
        { name: "Gravação do motor", criteria: "Legível, íntegra e compatível com o cadastro." },
        { name: "Etiqueta de identificação (porta)", criteria: "Presente, legível e compatível com o veículo." },
        { name: "Etiqueta de identificação (assoalho)", criteria: "Presente, legível e compatível com o veículo." },
        { name: "Plaquetas automotivas", criteria: "Plaquetas originais presentes e legíveis." },
        { name: "Placa dianteira", criteria: "Fixação correta, legível e padrão Mercosul." },
        { name: "Placa traseira", criteria: "Fixação correta, legível e padrão Mercosul." },
        { name: "Hodômetro / quilometragem", criteria: "Funcionamento e leitura compatível com o estado do veículo." },
      ],
    },
    {
      key: "MECANICA",
      label: "Mecânica e Segurança",
      description: "Itens de segurança ativa e passiva exigidos em vistorias.",
      items: [
        { name: "Sistema de freios", criteria: "Funcionamento adequado, sem vazamentos ou falhas evidentes." },
        { name: "Suspensão dianteira", criteria: "Sem folgas excessivas, vazamentos ou componentes danificados." },
        { name: "Suspensão traseira", criteria: "Sem folgas excessivas, vazamentos ou componentes danificados." },
        { name: "Direção", criteria: "Sem folgas, ruídos anormais ou desalinhamento." },
        { name: "Pneus (estado e medida)", criteria: "Sulco mínimo legal e medida conforme cadastro." },
        { name: "Iluminação e sinalização", criteria: "Faróis, lanternas e setas funcionando corretamente." },
        { name: "Cintos de segurança", criteria: "Todos os cintos presentes e em funcionamento." },
      ],
    },
    {
      key: "ELETRICA",
      label: "Elétrica e Emissões",
      description: "Sistemas elétricos e escapamento.",
      items: [
        { name: "Bateria e sistema elétrico", criteria: "Sem curto, fiação exposta ou alterações irregulares." },
        { name: "Escapamento / catalisador", criteria: "Presente, fixado e sem vazamentos evidentes." },
      ],
    },
    {
      key: "LATARIA",
      label: "Lataria e Componentes Externos",
      description: "Estado geral da carroceria e acessórios externos.",
      items: [
        { name: "Lataria externa (avarias)", criteria: "Avarias visíveis registradas e documentadas." },
        { name: "Portas, capô e porta-malas", criteria: "Abertura, fechamento e alinhamento corretos." },
        { name: "Faróis, lanternas e retrovisores", criteria: "Fixação e integridade dos componentes." },
        { name: "Para-choques dianteiro e traseiro", criteria: "Fixação correta, sem trincas ou substituição indevida." },
      ],
    },
    {
      key: "DOCUMENTACAO",
      label: "Documentação e Conformidade",
      description: "Conferência cadastral para transferência e uso judicial.",
      items: [
        { name: "Conferência CRLV / CRV", criteria: "Documento apresentado e dados compatíveis com o veículo." },
        { name: "Conformidade Renavam × chassi × motor", criteria: "Numerações conferem com a base do DETRAN." },
      ],
    },
  ].map((category) => freeze({ ...category, items: freeze(category.items.map((item) => freeze(item))) })),
);

/** Total de itens do catálogo. */
export const CHECKLIST_ITEM_COUNT = CHECKLIST_CATALOG.reduce((sum, category) => sum + category.items.length, 0);

/** O item existe no catálogo? */
export function isChecklistCatalogItem(category: string, itemName: string): boolean {
  return CHECKLIST_CATALOG.some((entry) => entry.key === category && entry.items.some((item) => item.name === itemName));
}
