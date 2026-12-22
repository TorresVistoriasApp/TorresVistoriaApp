/**
 * Catálogo oficial de fotos da vistoria (P1.6.7), lado do backend: só o que a API precisa para aceitar ou recusar
 * uma foto (seção, categoria, tipo e quantidade máxima) e, desde a P1.6.9, o NOME de seção e categoria, usado no
 * relatório em PDF gerado pela API. Descrições, guias e ilustrações ficam no catálogo oficial do frontend
 * (src/modules/torres-vistoria/domain/photos/photo-catalog.ts, PHOTO_CAPTURE_SECTIONS), que continua sendo a
 * referência de exibição. Mudar uma categoria exige mudar os dois lados; o teste
 * tests/unit/app/torres/photo-catalog-parity.test.ts compara seção a seção, categoria a categoria (nomes inclusive).
 *
 * A seção LEGADO do frontend (registros do sistema anterior) não recebe fotos novas: fica fora daqui.
 * Sem banco: o catálogo é código versionado, não dado de empresa.
 */

export type PhotoCategoryType = "SINGLE" | "COMPLEMENTARY" | "DAMAGE";

export interface PhotoCatalogCategory {
  readonly key: string;
  readonly sectionKey: string;
  /** Nome exibido (o mesmo do catálogo oficial do frontend). */
  readonly name: string;
  readonly type: PhotoCategoryType;
  /** Quantas fotos a categoria aceita numa vistoria. */
  readonly maxCount: number;
}

export interface PhotoCatalogSection {
  readonly key: string;
  readonly name: string;
  readonly categories: readonly PhotoCatalogCategory[];
}

function section(key: string, name: string, categories: ReadonlyArray<readonly [string, string, PhotoCategoryType, number]>): PhotoCatalogSection {
  return Object.freeze({
    key,
    name,
    categories: Object.freeze(
      categories.map(([category, categoryName, type, maxCount]) => Object.freeze({ key: category, sectionKey: key, name: categoryName, type, maxCount })),
    ),
  });
}

