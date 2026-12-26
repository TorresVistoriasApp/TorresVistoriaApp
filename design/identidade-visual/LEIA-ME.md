# Torres Consulta e Torres Vistorias: logo e favicons

Este arquivo pode ser colado em outra conversa para orientar a implementação.

## Contexto
- **Torres Consulta** é o produto principal: consulta de veículos por placa ou chassi, para o público final.
- **Torres Vistorias** fica dentro da Torres Consulta: vistoriadores fazem vistorias e exportam o laudo em PDF.
- As duas usam o mesmo símbolo (T inclinado em duas peças). Muda só o nome.

## Cores
| Uso | Cor |
|---|---|
| Primária | laranja `#F05A2C` |
| Contraste | preto `#111111` |
| Contraste | branco `#FFFFFF` |

O laranja foi tirado da logo antiga. Se o site já tem um laranja definido, use o do site e troque `#F05A2C` nos SVGs.

## Qual versão usar
| Fundo | Versão | Pasta |
|---|---|---|
| Branco ou claro | laranja e preto | `logo/A-laranja-e-preto/` |
| Preto ou escuro | laranja e branco | `logo/B-laranja-e-branco/` |
| Laranja | branco e preto | `logo/C-branco-e-preto/` |

As versões D a H são alternativas. Em cada pasta há o símbolo, a logo empilhada e a horizontal, em SVG e PNG com fundo transparente. O nome já está em curvas, então não precisa instalar fonte.

- Cabeçalho do site: `torres-consulta-horizontal.svg` (altura de 32 a 48 px)
- Área do vistoriador e laudo em PDF: `torres-vistorias-horizontal.svg` ou `torres-vistorias-empilhada.svg`
- Fonte da logo, se quiser usar nos títulos: Outfit (Google Fonts), pesos 700 e 400

## Favicon
Recomendado: `favicons/C-branco-e-preto/` (fundo laranja). Para a área de Vistorias, `favicons/B-laranja-e-branco/` (fundo preto).

1. Copie o conteúdo de UMA pasta para a raiz pública do site (`public/` em Next.js e Vite).
2. Cole no `<head>`:

```html
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
<meta name="theme-color" content="#F05A2C">
```

Até 48 px o favicon usa um desenho um pouco mais grosso, de propósito, para continuar legível. Não gere os tamanhos pequenos reduzindo a logo grande.

## Regras
- Não distorcer, não girar e não mudar a inclinação.
- Manter um espaço livre em volta igual a pelo menos 1/4 da altura do símbolo.
- Não usar a versão com preto sobre fundo escuro, nem a com branco sobre fundo claro.
