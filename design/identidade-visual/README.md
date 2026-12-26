# Identidade visual: originais fora do site

Material da marca que o aplicativo não usa. Fica fora de `public` para não ser publicado.

- `LEIA-ME.md`: regras de uso das logos e dos favicons (original).
- `logo/`, `favicons/`, `imagens-de-exemplo/`: variações sem uso no momento.
- `anterior/`: identidade antiga, substituída em dezembro de 2026.

Os arquivos em uso ficam em `public/images/favicon`, com os mesmos nomes de pasta, e não são duplicados aqui.
Para usar outra variação, mova o arquivo para a pasta correspondente e registre o caminho em
`src/shared/lib/public-images.ts` (ou em `vite.config.ts`, no caso dos ícones do aplicativo instalável).

`public/images/favicon/logo/B-laranja-e-branco/torres-consulta-horizontal.png` é carregado pelos e-mails de
autenticação (`supabase/functions/send-email`): não mude o endereço, porque e-mails já enviados dependem dele.

O nome oficial do produto é **Torres Vistoria**; as logos recebidas trazem "Torres Vistorias".
