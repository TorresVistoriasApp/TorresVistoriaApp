# Validação, publicação e reversão da identidade visual

Atualizado em 26/12/2026.

| Validação | Situação |
|---|---|
| Visual manual | **Aprovada pelo responsável do projeto** |
| Testes automatizados aplicáveis | Aprovados |
| Testes funcionais com login | Não executados e **não exigidos** para esta alteração |

## 1. Aprovação visual manual

O responsável pelo projeto conferiu a versão nova pelo `npm run preview` e aprovou: logos, favicons, telas e identidade visual corretos
na inspeção realizada.

Essa aprovação é **visual**. Ela não comprova login, permissões, verificação em duas etapas, gravação de dados ou emissão de laudo, e
não registra conferência em celular, impressão ou programas de e-mail.

## 2. Testes automatizados executados

| Verificação | Resultado |
|---|---|
| Build, tipos, lint e arquitetura | Aprovados |
| Testes unitários | 2099 aprovados |
| Testes de servidor (`tests/server`) | 3218 aprovados, 721 pulados por falta de banco |
| Relatório, laudo e ciclo da vistoria em PostgreSQL local descartável | 148 aprovados em 7 suítes (antes pulados) |
| Integração, com testes em navegador | 439 aprovados, 11 pulados |
| E2E públicos: tela de login; CPF/CNPJ fora da URL no cadastro | 2 aprovados, sobre o build local, sem credenciais e com a rede externa bloqueada |
| E-mail, 280 a 1024px, imagens ligadas e bloqueadas | Sem rolagem lateral; exceção: 34px em telas de 280px, só em programas que ignoram media queries |

## 3. Testes funcionais não executados

Estes 7 testes E2E exigem login e **não foram executados**, nem de forma automática nem manual:

- login do vistoriador; login do Super Admin com acesso ao financeiro;
- vistoriador sem acesso a despesas; vistoriador sem acesso a usuários e auditoria;
- lista de vistorias; filtro por placa; relatórios.

**Decisão:** não são condição para publicar. A alteração não mexe em autenticação, permissões, consultas ou gravação de dados.

## 4. Atenção ao usar `npm run preview`

O preview abre a versão local, mas usa a **API e o banco de produção**. Para conferir o visual, não é preciso entrar em conta alguma.
O roteiro anterior (parte 3.1, itens S1 a S4 e V1 a V5) está **cancelado e não deve ser seguido**, porque não era somente leitura:

- abrir uma vistoria pode inserir no banco itens que faltam no checklist;
- editar um campo salva sozinho;
- "Sair" encerra a sessão da conta em todos os aparelhos.

## 5. Ordem de publicação

Se a Vercel publica a `main` sozinha, o próprio `git push` já é a etapa 1: conferir essa configuração antes do push.

1. **Site.** Depois, conferir que o PNG usado no e-mail existe de verdade:
   `curl -sI https://www.torresconsultas.com.br/images/favicon/logo/B-laranja-e-branco/torres-consulta-horizontal.png`
   precisa mostrar `200` **e** `content-type: image/png` (arquivo ausente também responde 200, com a página HTML).
2. **API** (`server/`), onde ela estiver em uso: leva a logo ao relatório em PDF. A identidade não exige migration; as duas
   migrations novas do repositório são de outra frente e seguem a documentação própria.
3. **Função `send-email`**, só depois do site, porque o e-mail busca a logo nele:
   `npm run supabase:cli -- functions deploy send-email`, com as liberações de `docs/operational-guards.md`.

No uso normal após a publicação, observar o ícone do app já instalado (a troca pode demorar no Android; no iPhone pode ser preciso
remover e adicionar de novo) e o primeiro e-mail enviado. Laudos já emitidos mantêm a logo antiga.

## 6. Reversão

| Etapa | Como voltar | Atenção |
|---|---|---|
| `send-email` | Publicar de novo a função a partir do commit anterior | Reverter **antes** do site: o site antigo não tem o PNG novo |
| API | Voltar à versão anterior do serviço | Relatórios já gerados não mudam |
| Site | Na Vercel, promover a publicação anterior | O app instalado volta ao abrir e reabrir; o ícone pode demorar |
| Código | `git revert` dos commits, do mais novo para o mais antigo | Sem banco de dados envolvido; os originais antigos estão em `anterior/` |
