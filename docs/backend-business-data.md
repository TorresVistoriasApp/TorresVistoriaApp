# Dados de negócio multi-empresa na Torres API (P1.4.4.2)

Primeira fatia vertical de negócio: o catálogo de tipos de vistoria. Este
documento define o **padrão obrigatório** para os próximos módulos de empresa
(vistorias, checklist, fotos, laudos, financeiro).

## Modelo: `vistoria.inspection_types`

Migration: `server/migrations/20261208140000000_create-vistoria-inspection-types.sql`.
Ela cria o esquema `vistoria`, o primeiro esquema de negócio.

| Coluna | Tipo | Regra |
|---|---|---|
| `id` | `uuid` | PK, `gen_random_uuid()` |
| `tenant_id` | `uuid` | obrigatório; FK `tenancy.tenants(id)` `ON DELETE RESTRICT` |
| `name` | `text` | sem espaços nas pontas, sem caracteres de controle, 1 a 120; único por empresa sem diferenciar maiúsculas (`(tenant_id, lower(name))`) |
| `price` | `numeric(12,2)` | `>= 0`; valor cobrado pela empresa (BRL) |
| `is_active` | `boolean` | padrão `true`; inativar no lugar de apagar |
| `sort_order` | `integer` | 0 a 100000; ordem de exibição |
| `created_at`, `updated_at` | `timestamptz` | `updated_at` por gatilho |

Índice parcial `(tenant_id, sort_order, name) WHERE is_active` para a listagem.

**Por que estas colunas.** São as que o produto usa no modelo legado
(`public.inspection_types`): nome, valor (exibido ao escolher o tipo e usado no
financeiro), ativo e ordem. `deleted_at` não foi trazido: inativar basta.

### Escopo: somente tipos da empresa (sem tipos globais)

O modelo existente define o tipo de vistoria como **dado de uma empresa**:

- `public.inspection_types.company_id` é `NOT NULL` no legado;
- os tipos padrão eram **copiados para cada empresa**, não compartilhados;
- a migration de `public.platform_services` declara os dois conceitos como
  "distintos e complementares": `platform_services` é o catálogo **global** da
  plataforma, e `inspection_types` é "como o tenant precifica e nomeia
  internamente".

Por isso a tabela não tem tipos globais: `tenant_id` é obrigatório, e o banco
recusa um tipo sem empresa. O catálogo global (`platform_services`), se for
trazido, será outra tabela, com outra política de acesso, decidida na sua
própria etapa.

## Isolamento: duas barreiras

### 1. Aplicação: `TenantScope` e `withTenantTransaction`

| Peça | Arquivo | Papel |
|---|---|---|
| `tenantScopeOf(request)` | `server/src/modules/auth/tenant-scope.ts` | único jeito de obter a empresa: o principal `TENANT_MEMBER` validado no banco, com o papel exigido pela rota. `PLATFORM_ADMIN` nunca recebe escopo |
| `withTenantTransaction(db, scope, work)` | `server/src/modules/auth/tenant-transaction.ts` | recusa escopo forjado (`assertTenantScope`); abre `db.transaction`; executa `SELECT set_config('app.tenant_id', $1, true)` **antes** de qualquer consulta; entrega a `work` uma `TenantTransaction` (as consultas da conexão reservada, mais o `scope`) |
| `assertTenantTransaction(tx)` | idem | os repositórios recusam qualquer objeto que não tenha vindo de `withTenantTransaction` (cópias e objetos forjados) |

Regras para repositórios de empresa (verificadas por
`tests/server/business-data-architecture.test.ts`):

- toda função exportada recebe `tx: TenantTransaction` e chama
  `assertTenantTransaction(tx)`;
- nada de `Database`, `db.query` ou `tenantId: string` como argumento;
- **todo** `SELECT`/`UPDATE`/`DELETE` em tabela `vistoria.*` filtra
  `WHERE tenant_id = $1`. A RLS é a segunda barreira, não a única;
- **todo** `INSERT` em tabela `vistoria.*` tem `tenant_id` como **primeira
  coluna** e `$1` como primeiro valor; nada de `INSERT … SELECT`;
  `ON CONFLICT` só pela empresa (P1.4.4.3);
- em **toda** chamada `tx.query`, o SQL é uma constante (nunca inline) e o
  primeiro parâmetro é a empresa do escopo (`tx.scope.tenantId`);
- o filtro de empresa é escrito por extenso em cada instrução. Só listas de
  colunas podem ser interpoladas;
- SQL fixo e parametrizado. Opções de ordenação escolhem entre textos prontos,
  e filtros opcionais usam `($n IS NULL OR …)`.

Serviços falam com o banco só por `withTenantTransaction`. Rotas de negócio
declaram `requirePrincipal` e obtêm a empresa só por `tenantScopeOf(request)`.

### 2. PostgreSQL: RLS por `app.tenant_id`

- `ENABLE` **e** `FORCE ROW LEVEL SECURITY`. Com `FORCE`, o dono da tabela
  (hoje, o mesmo papel das migrations e da API) também obedece.
- Uma política (`FOR ALL`): `USING` e `WITH CHECK` com
  `tenant_id = (SELECT vistoria.current_tenant_id())`.
- `vistoria.current_tenant_id()` = `NULLIF(current_setting('app.tenant_id', true), '')::uuid`.
  Sem contexto, o resultado é `NULL`, e nenhuma linha é visível ou gravável.
- **Pool de conexões:** o contexto é definido com `set_config(..., true)`,
  local à transação. No `COMMIT`/`ROLLBACK` ele some, e a conexão volta ao
  pool sem empresa. O PostgreSQL devolve `''` depois que um valor local
  termina; o `NULLIF` trata isso como "sem contexto".
- **Guarda de SQL:** já só permitia `set_config` dentro de `db.transaction`,
  local e com os nomes `app.tenant_id`/`app.account_id`. Nada foi afrouxado.
- **Rollback da migration:** desliga `FORCE` antes de verificar se há dados
  (senão o dono não veria as linhas) e recusa se houver tipos cadastrados.

**Limite importante:** a RLS não protege conexões feitas com um papel
superusuário ou com `BYPASSRLS`. Esses papéis a ignoram, mesmo com `FORCE`.

- A imagem Docker do PostgreSQL cria o usuário de `POSTGRES_USER` como
  superusuário.
- **P1.5.1:** a API usa um papel de execução restrito (`DATABASE_URL`,
  membro de `torres_runtime`) e **recusa subir** se o papel da conexão for
  superusuário, `BYPASSRLS`, dono de objetos, tiver privilégio administrativo
  ou trocar de papel na sessão. O usuário do container fica só com as
  migrations (`MIGRATION_DATABASE_URL`). Papéis, privilégios e
  provisionamento: `docs/backend-database-roles.md`.
- Para conferir sem expor segredos, consulte, conectado como o papel da API:
  `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`.

Os testes de integração de negócio continuam usando o papel de teste (dono dos
bancos temporários, sem `SUPERUSER`/`BYPASSRLS`, com a RLS forçada também para
o dono) e verificam essa pré-condição. A prova com o papel de execução está em
`tests/server/runtime-role.integration.test.ts`.

## API

`GET /api/v1/vistoria/inspection-types`

- **Política:** `requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] }`.
  Os dois papéis escolhem o tipo ao criar uma vistoria.
- **Query** (somente estes nomes; qualquer outro, inclusive `tenantId`, dá
  **400**, via `propertyNames`, o mesmo recurso do PUT de troca de empresa):

| Parâmetro | Tipo | Padrão | Limites |
|---|---|---|---|
| `limit` | inteiro | 50 | 1 a 100 |
| `offset` | inteiro | 0 | 0 a 10000 |
| `sort` | `sortOrder` \| `name` | `sortOrder` | `sortOrder` = `sort_order, name, id`; `name` = `lower(name), id` |

- **200:**
  ```json
  {
    "items": [{ "id": "uuid", "name": "Vistoria Cautelar", "price": "350.00", "sortOrder": 1 }],
    "page": { "limit": 50, "offset": 0, "total": 3 }
  }
  ```
  Só tipos **ativos** da empresa da sessão. `price` é texto com 2 casas, para
  não perder precisão. `total` conta os ativos.
- **Erros** (envelope padrão `{ error: { code, message, requestId } }`):

| Status | Quando |
|---|---|
| 400 `VALIDATION_ERROR` | query inválida ou com nome não permitido |
| 401 | sem sessão, ou identidade não confirmada (ex.: conta sem empresa ativa) |
| 403 `FORBIDDEN` | `PLATFORM_ADMIN` ou papel fora da lista |
| 503 | sem banco |
| 500 | erro interno, sem detalhes do banco |

