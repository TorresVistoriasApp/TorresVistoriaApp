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
- **Se a `DATABASE_URL` da API usar esse papel**, como no exemplo de
  `server/.env.example` (`torres_local`), a RLS não protege a API no
  `torres_dev`, e só a primeira barreira (filtro explícito da aplicação) vale.
- Para conferir sem expor segredos, consulte, conectado como o papel da API:
  `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`.

A proteção do banco exige um papel de aplicação sem esses atributos,
pendência já registrada como "papel de banco da API" (trilha P1.3.7.x). O
teste de integração verifica essa pré-condição para o papel de teste e falha
com mensagem clara se ela não valer.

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

Não há criação, edição nem exclusão nesta etapa.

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

## Decisão: armazenamento de arquivos (não implementado)

Fotos, laudos, logos e avatares usarão **Cloudflare R2**:

- **bucket privado**, sem leitura pública;
- **chave de objeto com a empresa** (prefixo por `tenant_id`), derivada no
  servidor a partir do `TenantScope`, nunca do cliente;
- acesso só por **URLs assinadas de curta duração**, emitidas pela API depois
  de validar o `TenantScope` e o vínculo do arquivo com um registro da empresa
  (por exemplo, a foto pertence a uma vistoria da empresa da sessão);
- o envio também por URL assinada (ou pela API), com tipo e tamanho validados;
- os metadados (caminho, tipo, tamanho, hash) ficam em tabelas `vistoria.*`
  com a mesma RLS.

A implementação fica para a etapa de fotos e laudos.

## Limitações conhecidas

- A RLS não protege conexões de superusuário/`BYPASSRLS` (o `torres_dev`
  local hoje). Pendência: papel de banco da API (P1.3.7.x).
- Não há escrita no catálogo (cadastro e edição ficam para uma etapa própria,
  só para `SUPER_ADMIN`).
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
| `GET /api/v1/vistoria/inspections` | `limit` (1 a 100, padrão 25), `offset` (0 a 10.000), `sort` (`createdAt`, `number`, `inspectionDate`, sempre decrescente), `status`, `plate` + `plateMatch` (`prefix` padrão ou `exact`), `clientName` (trecho, `ILIKE` com `%`, `_` e `\` escapados), `inspectionTypeId` | **200** `{ items, page: { limit, offset, total } }` (resumo) |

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
- Edição, arquivamento, desarquivamento e exclusão lógica: P1.4.4.4. Novos
  tipos de evento ampliam o `CHECK` de `inspection_events` nessa etapa.
- Conclusão (`COMPLETED`) só com a emissão oficial do laudo.
- Busca por nome do cliente com `ILIKE '%…%'`: sem índice de trigramas
  (`pg_trgm` exige criar uma extensão). Aceitável no volume atual.
- A migration não foi aplicada no `torres_dev`: `npm run api:migrate`.
