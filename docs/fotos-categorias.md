# Categorias de fotos — Fotos extras e Interior

Fonte única: `src/modules/torres-vistoria/domain/photos/photo-catalog.ts`. O mesmo catálogo define a tela de captura, o schema de upload (`PHOTO_CATEGORY_KEYS`) e a ordem do registro fotográfico no PDF (`groupPhotosBySection` percorre `PHOTO_CATALOG` seção a seção, categoria a categoria). Não há mapeamento separado para o PDF.

## Fotos extras (etapa 12, subseção `EXTRAS_ITENS`)

| Ordem | Chave | Nome (captura e PDF) |
|---|---|---|
| 1 | `ROD_DIANT_ESQ` | Roda dianteira esquerda |
| 2 | `ROD_DIANT_DIR` | Roda dianteira direita |
| 3 | `ROD_TRASEIRA_ESQ` | Roda traseira esquerda |
| 4 | `ROD_TRASEIRA_DIR` | Roda traseira direita |
| 5 | `EXTRA_ESTEPE` | Estepe |
| 6 | `EXTRA_DOCUMENTACAO_CHAVES` | Documentação (manual do proprietário, chave principal e chave reserva) — uma foto com os três itens juntos |
| 7 | `EXTRA_EQUIPAMENTOS` | Equipamentos (chave de roda, macaco e triângulo) — uma foto com os três itens juntos |
| 8 | `COMPLEMENTAR` | Foto complementar (múltiplas fotos livres, inalterada) |

Cada roda é um espaço `SINGLE` próprio. As chaves `ROD_*` já existiam no catálogo legado com o mesmo significado e foram reaproveitadas. Blindagem (`EXTRAS_BLINDAGEM`) não mudou.

Na tela, `fotos-extras-ui.ts` agrupa os espaços em: **Rodas e estepe**, **Documentação**, **Equipamentos** (com a foto complementar) e **Blindagem** (apenas veículos blindados).

## Interior (etapa 9)

Seção existente, sem duplicação. Registros mantidos: `INT_HODOMETRO`, `INT_QUILOMETRAGEM_REGISTRADA`, `INT_PAINEL_BANCO_TRASEIRO`. Acrescentado ao final: `INT_BANCOS_DIANTEIROS` — **Bancos dianteiros** (mesmo padrão das demais fotos da seção). No PDF aparece no agrupamento "Interior".

## Compatibilidade com vistorias antigas

- As chaves retiradas da captura (`EXTRA_CHAVE_PRINCIPAL`, `EXTRA_CHAVE_RESERVA`, `EXTRA_MANUAL_PROPRIETARIO`, `EXTRA_RODAS`, `EXTRA_PNEUS_ESTADO`, `EXTRA_CHAVE_RODA`, `EXTRA_MACACO`, `EXTRA_TRIANGULO`) continuam no catálogo, na seção `LEGADO` (`FOTOS_EXTRAS_RETIRED_ITEM_KEYS`). Seguem válidas no schema, mantêm o rótulo original e aparecem no PDF em "Registros anteriores".
- Nenhuma foto é reclassificada: fotos antigas não preenchem os novos espaços agrupados. Não houve migration, alteração de banco nem de storage (o caminho do arquivo usa a categoria gravada).
- Fotos antigas `ROD_*` e `INT_BANCOS_DIANTEIROS` (incluindo o alias v1 `INTERIOR`, já mapeado antes) passam a aparecer em Fotos extras / Interior, com o mesmo nome.
- Na tela de captura, fotos que nenhum espaço atual aceita aparecem no quadro recolhido **Registros anteriores** (após Avarias), com o nome original. Só visualizar e remover (com confirmação, pelo fluxo de exclusão existente); não há captura nessas categorias. Seleção em `legacy-capture-photos.ts`: complemento exato do critério dos espaços, sem duplicidade.
- Laudos emitidos são o arquivo selado no bucket `reports` (ver `laudo-oficial.md`); não são regenerados e não são afetados.

Testes: `tests/unit/modules/torres-vistoria/photos/photo-categories-extras-interior.test.ts`.