Cadastro e edição: P1.7.5, seção "Catálogo: cadastro e edição (P1.7.5)". Não há exclusão nem
desativação pela API.

## Frontend (modo Torres)

- `createTorresVistoriaApi().listInspectionTypes({ limit, offset, sort, signal })`
  (`src/infra/torres-api/vistoria-api.ts`): resposta validada por Zod, opções
  verificadas antes da requisição e nenhuma empresa enviada.
- O cliente HTTP ganhou a opção `query`. O caminho continua proibindo `?`, e
  nomes que identificam empresa são recusados antes da requisição.
- A tela `TorresInspectionTypesCatalog` fica na área da empresa: carregamento,
  vazio, erro com nova tentativa e paginação de 20 em 20, no React Query do
  modo Torres. A fronteira de troca de empresa limpa esse cache, e a área
  remonta por empresa.

## Testes

| Arquivo | O que cobre |
|---|---|
| `tests/server/inspection-types.test.ts` | rota pela aplicação real com banco falso: papéis, 401/403/503, contexto primeiro com a empresa do principal, paginação, ordenação, query com empresa → 400, contrato de saída; fundação (`withTenantTransaction`, `assertTenantTransaction`, escopo forjado); repositório; guarda de SQL |
| `tests/server/business-data-architecture.test.ts` | arquitetura (repositórios, consultas com `tenant_id = $1`, serviços, rotas, Supabase, rotas de negócio com `requirePrincipal`) e o texto da migration (RLS ENABLE + FORCE, política, Down) |
| `tests/server/inspection-types.integration.test.ts` | PostgreSQL real em banco temporário `torres_ityptest_*`: empresas A e B, sem visibilidade cruzada, paginação, papéis, empresa como entrada, ausência de tipos globais, RLS (leitura, alteração, exclusão, inserção e mudança de empresa barradas), sem contexto, contexto que não vaza (mesma conexão e pool de 1 conexão) |
| `tests/unit/infra/torres-api-vistoria.test.ts` | cliente HTTP do catálogo e opção `query` |
| `tests/unit/app/torres/torres-inspection-types.test.ts` | lógica da tela e renderização com `react-dom/server` |

Para executar a integração (exige `TORRES_TEST_DATABASE_URL` com o usuário
`torres_test`; ver `docs/backend-migrations.md`), use o runner seguro com a
suíte `tests/server/inspection-types.integration.test.ts`. Sem a variável, ela
é ignorada.

## Banco de desenvolvimento

A migration **não foi aplicada** no `torres_dev`. Antes de usar o catálogo
localmente, ou de rodar o seed de desenvolvimento, que exige todas as
migrations aplicadas:

```powershell
npm run api:migrate:status
npm run api:migrate
```

Não há tela nem rota para cadastrar tipos nesta etapa. Os dados de
desenvolvimento precisam ser inseridos com o contexto da empresa
(`set_config('app.tenant_id', ...)` na mesma transação), ou ficam para a
etapa de cadastro.

## Fotos da vistoria e armazenamento de arquivos (P1.6.7)

Fotos (e, depois, laudos, logos e avatares) usam **Cloudflare R2** em **bucket
privado**, pela API compatível com S3.

- **Metadados** em `vistoria.inspection_photos` (migration
  `20261223090000000_create-vistoria-inspection-photos.sql`): empresa, vistoria
  (FK composta da mesma empresa), categoria do catálogo oficial, chave do
  objeto, tipo, tamanho, dimensões, SHA-256, autor e o ciclo de vida
  `created_at` → `stored_at` → `deleted_at` → `purged_at`, só para frente e
  com o relógio do banco. RLS ENABLE + FORCE; `torres_runtime` com
  SELECT/INSERT/UPDATE; sem exclusão física nem TRUNCATE.
- **Chave do objeto determinada pelos identificadores** (CHECK no banco):
  `tenants/<empresa>/inspections/<vistoria>/photos/<foto>`, com o id da foto
  aleatório (UUID v4 gerado pela API). Nunca vem do cliente e nunca é
  devolvida a ele.
- **O navegador não fala com o R2.** Envio e leitura passam pela API, depois de
  validar o `TenantScope` e o vínculo da foto com uma vistoria do escopo. A API
  assina cada requisição ao R2 (SigV4, `server/src/infra/storage`) com uma
  credencial restrita ao bucket, guardada em `Secret`. Motivos: a CSP do
  aplicativo (`img-src`) não libera o domínio do R2, e assim nenhuma URL,
  mesmo temporária, nem credencial chega ao navegador. A foto é entregue com
  `Cache-Control: private, no-store` e exibida como `blob:`.
- **Envio em JSON** (`{ category, mimeType, data }` em base64): o CSRF continua
  exigindo `application/json` em toda escrita, sem exceção. Limite: 2 MiB por
  foto (o mesmo da compressão do frontend), 200 fotos por vistoria e o máximo
  de cada categoria do catálogo. A API confere o **conteúdo** (assinatura e
  estrutura de JPEG, PNG ou WebP, dimensões até 8192 px) e recusa tipo
  declarado diferente do detectado.
- **Consistência entre banco e arquivos**: o registro é gravado (pendente)
  ANTES do arquivo e confirmado depois; falha em qualquer etapa descarta o
  registro e remove o arquivo. A exclusão é lógica e depois remove o arquivo.
  Se a remoção falhar, sobra um registro com `purged_at` nulo, nunca um
  arquivo sem registro. O índice `inspection_photos_cleanup_idx` lista o que a
  limpeza periódica trata (P1.6.8, abaixo).
