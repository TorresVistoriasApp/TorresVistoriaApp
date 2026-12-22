/**
 * Catálogo oficial de fotos da vistoria (P1.6.7), lado do backend: só o que a API precisa para aceitar ou recusar
 * uma foto (seção, categoria, tipo e quantidade máxima). Nomes, descrições, guias e ilustrações ficam no catálogo
 * oficial do frontend (src/modules/torres-vistoria/domain/photos/photo-catalog.ts, PHOTO_CAPTURE_SECTIONS), que
 * continua sendo a referência de exibição. Mudar uma categoria exige mudar os dois lados; o teste
 * tests/unit/app/torres/photo-catalog-parity.test.ts compara seção a seção, categoria a categoria.
 *
 * A seção LEGADO do frontend (registros do sistema anterior) não recebe fotos novas: fica fora daqui.
 * Sem banco: o catálogo é código versionado, não dado de empresa.
 */

export type PhotoCategoryType = "SINGLE" | "COMPLEMENTARY" | "DAMAGE";

export interface PhotoCatalogCategory {
  readonly key: string;
  readonly sectionKey: string;
  readonly type: PhotoCategoryType;
  /** Quantas fotos a categoria aceita numa vistoria. */
  readonly maxCount: number;
}

export interface PhotoCatalogSection {
  readonly key: string;
  readonly categories: readonly PhotoCatalogCategory[];
}

function section(key: string, categories: ReadonlyArray<readonly [string, PhotoCategoryType, number]>): PhotoCatalogSection {
  return Object.freeze({
    key,
    categories: Object.freeze(categories.map(([category, type, maxCount]) => Object.freeze({ key: category, sectionKey: key, type, maxCount }))),
  });
}