export const PHOTO_CATALOG: readonly PhotoCatalogSection[] = Object.freeze([
  section("DOCUMENTACAO", "Documentação", [
    ["DOC_VEICULO", "Documento do veículo", "SINGLE", 1],
  ]),
  section("PARTE_FRONTAL", "Parte frontal", [
    ["EXT_FRENTE_45_DIR", "Frente 45° direita", "SINGLE", 1],
    ["EXT_FRENTE_COMPLETA", "Frente inteira", "SINGLE", 1],
    ["EXT_FRENTE_45_ESQ", "Frente 45° esquerda", "SINGLE", 1],
  ]),
  section("LADO_ESQUERDO", "Lado esquerdo", [
    ["EXT_LATERAL_ESQ", "Lateral esquerda", "SINGLE", 1],
    ["LAT_CAIXA_AR_ESQ", "Caixa de ar esquerda", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_DIANT_ESQ", "Quadro da porta dianteira esquerda", "SINGLE", 1],
    ["LAT_COLUNA_DIANT_ESQ", "Coluna dianteira esquerda", "SINGLE", 1],
    ["LAT_COLUNA_CENTRAL_ESQ", "Coluna central esquerda", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_TRASEIRA_ESQ", "Quadro da porta traseira esquerda", "SINGLE", 1],
    ["LAT_COLUNA_TRASEIRA_ESQ", "Coluna traseira esquerda", "SINGLE", 1],
  ]),
  section("PARTE_TRASEIRA", "Parte traseira", [
    ["EXT_TRASEIRA_45_ESQ", "Traseira 45° esquerda", "SINGLE", 1],
    ["EXT_TRASEIRA_COMPLETA", "Traseira inteira", "SINGLE", 1],
    ["EXT_TRASEIRA_45_DIR", "Traseira 45° direita", "SINGLE", 1],
    ["EXT_PLACA_TRASEIRA", "Placa traseira", "SINGLE", 1],
    ["EXT_LACRE_PLACA", "Lacre da placa", "SINGLE", 1],
  ]),
  section("PORTA_MALAS", "Porta-malas", [
    ["TRS_PORTA_MALAS_ABERTO", "Porta-malas aberto", "SINGLE", 1],
    ["TRS_PAINEL_SUPERIOR", "Painel traseiro", "SINGLE", 1],
    ["TRS_CAIXA_ESTEPE", "Caixa de estepe", "SINGLE", 1],
    ["TRS_PAINEL_ASSOALHO", "Painel traseiro com assoalho", "SINGLE", 1],
    ["TRS_LONGARINA_TRASEIRA_ESQ", "Longarina traseira esquerda", "SINGLE", 1],
    ["TRS_LONGARINA_TRASEIRA_DIR", "Longarina traseira direita", "SINGLE", 1],
    ["TRS_ASSOALHO_PORTA_MALAS", "Assoalho traseiro inferior", "SINGLE", 1],
  ]),
  section("LADO_DIREITO", "Lado direito", [
    ["LAT_CAIXA_AR_DIR", "Caixa de ar direita", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_DIANT_DIR", "Quadro da porta dianteira direita", "SINGLE", 1],
    ["LAT_COLUNA_DIANT_DIR", "Coluna dianteira direita", "SINGLE", 1],
    ["LAT_COLUNA_CENTRAL_DIR", "Coluna central direita", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_TRASEIRA_DIR", "Quadro da porta traseira direita", "SINGLE", 1],
    ["LAT_COLUNA_TRASEIRA_DIR", "Coluna traseira direita", "SINGLE", 1],
    ["IDV_ETIQUETA_ETA_PASSAGEIRO", "Etiqueta ETA da porta do passageiro", "SINGLE", 1],
  ]),
  section("COMPARTIMENTO_MOTOR", "Compartimento do motor", [
    ["MOT_COMPARTIMENTO", "Compartimento do motor", "SINGLE", 1],
    ["MOT_ETIQUETA", "Etiqueta do compartimento do motor", "SINGLE", 1],
    ["MOT_NUMERO_MOTOR", "Número do motor", "SINGLE", 1],
    ["MOT_PARALAMA_TORRE_ESQ", "Paralama dianteiro esquerdo com torre do amortecedor", "SINGLE", 1],
    ["MOT_PARALAMA_TORRE_DIR", "Paralama dianteiro direito com torre do amortecedor", "SINGLE", 1],
    ["MOT_PAINEL_FRONTAL_SUPERIOR", "Painel frontal superior", "SINGLE", 1],
    ["MOT_PAINEL_FRONTAL_INFERIOR", "Painel frontal inferior", "SINGLE", 1],
    ["MOT_LONGARINA_DIANT_ESQ", "Longarina dianteira esquerda", "SINGLE", 1],
    ["MOT_LONGARINA_DIANT_DIR", "Longarina dianteira direita", "SINGLE", 1],
  ]),
  section("IDENTIFICACAO", "Identificação", [
    ["IDV_GRAVACAO_VIDRO_DIANT", "Gravação do para-brisa", "SINGLE", 1],
    ["IDV_GRAVACAO_VIDRO_LATERAL", "Gravação do vidro lateral", "SINGLE", 1],
    ["IDV_GRAVACAO_VIDRO_TRASE", "Gravação do vidro traseiro", "SINGLE", 1],
    ["IDV_NUMERO_CHASSI", "Número do chassi", "SINGLE", 1],
  ]),
  section("INTERIOR", "Interior", [
    ["INT_HODOMETRO", "Hodômetro", "SINGLE", 1],
    ["INT_QUILOMETRAGEM_REGISTRADA", "Quilometragem registrada", "SINGLE", 1],
    ["INT_PAINEL_BANCO_TRASEIRO", "Painel de instrumentos (foto do banco traseiro)", "SINGLE", 1],
    ["INT_BANCOS_DIANTEIROS", "Bancos dianteiros", "SINGLE", 1],
  ]),
  section("TETO_PINTURA", "Teto e pintura", [
    ["PINT_TETO", "Pintura do teto", "SINGLE", 1],
  ]),
  section("QUADROS_PORTAS", "Quadros das portas", [
    ["QDP_PORTA_DIANT_ESQ", "Porta dianteira esquerda", "SINGLE", 1],
    ["QDP_PORTA_TRASEIRA_ESQ", "Porta traseira esquerda", "SINGLE", 1],
    ["QDP_PORTA_DIANT_DIR", "Porta dianteira direita", "SINGLE", 1],
    ["QDP_PORTA_TRASEIRA_DIR", "Porta traseira direita", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_1", "Teste de pintura 1", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_2", "Teste de pintura 2", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_3", "Teste de pintura 3", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_4", "Teste de pintura 4", "SINGLE", 1],
  ]),
  section("FOTOS_EXTRAS", "Fotos extras", [
    ["ROD_DIANT_ESQ", "Roda dianteira esquerda", "SINGLE", 1],
    ["ROD_DIANT_DIR", "Roda dianteira direita", "SINGLE", 1],
    ["ROD_TRASEIRA_ESQ", "Roda traseira esquerda", "SINGLE", 1],
    ["ROD_TRASEIRA_DIR", "Roda traseira direita", "SINGLE", 1],
    ["EXTRA_ESTEPE", "Estepe", "SINGLE", 1],
    ["EXTRA_DOCUMENTACAO_CHAVES", "Documentação (manual do proprietário, chave principal e chave reserva)", "SINGLE", 1],
    ["EXTRA_EQUIPAMENTOS", "Equipamentos (chave de roda, macaco e triângulo)", "SINGLE", 1],
    ["COMPLEMENTAR", "Foto complementar", "COMPLEMENTARY", 999],
    ["BLIND_VIDRO_DIANT_ESQ", "Vidro dianteiro esquerdo", "SINGLE", 1],
    ["BLIND_VIDRO_DIANT_DIR", "Vidro dianteiro direito", "SINGLE", 1],
    ["BLIND_ESPESSURA_VIDRO", "Espessura do vidro", "SINGLE", 1],
    ["BLIND_MARCA_VIDRO", "Marca gravada no vidro", "SINGLE", 1],
    ["BLIND_DOC_AUTORIZACAO", "Documento de autorização da blindagem", "SINGLE", 1],
  ]),
  section("AVARIAS", "Avarias", [
    ["AVARIA", "Registro de avaria", "DAMAGE", 50],
  ]),
]);

const BY_KEY: ReadonlyMap<string, PhotoCatalogCategory> = new Map(PHOTO_CATALOG.flatMap((entry) => entry.categories.map((category) => [category.key, category])));

export const PHOTO_CATEGORY_COUNT = BY_KEY.size;

/** Categoria do catálogo, ou `undefined` se não existir (inclusive as do legado). */
export const photoCategoryOf = (key: string): PhotoCatalogCategory | undefined => BY_KEY.get(key);