- **Configuração** (`server/.env.example`): `R2_ENDPOINT`, `R2_BUCKET`,
  `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (tudo-ou-nada), `R2_REGION`
  (`auto`) e `R2_TIMEOUT_MS`. Sem elas, as rotas de fotos respondem 503 em
  development e test; em production, a API recusa iniciar. As duas credenciais
  aceitam `_FILE` (`docs/backend-production-config.md`).
- **Catálogo**: o oficial do frontend
  (`src/modules/torres-vistoria/domain/photos/photo-catalog.ts`,
  `PHOTO_CAPTURE_SECTIONS`) e a cópia mínima do backend
  (`server/src/modules/vistoria/photos/photo-catalog.ts`: chave, nome, tipo e
  máximo; o nome é usado no relatório em PDF),
  mantidas iguais por `tests/unit/app/torres/photo-catalog-parity.test.ts`.

### Limpeza do armazenamento de fotos (P1.6.8)

Rotina `server/src/modules/vistoria/photos/photo-maintenance.ts`, executada pelo
processo `server/src/photo-maintenance.ts` (uma execução por chamada; nenhuma
rota HTTP a dispara). Migration `20261224090000000_add-vistoria-photo-maintenance.sql`.

- **Mesma fila da P1.6.7**, sem mecanismo paralelo: linha com `purged_at` nulo
  e (`stored_at` nulo ou `deleted_at` preenchido). Trata:
  - foto excluída cujo arquivo não foi removido;
  - envio pendente **abandonado** (sem confirmação há mais que
    `PHOTO_CLEANUP_PENDING_MIN_AGE_MINUTES`, mínimo 30, padrão 60): é descartado
    (`deleted_at` sem autor; foto armazenada continua exigindo autor) e o
    arquivo, se chegou ao R2, é removido. Descartar **antes** de remover impede
    que uma confirmação atrasada da API produza foto armazenada sem arquivo.
- **Ordem**: reserva curta no banco (`FOR UPDATE SKIP LOCKED`, até 25 linhas,
  `purge_next_at` = agora + 15 min) → remoção no armazenamento, fora de
  transação → `purged_at` **só depois** de confirmada a remoção (objeto
  inexistente também conta).
- **Chave conferida** antes de apagar: formato da API e igualdade exata com
  `tenants/<empresa da linha>/inspections/<vistoria>/photos/<foto>`. Fora disso,
  nada é apagado e a linha desiste na hora (`invalid_key`).
- **Nova tentativa**: falha grava `purge_attempts` + 1, `purge_failure` (só o
  código) e `purge_next_at` = agora + base × 2^(tentativas anteriores), até o
  máximo (`PHOTO_CLEANUP_RETRY_BASE_SECONDS` 300 e `_MAX_SECONDS` 86400). Ao
  atingir `PHOTO_CLEANUP_MAX_ATTEMPTS` (padrão 8), a linha sai da fila e entra
  em `exhaustedTotal` do resumo (decisão manual; aumentar o limite a reabre).
- **Falhas**: `unavailable`/`unexpected` são temporárias (três seguidas
  interrompem a execução); `rejected` (credencial ou permissão do R2) interrompe
  a execução logo na primeira, para não gastar tentativas de todas as fotos.
- **Concorrência**: trava consultiva de sessão do PostgreSQL numa conexão
  própria (`server/src/infra/database/session-advisory-lock.ts`); outra
  execução em andamento → `skipped`. A reserva por linha protege mesmo se a
  trava se perder, e `SKIP LOCKED` não espera transações da API.
- **Isolamento**: papel técnico `torres_maintenance`
  (docs/backend-database-roles.md), empresa por empresa, com a RLS forçada e o
  contexto `app.tenant_id` da transação. O gatilho do ciclo de vida aceita as
  colunas de controle só antes de `purged_at`, e as tentativas só crescem.
- **Lote**: `PHOTO_CLEANUP_BATCH_SIZE` (padrão 100) por execução, somando todas
  as empresas, visitadas em ordem aleatória.
- **Saída**: uma linha JSON por evento; a última (`PHOTO_CLEANUP_FINISHED`) traz o
  resumo (`claimed`, `abandonedDiscarded`, `purged`, `alreadyPurged`,
  `retryScheduled`, `exhausted`, `invalidKeys`, `exhaustedTotal`,
  `durationMs`). Logs só com códigos, contagens e o id da foto. Código de
  saída: 0 concluída ou ignorada; 1 não executou (configuração, papel, banco);
  2 interrompida (a próxima execução retoma).
- **Execução**: desenvolvimento `npm run maintenance:photos` (em `server/`);
  produção `node dist/photo-maintenance.js` por um agendador externo (cron,
  systemd timer ou job do orquestrador), por exemplo a cada 15 minutos, com
  `MAINTENANCE_DATABASE_URL`, `MAINTENANCE_DATABASE_TLS=verify`, as `R2_*` e,
  opcionalmente, as `PHOTO_CLEANUP_*`. Em production, segredos da API ou das
  migrations no ambiente são recusados. Alertar se o código de saída for 1 ou 2
  repetidamente, ou se `exhaustedTotal` for maior que zero.
- **Fora do escopo**: objeto no bucket sem nenhum registro (exigiria listar o
  bucket; pelo desenho da P1.6.7 isso não acontece) e fotos de vistorias
  excluídas logicamente (continuam guardadas: a exclusão de vistoria não decide
  descarte de arquivos).

## Relatório em PDF da vistoria (P1.6.9)

`GET /api/v1/vistoria/inspections/:id/report` devolve o relatório da vistoria em
PDF, **gerado na hora pela API** (`server/src/modules/vistoria/reports/`). Nada é
gravado: não há arquivo no R2 nem registro no banco. O frontend (detalhe da
vistoria, cartão "Relatório") baixa o arquivo e o entrega ao navegador como
download (`blob:` liberado logo depois).

- **Escopo e permissão**: mesma política do detalhe, do checklist e das fotos
  (`TENANT_MEMBER`: SUPER_ADMIN vê a empresa; INSPECTOR só as vistorias em que
  é o responsável). Empresa e conta só pelo `TenantScope`; nenhuma query string
  é aceita (400). Fora do escopo, excluída ou inexistente: 404, sem ler nenhuma
  foto. Sem rota HEAD automática.
- **Dados**: uma transação no escopo, só com leituras: a vistoria
  (`findInspectionById`), o nome de exibição da empresa, o nome do tipo (mesmo
  se desativado depois), o checklist (catálogo + respostas, o mesmo
  `buildCategories` da tela) e as fotos armazenadas e vigentes. Só o que está
  registrado: campo vazio aparece como "Não informado". O responsável não
  aparece (a conta só tem e-mail, que não vai para o documento).
- **Fotos**: buscadas no armazenamento privado PELA API, conferidas como na
  leitura de uma foto (chave da própria empresa/vistoria/foto, tamanho e
  SHA-256) e regravadas em JPEG de até 1000 px (o pdfkit não embute WebP; a
  regravação descarta metadados). Foto que não vier (armazenamento fora,
  ausente, corrompida, ilegível) vira "Imagem indisponível no momento da
  geração"; o log registra o código `REPORT_PHOTO_UNAVAILABLE` e o motivo
  (`not_found`, `integrity`, `unavailable`, `unreadable`...), com o `photoId`
  mascarado pela higienização dos logs da API. Sem armazenamento
  configurado, o relatório sai com todas as fotos marcadas como indisponíveis.
- **Documento**: A4, cabeçalho com a marca, a empresa, o número e a placa;
  rodapé com data e hora da geração (horário de Brasília), "Página X de Y" e o
  aviso de que é um relatório informativo que não substitui o laudo oficial
  (emitido na conclusão, P1.6.10). Seções: identificação, veículo, cliente,
  checklist (resumo e itens por categoria) e registros fotográficos na ordem do
  catálogo, com legenda e data. Rascunho ganha uma faixa de aviso. Dados
  completos, como no laudo (política de PII: nível "completo" só no PDF).
  Fontes padrão do PDF (Helvetica, WinAnsi): o texto é filtrado, e emojis e
  símbolos fora da fonte são removidos. Nenhum identificador interno no
  documento nem nos metadados.
- **Proteção do processo**: até 2 gerações simultâneas e 4 na fila por
  processo (além disso, 503 `REPORT_BUSY`); fotos buscadas 4 por vez; prazo da
  rota de 90 s (limitado ao tempo de inatividade da conexão), com a busca das
  fotos interrompida se o prazo acabar (503 `REPORT_TIMEOUT`). Falha na
  impressão: 500 `REPORT_GENERATION_FAILED`, sem detalhes.
- **Dependências do servidor**: `pdfmake` (impressão) e `sharp` (fotos) em
  `server/package.json`; as versões são as já instaladas na raiz.
- **Testes**: `tests/server/report-document.test.ts` (definição e impressão),
  `tests/server/reports.test.ts` (API com banco e armazenamento em memória),
  `tests/server/reports.integration.test.ts` (PostgreSQL com o papel da API),
  `tests/unit/infra/torres-api-report.test.ts`,
  `tests/unit/app/torres/torres-inspection-report.test.ts` e
  `tests/integration/torres-inspection-report.browser.test.ts` (Chrome).

## Laudo e conclusão da vistoria (P1.6.10)

Migration `20261225090000000_create-vistoria-inspection-laudos.sql`; código em
`server/src/modules/vistoria/laudos/`; tela `/vistorias/:id/laudo`.

Decisões aprovadas na P1.6.10: parecer e observações técnicas como no legado;
laudo em PDF guardado no armazenamento privado, sem página pública de
validação nesta etapa; para concluir, ao menos uma foto (a obrigatoriedade por
categoria está desligada no legado).

- **Avaliação técnica** (`vistoria.inspection_assessments`, uma por vistoria):
  parecer (`APROVADO`, `APROVADO_COM_OBSERVACOES`, `REPROVADO`) e observações
  técnicas (até 5000 caracteres, várias linhas). Só rascunho a altera, com
  versão própria (409 `ASSESSMENT_VERSION_CONFLICT` sem sobrescrever). Fica numa
  tabela própria, no padrão do checklist, para não mexer nos 20 campos de
  conteúdo da vistoria (criação, edição e resolução de conflito).
- **Requisitos para concluir** (os do laudo do legado): campos obrigatórios
  (tipo, data, cliente, placa, chassi, marca, modelo e situação, os mesmos do
  CHECK da vistoria concluída), checklist completo (nada pendente, "não
  conforme" com observação), ao menos uma foto, parecer e observações com pelo
  menos 10 caracteres. `GET /inspections/:id/laudo` mostra o que falta; a
  conclusão sem eles responde **422 `INSPECTION_INCOMPLETE`** com a lista.
- **Conclusão** (`POST /inspections/:id/complete`, `{ rowVersion }`): UMA
  transação, com a vistoria bloqueada do começo ao fim (checklist, fotos e
  avaliação também passam por esse bloqueio para gravar):
  1. escopo (404), rascunho (409), versão (409) e requisitos (422);
  2. número público `TV-AAAA-NNNNNN` (ano da emissão em Brasília + número da
     vistoria), código de verificação aleatório `TV-XXXX-XXXX-XXXX` (formato do
     legado) e digest SHA-256 do conteúdo (dados, avaliação, checklist e o
     SHA-256 de cada foto);
  3. todas as fotos do armazenamento, conferidas; faltando alguma, **503
     `LAUDO_PHOTOS_UNAVAILABLE`** (o laudo oficial não sai com foto faltando);
  4. PDF impresso (o mesmo modelo do relatório, com título e número do laudo,
     avaliação técnica, seção "Autenticidade" com código e digest e rodapé com
     o código, sem o aviso de "informativo");
  5. PDF gravado no armazenamento privado
     (`tenants/<empresa>/inspections/<vistoria>/laudos/<laudo>.pdf`);
  6. registro em `vistoria.inspection_laudos` (número, código, digest, chave,
     tamanho, SHA-256, quem emitiu e quando), `DRAFT → COMPLETED` e evento
     `completed`.

  Tudo ou nada: falha depois do passo 5 desfaz a transação e remove o arquivo;
  sem armazenamento configurado, 503 antes de qualquer coisa.
- **Banco**: o gatilho da vistoria só aceita `DRAFT → COMPLETED` com o laudo
  emitido na mesma transação, a avaliação completa e ao menos uma foto. O laudo
  é imutável (sem UPDATE, exclusão física ou TRUNCATE; um por vistoria; chave do
  objeto amarrada por CHECK). RLS ENABLE + FORCE nas duas tabelas;
  `torres_runtime` com SELECT/INSERT/UPDATE na avaliação e SELECT/INSERT no
  laudo.
- **Depois de concluída**: dados, checklist, fotos e avaliação recusados (409
  `INSPECTION_INVALID_STATE`, também pelos gatilhos). O laudo é baixado por
  `GET /inspections/:id/laudo/content`: o arquivo GRAVADO, conferido (tamanho e
  SHA-256) antes de sair. O relatório informativo (P1.6.9) continua disponível.
  Arquivar a concluída passa a ser possível (com laudo); desarquivar volta a
  `COMPLETED`.
- **Permissões**: as das vistorias (SUPER_ADMIN e o INSPECTOR responsável);
  empresa e conta só pela sessão; nenhum campo extra no corpo (400).
- **Proteção do processo**: até 2 emissões simultâneas e 4 na fila por processo
  (503 `LAUDO_BUSY`); prazo da rota de até 90 s. A rota de conclusão usa um
  sinal de cancelamento próprio (conexão fechada ou prazo): o `request.signal`
  do Fastify dispara assim que o corpo da requisição termina de ser lido.
- **Tela**: avaliação técnica, pendências com o caminho para corrigir (editar
  dados, checklist, fotos), conclusão com confirmação, laudo emitido com número,
  código e download. O detalhe mostra a situação do laudo.
- **Fora desta etapa**: reemissão ou cancelamento de laudo (a concluída é
  imutável) e responsável/assinatura no PDF (a conta só tem e-mail). A validação
  pública por código veio na P1.7.4 (seção seguinte).
- **Testes**: `tests/server/laudo-rules.test.ts`, `tests/server/laudos.test.ts`,
  `tests/server/laudos.integration.test.ts` (PostgreSQL com o papel da API),
  `tests/unit/infra/torres-api-laudo.test.ts`,
  `tests/unit/app/torres/torres-inspection-laudo.test.ts` e
  `tests/integration/torres-inspection-laudo.browser.test.ts` (Chrome).

## Validação pública do laudo (P1.7.4)

Quem recebe o PDF confere o laudo pelo código de verificação impresso nele, sem
conta nem sessão. Migration `20261226090000000_create-vistoria-laudo-verification.sql`;
código em `server/src/modules/laudo-verification/` (fora de `modules/vistoria`,
porque não há empresa); tela `/validar/:codigo` (`docs/frontend-torres-api.md`).

### Rota

`GET /api/v1/vistoria/public/laudos/:code`, a única rota pública de negócio do
Vistoria (`public: { reason }`).

| Situação | Resposta |
| --- | --- |
| Código fora do formato **ou** inexistente | `200 { "valid": false }`, idêntica nos dois casos |
| Laudo encontrado | `200 { valid: true, laudoNumber, issuedAt, companyName, inspectionDate, integrity }` |
| Querystring (qualquer nome) | `400`, sem consultar o banco |
| Limite por IP (30 / 60 s, além do geral) | `429` com `Retry-After` |
| Sem banco / banco fora do ar | `503` genérico |

- **Formato**: o mesmo do CHECK `inspection_laudos_verification_code_check`
  (`VERIFICATION_CODE_PATTERN` em `laudo-requirements.ts`; um teste compara os
  dois). Fora dele, nem o banco é consultado. O parâmetro não tem padrão no schema
  da rota: um 400 diferenciaria formato de existência.
- **Campos**: só identificação. `companyName` é o nome de exibição da empresa
  (`null` se não houver); `inspectionDate` é `AAAA-MM-DD` (`null` se não houver).
  Nunca cliente, placa, chassi, responsável, ids, chave do objeto, SHA-256 ou digest.
- **Cabeçalhos**: `Cache-Control: private, no-store` em toda resposta da rota,
  inclusive erros e o 429 do limite geral (`onSend` da rota). Sem cookie emitido.
  Sem `HEAD` automático.
- **Laudo de vistoria arquivada** continua válido. Vistoria excluída não é
  encontrada (a concluída nem pode ser excluída; o filtro é defensivo).
- **Logs**: o código nunca é registrado. O caminho da rota sai como
  `/api/v1/vistoria/public/laudos/[REDACTED]` (`logPath`, em
  `infra/logging/logger.ts`); os logs do serviço só têm códigos fixos
  (`LAUDO_CHECK_*`) e, na divergência, o número do laudo.

### Integridade do PDF

O PDF GRAVADO é lido do armazenamento privado pela API (nunca pelo navegador) e
conferido contra o registro da emissão:

| `integrity` | Quando |
| --- | --- |
| `OK` | arquivo lido, com o tamanho e o SHA-256 registrados |
| `FALHA` | arquivo lido, mas tamanho ou SHA-256 diferente (substituído ou adulterado) |
| `INDISPONIVEL` | sem armazenamento configurado, objeto ausente, erro ou prazo do armazenamento, chave fora do formato, leituras demais em andamento |

- **Proteção do processo**: até 2 leituras simultâneas e 6 esperando; além
  disso, `INDISPONIVEL` na hora. Prazo total de 10 s (espera + leitura); vencido,
  `INDISPONIVEL`. A leitura já iniciada ocupa a vaga até terminar (a memória
  continua limitada); quem ainda esperava desiste sem ler.
- A validação nunca altera o banco nem o arquivo.

### Banco: função `vistoria.verify_laudo_code(text)`

A RLS (`ENABLE` + `FORCE`, por `app.tenant_id`) não deixa a API ver laudo sem o
contexto da empresa, e a rota pública não tem empresa. Em vez de afrouxar a RLS
ou os privilégios de `torres_runtime`, a busca é **uma** função `SECURITY DEFINER`
(decisão aprovada na P1.7.4; única exceção do projeto, cobrada por
`tests/server/runtime-grants-architecture.test.ts`):

- **Dona**: `torres_laudo_verifier`, grupo `NOLOGIN` provisionado fora das
  migrations (`docs/backend-database-roles.md`). Não é dono de mais nada e não
  tem `CREATE` no esquema (recebe só durante a transferência, na mesma transação).
- **Leitura do grupo**: `SELECT` por coluna (laudo: identificação, chave, tamanho,
  SHA-256, data; vistoria: empresa, id, data, exclusão; empresa: id e nome de
  exibição) e duas políticas de leitura exclusivas dele (`TO torres_laudo_verifier`;
  na vistoria, só as que têm laudo). As políticas por empresa seguem iguais;
  `torres_runtime` não ganhou política nem coluna.
- **Corpo**: igualdade exata com o código (índice único), junção com vistoria e
  empresa, `deleted_at IS NULL`. Sem SQL dinâmico, padrão ou escrita.
  `STABLE`, `STRICT`, `search_path = pg_catalog, pg_temp`.
- **Execução**: `EXECUTE` revogado de `PUBLIC` e concedido só a `torres_runtime`.
  O dono do banco não executa a função.
- **Down**: o próprio dono remove a função (`SET LOCAL ROLE`, dentro da transação
  da migration); saem as políticas e exatamente os privilégios concedidos. O grupo
  não é removido (é do servidor; ver o procedimento manual).

### Testes

- `tests/server/laudo-verification.test.ts`: padrão × CHECK, serviço (formato,
  inexistente, os três estados, prazo, concorrência), rota (política pública,
  resposta uniforme, querystring, cache, limites, 503, logs) e arquitetura do
  módulo, sem banco.
- `tests/server/runtime-grants-architecture.test.ts`: regras da exceção (guarda do
  papel antes de tudo, uma função, `OWNER TO` só entre o `GRANT` e o `REVOKE` de
  `CREATE`, `EXECUTE` só para `torres_runtime`, políticas só do grupo, Down simétrico).
- `tests/server/laudo-verification-homologation.integration.test.ts`: papel real
  da API em banco temporário; função e dono no catálogo, privilégios por coluna, RLS
  preservada fora da função, busca entre empresas, arquivada, excluída, os três
  estados pela API real e Down/Up. Só pelo procedimento de homologação.

### Limitações

- **Limite por IP em memória**, por processo (`docs/backend-rate-limit.md`). O
  código tem cerca de 60 bits aleatórios; sem Turnstile nesta etapa.
- **Parâmetro acima de 100 caracteres**: o Fastify (`maxParamLength`) responde
  414 antes da rota. Não revela existência (nenhum código válido é tão
  longo), mas a resposta difere do `{ valid: false }`.
- **Conferência lê o PDF inteiro** a cada consulta de laudo existente (até
  50 MiB por arquivo, 2 por vez). Sem cache nesta etapa.
- O PDF do laudo imprime o código, mas não o endereço da validação; a pessoa abre
  `/validar/<código>`. Laudos emitidos são imutáveis.

## Catálogo: cadastro e edição (P1.7.5)

Decisão aprovada: cadastro e edição só para `SUPER_ADMIN`, com nome e valor de referência (o preço já era
obrigatório na tabela e exibido no catálogo; nenhuma regra financeira nova). Sem exclusão física e sem desativação.

### Rotas

| Rota | Corpo | Sucesso |
|---|---|---|
| `POST /api/v1/vistoria/inspection-types` | `{ name, price }` | 201 com `{ id, name, price, sortOrder }` (tipo ativo, ordem 0) |
| `PATCH /api/v1/vistoria/inspection-types/:id` | `name` e/ou `price` | 200 com o tipo |

- **Política:** `requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] }`. `INSPECTOR` e
  `PLATFORM_ADMIN` recebem 403 antes de qualquer consulta. A consulta (`GET`) continua para os dois papéis da
  empresa. CSRF e sessão declarada (`X-Torres-Session`), como toda escrita.
- **Empresa:** só a da sessão (`tenantScopeOf`), em `withTenantTransaction`; o corpo aceita SOMENTE `name` e
  `price` (`propertyNames`), ambos texto JSON (checagem antes da coerção do ajv). Empresa, ativo/inativo e ordem
  nunca são entrada.
- **Regras** (`inspection-type-input.ts`, as mesmas dos CHECKs): nome aparado, 1 a 120 caracteres, sem caracteres de
  controle; preço decimal em texto com 2 casas, sem sinal e sem zeros à esquerda, até `9999999999.99`.
- **Edição:** só de tipo ATIVO da empresa; inexistente, de outra empresa ou inativo → 404
  `INSPECTION_TYPE_NOT_FOUND`, sem distinguir. Campo ausente fica como está.
- **Nome repetido:** 409 `INSPECTION_TYPE_NAME_TAKEN`. Quem decide é o índice único
  `inspection_types_tenant_name_key` (empresa, `lower(name)`), que vale também contra tipos inativos e em corrida
  (23505 → 409). Outros erros do banco: 500 genérico.
- **Concorrência:** a tabela não tem versão; duas edições do mesmo tipo terminam com a última gravação. Os campos
  são só nome e preço, e a corrida de nomes é resolvida pelo índice único.

### Banco

Migration `grant-runtime-inspection-type-writes` (só privilégios, Down revoga exatamente o mesmo):
`INSERT (tenant_id, name, price)` e `UPDATE (name, price)` em `vistoria.inspection_types` para `torres_runtime`.
`id`, `is_active`, `sort_order` e as datas ficam com o padrão da tabela; `updated_at` muda pelo gatilho. Sem
`DELETE`. A RLS (ENABLE + FORCE, com `WITH CHECK`) é a segunda barreira.

### Vínculos e histórico

- As vistorias apontam para o tipo por `(tenant_id, inspection_type_id)` (FK, `ON DELETE RESTRICT`). A edição não
  muda o id: as vistorias continuam no mesmo tipo, e o filtro da listagem por tipo continua igual.
- **Laudos emitidos não mudam:** o PDF e o digest gravados na emissão guardam o nome do tipo daquele momento.
- **Relatório informativo** (P1.6.9) e telas mostram o nome ATUAL do tipo, inclusive em vistorias antigas (como no
  legado). Não há histórico de nomes.

### Testes

`tests/server/inspection-type-writes.test.ts` (rotas, política, validação, SQL e migration, sem banco),
`tests/server/inspection-type-writes-homologation.integration.test.ts` (PostgreSQL com o papel real da API:
privilégios por coluna, RLS, 403, 409 inclusive em corrida, 404 fora da empresa e para inativo, vínculo preservado),
`tests/unit/infra/torres-api-inspection-type-writes.test.ts`, `tests/unit/app/torres/torres-inspection-type-form.test.ts`
e `tests/integration/torres-inspection-types.browser.test.ts` (Chrome).

## Limitações conhecidas

- A RLS não protege conexões de superusuário/`BYPASSRLS`. Desde a P1.5.1 a
  API recusa subir com esse tipo de papel (`docs/backend-database-roles.md`).
  No PostgreSQL **local** (`torres_dev`) o papel restrito já foi provisionado
  manualmente (`torres_runtime` + `torres_app`) e a API sobe com ele. Staging e
  produção ainda **não** estão provisionados.
- Cadastro e edição do catálogo só para `SUPER_ADMIN` (P1.7.5). Exclusão,
  desativação, reativação e ordem de exibição continuam sem rota.
- O frontend Supabase continua usando `public.inspection_types`. Não há
  migração de dados.
- A paginação é por `offset`, o que basta para catálogos pequenos. Listas
  grandes (vistorias) devem avaliar paginação por chave.

## Vistorias: fundação (P1.4.4.3)

Migration: `server/migrations/20261208200000000_create-vistoria-inspections.sql`.
Código em `server/src/modules/vistoria/inspections/`: `inspection-input.ts`
(Zod), `inspection-repository.ts`, `inspection-service.ts` e
`inspections.routes.ts`.

### Modelo

| Tabela | Papel |
|---|---|
| `vistoria.inspection_counters` | último número por empresa (`tenant_id` PK) |
| `vistoria.inspections` | vistorias; nascem `DRAFT` |
| `vistoria.inspection_events` | trilha de auditoria (somente acréscimo) |

- **`inspections`:**
  - identificação: `id`, `tenant_id`, `number` (único por empresa), `status`
    (`DRAFT`/`COMPLETED`/`ARCHIVED`);
  - arquivamento: `status_before_archive`, `archived_at`;
  - pessoas e tipo: `inspection_type_id`, `responsible_account_id`,
    `created_by_account_id`;
  - agenda: `inspection_date`, `inspection_time`, `location`;
  - cliente: `client_name`, `client_document`, `client_phone`, `client_email`;
  - veículo: `plate`, `chassis`, `renavam`, `brand`, `model`, `version`,
    `color`, `fuel`, `manufacture_year`, `model_year`, `mileage`, `situation`;
  - controle: `row_version`, `created_at`, `updated_at`, `deleted_at`,
    `deleted_by_account_id`.
- **FKs compostas** (amarram a empresa; verificações de FK não dependem da RLS):
  - `(tenant_id, inspection_type_id) → vistoria.inspection_types (tenant_id, id)`.
    A migration acrescenta `UNIQUE (tenant_id, id)` ao catálogo. Tipo nulo no
    rascunho não é verificado (`MATCH SIMPLE`);
  - responsável, criador e quem excluiu: `(<conta>, tenant_id) → iam.memberships (account_id, tenant_id)`;
  - eventos: `(tenant_id, inspection_id) → vistoria.inspections (tenant_id, id)`;
    ator `account_id → iam.accounts ON DELETE SET NULL`.
- **CHECKs:**
  - status;
  - arquivamento coerente (arquivada ⇔ data ⇔ status anterior);
  - exclusão lógica nunca de concluída;
  - completude obrigatória **só** em `COMPLETED`;
  - situação, data (1990 a 2100), anos (1900 a 2100), quilometragem
    (0 a 9.999.999);
  - placa `^[A-Z0-9]{1,10}$`, chassi `^[A-Z0-9]{1,17}$`, RENAVAM só dígitos
    (1 a 11);
  - e-mail e textos sem espaços nas pontas e sem controle
    (`vistoria.is_clean_text`).
- **Gatilhos:**
  - na inserção, só `DRAFT`, sem arquivamento nem exclusão e com
    `row_version = 1`;
  - na atualização, `id`, `tenant_id`, `number`, criador e `created_at` são
    imutáveis e **nenhuma transição para `COMPLETED`** (só a futura emissão do
    laudo a habilitará); `row_version` e `updated_at` pelo banco.
- **Numeração:**
  - `INSERT … ON CONFLICT (tenant_id) DO UPDATE SET last_number = last_number + 1 RETURNING`,
    na **mesma transação** da vistoria e do evento;
  - a linha do contador fica bloqueada até o fim da transação: criações
    simultâneas da mesma empresa são serializadas;
  - em falha, o `ROLLBACK` devolve o número (sem buracos);
  - sem `MAX + 1`.
- **RLS `ENABLE` + `FORCE`** nas três tabelas, por `vistoria.current_tenant_id()`.
  Os eventos têm só políticas de `SELECT` e `INSERT`: `UPDATE` e `DELETE` não
  alteram nada.
- **Eventos:** só o tipo `created` nesta etapa. `changed_fields` guarda **nomes**
  de colunas (verificados contra uma lista fechada), nunca valores.
- **Rascunho sem placeholders:** campo não informado (ou vazio) é `NULL`.

### Escopo e identidade

- **Empresa, responsável e criador vêm de `tx.scope`.** A criação usa
  `responsible = created_by = tx.scope.accountId`.
- **Escopo do responsável:** decidido no repositório (`responsibleScopeOf`),
  com falha fechada. Só `SUPER_ADMIN` vê a empresa toda; `INSPECTOR` (ou
  qualquer outro papel) vê apenas as vistorias em que é o responsável.
- **Fora do escopo → 404:** outra empresa, outro responsável e vistoria
  excluída têm a mesma resposta, que nada revela.
- **Sem reatribuição nesta etapa.**

### API

Todas com `requirePrincipal` de `TENANT_MEMBER` (`SUPER_ADMIN`, `INSPECTOR`).
`PLATFORM_ADMIN` → 403. Nomes fora da lista na entrada → 400 (`propertyNames`):
`tenantId`, `responsibleAccountId`, `createdByAccountId`, `status` e `number`
nunca são aceitos.

| Rota | Entrada | Resposta |
|---|---|---|
| `POST /api/v1/vistoria/inspections` | campos do rascunho (camelCase, todos opcionais): `inspectionTypeId`, `inspectionDate` (AAAA-MM-DD), `inspectionTime` (HH:MM), `location`, `clientName`, `clientDocument`, `clientPhone`, `clientEmail`, `plate`, `chassis`, `renavam`, `brand`, `model`, `version`, `color`, `fuel`, `manufactureYear`, `modelYear`, `mileage`, `situation` | **201** com a vistoria; **422** `INSPECTION_TYPE_UNAVAILABLE` (tipo inexistente, inativo ou de outra empresa) |
| `GET /api/v1/vistoria/inspections/:id` | `id` (uuid) | **200** com a vistoria; **404** `INSPECTION_NOT_FOUND` |
| `GET /api/v1/vistoria/inspections` | `limit` (1 a 100, padrão 25), `offset` (0 a 10.000), `sort` (`createdAt`, `number`, `inspectionDate`, sempre decrescente), `status`, `plate` + `plateMatch` (`prefix` padrão ou `exact`), `clientName` (trecho, `ILIKE` com `%`, `_` e `\` escapados), `inspectionTypeId` | **200** `{ items, page: { limit, offset, total } }` (resumo). Sem `status`, itens e total **excluem `ARCHIVED`**; `status=ARCHIVED` lista só as arquivadas (contrato da P1.4.4.4, etapa 2). Excluídas nunca aparecem |

**Normalização (Zod):**
- textos aparados (vazio → `NULL`);
- placa, chassi e RENAVAM sem espaço, ponto, hífen ou barra, e em maiúsculas
  (sem exigir Mercosul nem VIN de 17);
- e-mail em minúsculas;
- datas reais.

Mensagens de erro citam o campo e a regra, nunca o valor.

### Testes

| Arquivo | O que cobre |
|---|---|
| `tests/server/inspections.test.ts` | Zod (normalização, limites, nomes recusados, sem eco do valor), escape de `LIKE`, SQL aceito pela guarda, rotas com banco falso (ordem na transação, parâmetros do escopo, 400/401/403/404/422/500/503, contrato de saída, política das rotas) |
| `tests/server/business-data-architecture.test.ts` | regras de SQL por tipo de instrução, `$1` = empresa do escopo em todo `tx.query`, e o texto da migration (FKs compostas, CHECKs, RLS, políticas dos eventos, Down) |
| `tests/server/inspections.integration.test.ts` | PostgreSQL real em banco temporário `torres_insptest_*`: criação e eventos, `NULL` sem placeholder, numeração por empresa, concorrência (12 criações simultâneas), rollback com falha no evento, escopo `INSPECTOR`/`SUPER_ADMIN`, isolamento entre empresas, filtros reais, tipo de outra empresa ou inativo, FKs compostas, gatilhos, RLS e eventos somente acréscimo |

### Limitações e pendências

- A RLS cobre a empresa; o escopo do responsável fica na aplicação, coberto por
  testes. Levá-lo para o banco exigiria um contexto adicional, que a guarda de
  SQL não permite hoje.
- A FK para `iam.memberships` não confere o `status` do vínculo: um
  responsável revogado continua referenciado (ele mesmo perde o acesso). A
  reatribuição, quando existir, deve exigir vínculo `active`.
- Edição, arquivamento, desarquivamento e exclusão lógica: P1.4.4.4. A etapa 1
  (modelo de dados) está na seção seguinte; as rotas estão implementadas na
  seção "Vistorias: edição e ciclo de vida pela API (P1.4.4.4, etapa 2)".
- Conclusão (`COMPLETED`) só com a emissão oficial do laudo (P1.6.10, seção
  "Laudo e conclusão da vistoria").
- Busca por nome do cliente com `ILIKE '%…%'`: sem índice de trigramas
  (`pg_trgm` exige criar uma extensão). Aceitável no volume atual.
- A migration não foi aplicada no `torres_dev`: `npm run api:migrate`.

## Vistorias: ciclo de vida no banco (P1.4.4.4, etapa 1)

Migration: `server/migrations/20261208230000000_add-vistoria-inspection-lifecycle.sql`.
Só o modelo de dados: na etapa 1, **nenhuma rota de escrita** (PATCH, arquivar,
desarquivar, excluir) existia ainda; elas chegaram na etapa 2 (seção
seguinte). O banco recusa sozinho qualquer transição
fora da lista, sem depender da validação da API.

### Atualização (`vistoria.inspections_before_update`, substituída)

Classificada pelo estado **anterior**; uma instrução faz **uma** operação:

| Estado anterior | Permitido |
|---|---|
| `DRAFT` | editar conteúdo (continua `DRAFT`) · arquivar · excluir |
| `ARCHIVED` | desarquivar · excluir (só se arquivada a partir de `DRAFT`) |
| `COMPLETED` | arquivar |
| excluída | nada (terminal) |

- **Imutáveis:** `id`, `tenant_id`, `number`, `created_by_account_id`,
  `created_at` e **`responsible_account_id`** (não há reatribuição nesta fase).
- **Editar:** só os 20 campos de conteúdo, só em `DRAFT`, sem mexer em status,
  arquivamento ou exclusão.
- **Arquivar** (`DRAFT`/`COMPLETED` → `ARCHIVED`): `status_before_archive`
  precisa ser **igual ao status anterior** (não se forja `COMPLETED`);
  `archived_at` obrigatório, gravado com o relógio do banco (`now()`).
- **Desarquivar** (`ARCHIVED` → anterior): volta **exatamente** a
  `status_before_archive`, com os dois metadados limpos. É o único caminho
  para `COMPLETED` nesta fase, e só para quem já era `COMPLETED` antes de
  arquivar. A conclusão continua exclusiva da futura emissão do laudo; o CHECK
  de completude continua valendo.
- **Excluir (lógica):** só `deleted_at` + `deleted_by_account_id` (data pelo
  relógio do banco), sem mudar status. Estados: `DRAFT` ou `ARCHIVED` vinda de
  `DRAFT`. Nunca `COMPLETED` (nem arquivada a partir dela). Depois, a linha é
  terminal: restaurar exigirá uma nova migration.
- **Sem alteração → recusado:** cada `UPDATE` gera uma versão (`row_version`
  +1 e `updated_at` pelo banco; valores enviados para elas são ignorados).
- Erros: `check_violation` (23514).

### Exclusão física, TRUNCATE e RLS

- `BEFORE DELETE` em `inspections` sempre recusa (`restrict_violation`, 23001).
- `BEFORE TRUNCATE` (por instrução) nas três tabelas: o `TRUNCATE` ignora a RLS.
- Políticas por comando em `inspections` e `inspection_counters`: `SELECT`,
  `INSERT` e `UPDATE` pela empresa do contexto. **Nenhuma `FOR ALL` e nenhuma
  de `DELETE`** (um `DELETE` afeta 0 linhas). Eventos seguem só com `SELECT` e
  `INSERT`. `ENABLE` + `FORCE` inalterados.

### Eventos

| Evento | `from_status` | `to_status` | `changed_fields` | `row_version` |
|---|---|---|---|---|
| `created` | `NULL` | `DRAFT` | nomes preenchidos | `= 1` |
| `updated` | `DRAFT` | `DRAFT` | **não vazio** | `> 1` |
| `archived` | `DRAFT` ou `COMPLETED` | `ARCHIVED` | vazio | `> 1` |
| `unarchived` | `ARCHIVED` | `DRAFT` ou `COMPLETED` | vazio | `> 1` |
| `deleted` | `DRAFT` ou `ARCHIVED` | igual ao anterior | vazio | `> 1` |

- CHECK de formato com `ELSE false` **e** `COALESCE(…, false)`: tipo
  desconhecido ou comparação com `NULL` nunca passam (antes, um `CASE` sem
  `ELSE` resultava em `NULL`, que o CHECK aceita).
- **Coerência com a vistoria** (gatilho `BEFORE INSERT`): o evento descreve o
  estado **atual** dela, ou seja, a mesma `row_version`, `to_status` igual ao status
  e `deleted` somente se a vistoria estiver excluída. `UNIQUE (tenant_id, inspection_id, row_version)`:
  no máximo um evento por versão. A leitura passa pela RLS (sem `SECURITY DEFINER`).
- Continuam: só nomes de campos (lista fechada), nunca valores; sem `UPDATE`,
  `DELETE` ou `TRUNCATE`.
- O banco **não obriga** que toda versão tenha evento: gravar o evento na
  mesma transação é dever do serviço, que já o faz desde a etapa 2 (evento
  gravado na mesma transação da operação; falha no evento desfaz tudo).

### Down

Recusa (sem alterar nada) se houver eventos de tipos novos, vistorias
arquivadas ou excluídas, que o modelo anterior não representa. Nenhum dado é
apagado. `NO FORCE` só para a verificação, `FORCE` restaurado na mesma
transação; depois restaura função, políticas `FOR ALL` e CHECKs originais.
Sem `CASCADE`.

### Testes

| Arquivo | O que cobre |
|---|---|
| `tests/server/inspection-lifecycle-migration.test.ts` | texto da migration: regras da função, `DELETE`/`TRUNCATE`, políticas sem `FOR ALL`, CHECK com `ELSE false`, Down (guarda antes de qualquer mudança, `FORCE` restaurado, corpo original idêntico) |
| `tests/server/inspection-lifecycle.integration.test.ts` | PostgreSQL real em `torres_insltest_*`: responsável imutável, status anterior forjado, edição fora de `DRAFT`, exclusão terminal, `DELETE` físico, `TRUNCATE` nas três tabelas, eventos inválidos, arquivar/desarquivar, `ARCHIVED → COMPLETED` legítimo (fixture `COMPLETED` com gatilho desligado só dentro de transação desfeita), Down recusado e ida e volta Down/Up |

## Vistorias: edição e ciclo de vida pela API (P1.4.4.4, etapa 2)

Código em `server/src/modules/vistoria/inspections/` (entrada, repositório,
serviço e rotas). Nenhuma migration nova: a API respeita as regras do banco da
etapa 1, e o banco continua recusando sozinho qualquer transição fora delas.

### Rotas

| Rota | Papéis | Entrada | Sucesso |
|---|---|---|---|
| `PATCH /api/v1/vistoria/inspections/:id` | `SUPER_ADMIN`, `INSPECTOR` (só as suas) | `{ rowVersion, ...campos }`: os mesmos 20 campos da criação, todos opcionais, ao menos um | **200** com a vistoria |
| `POST /api/v1/vistoria/inspections/:id/archive` | `SUPER_ADMIN`, `INSPECTOR` (só as suas) | `{ rowVersion }` | **200** |
| `POST /api/v1/vistoria/inspections/:id/unarchive` | `SUPER_ADMIN`, `INSPECTOR` (só as suas) | `{ rowVersion }` | **200** |
| `DELETE /api/v1/vistoria/inspections/:id?rowVersion=n` | **só** `SUPER_ADMIN` (`INSPECTOR` → 403) | `rowVersion` na querystring; corpo **exatamente** `{}` com `Content-Type: application/json` (exigido pelo CSRF em todo método mutável; qualquer campo no corpo → 400 `rule: "maxProperties"`) | **204** |

Erros comuns: **400** `VALIDATION_ERROR` (nome fora da lista, `rowVersion`
ausente ou fora da faixa, PATCH sem nenhum campo, tipo JSON incompatível —
`rule: "type"`), **404** `INSPECTION_NOT_FOUND`
(inexistente, de outra empresa, de outro responsável ou excluída — mesma
resposta), **409** `INSPECTION_VERSION_CONFLICT` (versão desatualizada),
**409** `INSPECTION_INVALID_STATE` (estado incompatível), **409**
`INSPECTION_REPORT_REQUIRED` (arquivar `COMPLETED`), **422**
`INSPECTION_TYPE_UNAVAILABLE` (troca para tipo inexistente, inativo ou de outra
empresa).

### Regras

- **PATCH:** só `DRAFT`. Campo **ausente** fica como está; `null` (ou texto
  vazio) **limpa**. Empresa, número, criador, responsável, status e metadados
  de arquivamento/exclusão nunca são aceitos (`propertyNames` → 400). Sem
  mudança efetiva (inclusive `HH:MM` igual a `HH:MM:SS` e uuid em maiúsculas):
  **200** com o estado atual, sem evento e sem nova versão. Manter um tipo que
  ficou inativo é permitido; trocar exige tipo ativo da empresa.
- **Arquivar:** `DRAFT`; `COMPLETED` só com o laudo oficial emitido (P1.6.10).
  Concluída sem laudo: **409 `INSPECTION_REPORT_REQUIRED`**.
- **Desarquivar:** volta **exatamente** ao status guardado pelo banco
  (`status_before_archive`); o destino nunca vem do cliente.
- **Excluir (lógica):** `DRAFT` ou `ARCHIVED` vinda de `DRAFT`; nunca
  `COMPLETED` (nem arquivada a partir dela). Grava `deleted_at` e
  `deleted_by_account_id` (conta da sessão). Depois, a vistoria é terminal:
  toda rota responde 404. Nenhum `DELETE` físico.
- **DELETE e CSRF:** o CSRF exige `Content-Type: application/json` em todo
  método mutável, inclusive `DELETE` (sem ele → 403 no `onRequest`, antes da
  sessão e da política), e o Fastify recusa JSON vazio (400). Por isso o
  contrato é corpo `{}` — como no logout. O schema `{ type: "object",
  maxProperties: 0 }` **não** usa `additionalProperties: false`, então o
  `removeAdditional` padrão do Fastify não descarta nada em silêncio: qualquer
  campo é recusado com 400.
- **Concorrência:** cada operação é **uma** `withTenantTransaction`:
  1. `SELECT ... FOR UPDATE` no escopo da sessão (empresa + responsável quando
     não é `SUPER_ADMIN`; não excluída) → 404 se nada;
  2. versão diferente → 409; 3. estado incompatível → 409;
  4. `UPDATE` que repete versão, estado, exclusão e escopo no `WHERE`;
  5. evento (`updated`/`archived`/`unarchived`/`deleted`, só nomes de campos)
     na mesma transação; falha no evento desfaz tudo (500 genérico).
  A segunda de duas operações concorrentes espera o bloqueio, relê a versão
  nova e recebe 409.
- **Identidade:** empresa, conta e papel vêm só de `tenantScopeOf(request)`;
  a exclusão repete a verificação de `SUPER_ADMIN` no serviço.
- **Tipos JSON estritos no corpo:** o ajv do Fastify roda com
  `coerceTypes: 'array'` e converteria, por exemplo, `true`, `"2"` ou `[2]` em
  número e `123` em texto. PATCH, archive e unarchive têm um `preValidation`
  que, **antes** dessa conversão, confere o tipo JSON original de cada campo
  presente contra o `type` declarado no schema da rota (`rowVersion`: número;
  textos, datas, uuid e `situation`: texto ou `null`; anos e quilometragem:
  número ou `null`) → **400**. Formato, limites, enumerações e nomes
  desconhecidos continuam com o schema e o Zod. A querystring do `DELETE` e o
  `POST` de criação não mudam.
- **Listagem:** sem filtro de `status`, a listagem e a contagem excluem
  `ARCHIVED` (mesma condição nas duas: `($3 IS NULL AND status <> 'ARCHIVED')
  OR status = $3`); `status=ARCHIVED` mostra só as arquivadas. Exclusão
  lógica, empresa e responsável continuam filtrados como antes.

### Testes

| Arquivo | O que cobre |
|---|---|
| `tests/server/inspection-lifecycle-routes.test.ts` | banco falso: ordem na transação, parâmetros do escopo, ausente × `null`, campos recusados, tipos JSON originais (`preValidation`), sem mudança (uuid com letras em maiúsculas), 404/409/422/400/403/500, CSRF (`DELETE` sem `Content-Type` → 403 `CSRF_REJECTED`), `INSPECTOR` no `DELETE` com CSRF válido → 403 `ROLE_NOT_ALLOWED`, corpo do `DELETE` diferente de `{}` → 400, nenhum `DELETE` físico |
| `tests/server/inspection-lifecycle-routes.integration.test.ts` | PostgreSQL real em `torres_insptest_*`: PATCH parcial e eventos, sem mudança, versão desatualizada, concorrência (edição × edição, edição × arquivamento), arquivar/desarquivar, `COMPLETED` (fixture), exclusão terminal, papel/responsabilidade, isolamento entre empresas, tipos JSON recusados, listagem sem arquivadas por padrão (itens e total) e com `status=ARCHIVED`, excluídas ausentes, rollback com falha no evento |

### Pendências

- O detalhe não expõe `archivedAt` nem `statusBeforeArchive` (contrato existente
  preservado).
- Arquivar `COMPLETED` exige o laudo emitido (P1.6.10).

## Checklist da vistoria (P1.6.5)

Respostas do checklist por item, com versão própria. Decisões aprovadas na P1.6.5: catálogo fixo como constante no
backend, salvamento por item com concorrência otimista do item, conclusão por validação calculada (sem estado gravado).

### Catálogo

`server/src/modules/vistoria/checklist/checklist-catalog.ts`: as mesmas 8 categorias e 45 itens do legado
(`src/modules/torres-vistoria/domain/checklist/checklist-catalog.ts`), iguais para todo tipo de vistoria, com rótulo,
descrição e critério. O backend só aceita respostas para estes itens. Mudar um item exige mudar os dois lados; o teste
`tests/unit/app/torres/torres-inspection-checklist.test.ts` compara item a item.

### Modelo (`vistoria.inspection_checklist_items`)

Migration `20261222120000000_create-vistoria-inspection-checklist`.

- Uma linha por (empresa, vistoria, categoria, item). Item sem linha = `PENDENTE`, versão 0.
- `status`: `PENDENTE`, `CONFORME`, `NAO_CONFORME`, `NA` (os do legado). `notes`: até 1000 caracteres, aparada,
  aceita quebra de linha, sem outro caractere de controle.
- FKs compostas: vistoria da MESMA empresa (`(tenant_id, inspection_id)`); criador e autor da última alteração com vínculo
  na MESMA empresa.
- Gatilho `inspection_checklist_items_before_write`: só rascunho (DRAFT, não excluído) recebe respostas; empresa, vistoria,
  item, criador e `created_at` imutáveis; UPDATE sem mudança recusado; `row_version` e `updated_at` pelo banco.
- Sem exclusão física (gatilho e nenhuma política de DELETE); TRUNCATE recusado. RLS ENABLE + FORCE, políticas por comando.
- `torres_runtime`: `SELECT, INSERT, UPDATE`.
- Down: recusa se houver respostas.
- A trilha `vistoria.inspection_events` é por versão da VISTORIA; o checklist não muda essa versão, então não entra nela.
  Cada linha guarda quem e quando alterou por último. Uma trilha própria do checklist fica pendente.

### Rotas

| Rota | Uso |
| --- | --- |
| `GET /api/v1/vistoria/inspections/:id/checklist` | Catálogo com a resposta de cada item, `editable` (só rascunho) e o resumo. Qualquer status, no escopo da sessão. |
| `PUT /api/v1/vistoria/inspections/:id/checklist/items` | Grava UM item: `{ category, itemName, status, notes, rowVersion }`. |

- Política das vistorias: TENANT_MEMBER (SUPER_ADMIN e INSPECTOR); INSPECTOR só nas vistorias em que é o responsável.
  Fora do escopo, excluída ou inexistente: 404 `INSPECTION_NOT_FOUND`, sem distinguir.
- Gravação numa transação: a vistoria é bloqueada no escopo (`FOR UPDATE`, que também serializa as gravações do
  checklist dela); não rascunho → 409 `INSPECTION_INVALID_STATE`; versão do item diferente → 409
  `CHECKLIST_ITEM_VERSION_CONFLICT`, sem sobrescrever; sem mudança efetiva → estado atual, sem nova versão. A versão da
  vistoria não muda.
- Empresa e conta só do `TenantScope`; o corpo recusa qualquer outro nome (400), e item fora do catálogo também.
- Resumo e conclusão: completo = nenhum `PENDENTE` e toda resposta `NAO_CONFORME` com observação (regra do legado).

### Testes

- `tests/server/checklist.test.ts`: rotas, política, validação e concorrência, sem banco.
- `tests/server/checklist.integration.test.ts`: RLS, gatilhos, FKs, concorrência real e isolamento no PostgreSQL
  (banco temporário; só pelo procedimento de homologação).

## Dashboard: indicadores operacionais (P1.7.1)

Só leitura e só agregações de `vistoria.inspections`, calculadas no PostgreSQL. Não inclui receita, despesas nem
lucro (dependem do Financeiro). Sem migration: usa as tabelas, os índices e a RLS existentes. Código em
`server/src/modules/vistoria/dashboard/`.

### Rotas

| Rota | Resposta |
| --- | --- |
| `GET /api/v1/vistoria/dashboard/summary` | `{ scope, inspections: { total, draft, completed, archived } }` |
| `GET /api/v1/vistoria/dashboard/monthly?year=AAAA` | `{ scope, year, months: [{ month: "AAAA-MM", inspections }] }` (sempre 12 itens) |
| `GET /api/v1/vistoria/dashboard/brands` | `{ scope, items: [{ brand, count }], others, unknown, total }` |

- Política das vistorias: TENANT_MEMBER (SUPER_ADMIN e INSPECTOR). PLATFORM_ADMIN → 403.
- `scope`: `TENANT` (SUPER_ADMIN, empresa inteira) ou `OWN` (demais papéis: só as vistorias em que a conta é a
  **responsável**, `responsible_account_id`). Decidido por `responsibleScopeOf(tx)`, a mesma regra da listagem.
- Querystring: `summary` e `brands` não aceitam parâmetros; `monthly` aceita só `year` (4 dígitos, 2000–2100,
  obrigatório). Qualquer outro nome (`tenantId`, `accountId`, `responsibleId`…) → 400, sem abrir transação.
- `Cache-Control: no-store`. GET não exige `X-Torres-Session`.

### Regras

- Excluídas (`deleted_at`) nunca contam. Os três status contam, inclusive ARCHIVED (de DRAFT ou de COMPLETED).
- Totais: `total = draft + completed + archived`; vistoria sem `inspection_date` entra no total.
- Evolução mensal: pelo mês de `inspection_date` (intervalo `[1º/jan do ano, 1º/jan do ano seguinte)`); sem data
  fica fora. Meses sem vistorias = 0.
- Marcas, de todas as datas: espaços nas pontas removidos e espaços repetidos reduzidos a um; o agrupamento ignora
  maiúsculas/minúsculas. Nula ou vazia = `unknown`. Nome exibido: a grafia normalizada mais frequente do grupo
  (empate pela ordem binária). Top 10 por quantidade (empate pela marca normalizada); as demais somam em `others`.
  `total = soma dos itens + others + unknown`.
- Toda consulta tem `tenant_id = $1` e o filtro do responsável (`$2`) no WHERE da única leitura da tabela, antes
  de qualquer COUNT ou GROUP BY. Nenhuma resposta traz conta, nome ou id de responsável.

### Testes

- `tests/server/dashboard.test.ts`: entrada, série de 12 meses, normalização e top 10, rotas (401, 403, 400, 503,
  escopo, contrato, `no-store`) e arquitetura do módulo, sem banco.
- `tests/server/dashboard-homologation.integration.test.ts`: papel real da API em banco temporário; duas empresas,
  dois vistoriadores, todos os status, excluídas, arquivadas de DRAFT e de COMPLETED, sem data, variações de marca,
  31/dez–1º/jan, RLS sem contexto e consistência com a listagem. COMPLETED é gerada pelo dono do banco temporário
  com o gatilho desligado só na transação (a conclusão real exige laudo). Só pelo procedimento de homologação.

### Limitações

- A chave de marca usa `lower()` do PostgreSQL: a comparação sem caixa de letras acentuadas depende do locale do
  banco. Acentos não são ignorados (`Citroen` ≠ `Citroën`).
- Sem índice `(tenant_id, responsible_account_id, inspection_date)`: a evolução mensal do INSPECTOR usa os índices
  existentes. Avaliar só se o volume exigir.