export const PHOTO_CATALOG: readonly PhotoCatalogSection[] = Object.freeze([
  section("DOCUMENTACAO", [
    ["DOC_VEICULO", "SINGLE", 1],
  ]),
  section("PARTE_FRONTAL", [
    ["EXT_FRENTE_45_DIR", "SINGLE", 1],
    ["EXT_FRENTE_COMPLETA", "SINGLE", 1],
    ["EXT_FRENTE_45_ESQ", "SINGLE", 1],
  ]),
  section("LADO_ESQUERDO", [
    ["EXT_LATERAL_ESQ", "SINGLE", 1],
    ["LAT_CAIXA_AR_ESQ", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_DIANT_ESQ", "SINGLE", 1],
    ["LAT_COLUNA_DIANT_ESQ", "SINGLE", 1],
    ["LAT_COLUNA_CENTRAL_ESQ", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_TRASEIRA_ESQ", "SINGLE", 1],
    ["LAT_COLUNA_TRASEIRA_ESQ", "SINGLE", 1],
  ]),
  section("PARTE_TRASEIRA", [
    ["EXT_TRASEIRA_45_ESQ", "SINGLE", 1],
    ["EXT_TRASEIRA_COMPLETA", "SINGLE", 1],
    ["EXT_TRASEIRA_45_DIR", "SINGLE", 1],
    ["EXT_PLACA_TRASEIRA", "SINGLE", 1],
    ["EXT_LACRE_PLACA", "SINGLE", 1],
  ]),
  section("PORTA_MALAS", [
    ["TRS_PORTA_MALAS_ABERTO", "SINGLE", 1],
    ["TRS_PAINEL_SUPERIOR", "SINGLE", 1],
    ["TRS_CAIXA_ESTEPE", "SINGLE", 1],
    ["TRS_PAINEL_ASSOALHO", "SINGLE", 1],
    ["TRS_LONGARINA_TRASEIRA_ESQ", "SINGLE", 1],
    ["TRS_LONGARINA_TRASEIRA_DIR", "SINGLE", 1],
    ["TRS_ASSOALHO_PORTA_MALAS", "SINGLE", 1],
  ]),
  section("LADO_DIREITO", [
    ["LAT_CAIXA_AR_DIR", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_DIANT_DIR", "SINGLE", 1],
    ["LAT_COLUNA_DIANT_DIR", "SINGLE", 1],
    ["LAT_COLUNA_CENTRAL_DIR", "SINGLE", 1],
    ["LAT_QUADRO_PORTA_TRASEIRA_DIR", "SINGLE", 1],
    ["LAT_COLUNA_TRASEIRA_DIR", "SINGLE", 1],
    ["IDV_ETIQUETA_ETA_PASSAGEIRO", "SINGLE", 1],
  ]),
  section("COMPARTIMENTO_MOTOR", [
    ["MOT_COMPARTIMENTO", "SINGLE", 1],
    ["MOT_ETIQUETA", "SINGLE", 1],
    ["MOT_NUMERO_MOTOR", "SINGLE", 1],
    ["MOT_PARALAMA_TORRE_ESQ", "SINGLE", 1],
    ["MOT_PARALAMA_TORRE_DIR", "SINGLE", 1],
    ["MOT_PAINEL_FRONTAL_SUPERIOR", "SINGLE", 1],
    ["MOT_PAINEL_FRONTAL_INFERIOR", "SINGLE", 1],
    ["MOT_LONGARINA_DIANT_ESQ", "SINGLE", 1],
    ["MOT_LONGARINA_DIANT_DIR", "SINGLE", 1],
  ]),
  section("IDENTIFICACAO", [
    ["IDV_GRAVACAO_VIDRO_DIANT", "SINGLE", 1],
    ["IDV_GRAVACAO_VIDRO_LATERAL", "SINGLE", 1],
    ["IDV_GRAVACAO_VIDRO_TRASE", "SINGLE", 1],
    ["IDV_NUMERO_CHASSI", "SINGLE", 1],
  ]),
  section("INTERIOR", [
    ["INT_HODOMETRO", "SINGLE", 1],
    ["INT_QUILOMETRAGEM_REGISTRADA", "SINGLE", 1],
    ["INT_PAINEL_BANCO_TRASEIRO", "SINGLE", 1],
    ["INT_BANCOS_DIANTEIROS", "SINGLE", 1],
  ]),
  section("TETO_PINTURA", [
    ["PINT_TETO", "SINGLE", 1],
  ]),
  section("QUADROS_PORTAS", [
    ["QDP_PORTA_DIANT_ESQ", "SINGLE", 1],
    ["QDP_PORTA_TRASEIRA_ESQ", "SINGLE", 1],
    ["QDP_PORTA_DIANT_DIR", "SINGLE", 1],
    ["QDP_PORTA_TRASEIRA_DIR", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_1", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_2", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_3", "SINGLE", 1],
    ["QDP_TESTE_PINTURA_4", "SINGLE", 1],
  ]),
  section("FOTOS_EXTRAS", [
    ["ROD_DIANT_ESQ", "SINGLE", 1],
    ["ROD_DIANT_DIR", "SINGLE", 1],
    ["ROD_TRASEIRA_ESQ", "SINGLE", 1],
    ["ROD_TRASEIRA_DIR", "SINGLE", 1],
    ["EXTRA_ESTEPE", "SINGLE", 1],
    ["EXTRA_DOCUMENTACAO_CHAVES", "SINGLE", 1],
    ["EXTRA_EQUIPAMENTOS", "SINGLE", 1],
    ["COMPLEMENTAR", "COMPLEMENTARY", 999],
    ["BLIND_VIDRO_DIANT_ESQ", "SINGLE", 1],
    ["BLIND_VIDRO_DIANT_DIR", "SINGLE", 1],
    ["BLIND_ESPESSURA_VIDRO", "SINGLE", 1],
    ["BLIND_MARCA_VIDRO", "SINGLE", 1],
    ["BLIND_DOC_AUTORIZACAO", "SINGLE", 1],
  ]),
  section("AVARIAS", [
    ["AVARIA", "DAMAGE", 50],
  ]),
]);

const BY_KEY: ReadonlyMap<string, PhotoCatalogCategory> = new Map(PHOTO_CATALOG.flatMap((entry) => entry.categories.map((category) => [category.key, category])));

export const PHOTO_CATEGORY_COUNT = BY_KEY.size;

/** Categoria do catálogo, ou `undefined` se não existir (inclusive as do legado). */
export const photoCategoryOf = (key: string): PhotoCatalogCategory | undefined => BY_KEY.get(key);
