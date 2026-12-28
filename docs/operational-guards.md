# Proteções operacionais (Fase 1B)

Este documento inventaria comandos Supabase e fluxos de desenvolvimento/teste, e descreve onde há validação de destino versus produção versionada (`supabase/config.toml` → `project_id`).

## Produção versionada

A referência de produção é lida **somente** de `project_id` em `supabase/config.toml`. Não é necessário expor URLs ou chaves no repositório para os guardas funcionarem.

## Camadas de proteção

| Camada | O que cobre | O que **não** cobre |
|--------|-------------|---------------------|
| Scripts npm do projeto (`dev`, `dev:staging`, `db:*`, `supabase:cli`) | Validação de destino antes de Vite ou CLI | — |
| Wrapper `supabase-with-config-env.mjs` | Leitura/escrita remota via CLI (exceto whitelist local) | Invocações fora do wrapper |
| Documentação + política de equipe | Bypass consciente | Bloqueio técnico universal |

**Limitação operacional:** o repositório **não impede** `npx supabase` / binário `supabase` no PATH, nem `supabase gen types` manual. Use os scripts npm documentados abaixo.

## Wrapper oficial da CLI

| Caminho | Guarda |
|--------|--------|
| `npm run supabase:cli -- <args>` | Sim (`supabase-cli-invocation-guard.mjs`) |
| `npm run db:push` / `db:reset` / `db:seed` / `db:migrate` | Sim (mesmo wrapper) |

O wrapper:

- **Bloqueia** `supabase link` e `supabase unlink` (fase operacional separada).
- **Bloqueia** qualquer argumento `--linked` / `--linked=…` (redireciona para o projeto remoto linkado).
- **Não exige** destino cloud para invocações **locais** na whitelist (`start`/`stop`/`status`, `gen types --local`, `test db --local`, `--help`). `--local` sozinho em outros subcomandos **não** reduz exigências (ex.: `db push --local` continua na política remota).
- **Não interpreta** `TORRES_CLI_TARGET_REF` como prova de Postgres local — essa variável confirma apenas o **projeto cloud** associado ao workspace (staging/produção versionada).
- Classifica o destino em três categorias (ver abaixo) e **falha fechado** se a política não for satisfeita **antes** de `spawnSync`.

### Política de destino (S1.3E)

| Classe | Exemplos | O que o wrapper exige |
|--------|----------|------------------------|
| `local_stack_only` | `start`, `stop`, `status`, `gen types --local`, `test db --local` | Nada além de não usar `--linked` |
| `local_docker_db_write` | `db reset`, `db seed`, `migration up` (com ou sem `--local`, sem `--linked`) | `TORRES_LOCAL_DB_WRITE_CONFIRM=1` — confirma **intenção** de mutar o Postgres da stack local; **não** comprova host, porta nem destino real |
| `remote_cloud` | `db push`, `db pull`, `migration list`, `functions deploy`, … | `TORRES_CLI_TARGET_REF` + link/`DB_PROJECT_ID` alinhados; produção versionada exige também `TORRES_ALLOW_PROD_DB_WRITE=1` |

Procedimento obrigatório antes de `db reset` / captura de schema local (fase operacional):

1. `npm run supabase:cli -- start` (somente após autorização).
2. `npm run supabase:cli -- status` — confirmar URLs **loopback** (ex.: `127.0.0.1:54321` / DB na porta do `config.toml`).
3. Exportar `TORRES_LOCAL_DB_WRITE_CONFIRM=1` no shell da sessão.
4. Executar `npm run db:reset` **sem** `--linked`.
5. Não usar `npx supabase` direto (bypass).

Operações destrutivas (`db reset`, `db seed`, `migration up`) **sempre** exigem `TORRES_LOCAL_DB_WRITE_CONFIRM=1`, inclusive se o argv incluir `--local`. A confirmação não substitui o checklist acima. Esta documentação **não** autoriza iniciar o Supabase nem executar reset — apenas descreve a política do wrapper.

Limitação residual: invocar o binário `supabase` fora de `scripts/supabase-with-config-env.mjs` **não é bloqueável** pelo Node; `npm run test:db` e demais scripts `db:*` devem passar pelo wrapper. `npm run db:types` usa `generate-types.mjs` com guard próprio.

### Resolução do destino (escrita remota)

O destino efetivo **não** vem de `TORRES_ENV`, do nome do projeto nem da URL do frontend. Para CLI e `db:types` remoto:

1. **Produção versionada** — `project_id` em `supabase/config.toml` (referência fixa no repo).
2. **Link local** — `supabase/.temp/project-ref` (o que a Supabase CLI usa ao executar comandos).
3. **`DB_PROJECT_ID`** — variável de shell ou `.env.local` usada pelos scripts; **não altera** o link da CLI sozinha.

Regras:

- Sem link e sem `DB_PROJECT_ID` válido → destino **desconhecido** → bloqueio.
- Link e `DB_PROJECT_ID` ambos presentes e **diferentes** → bloqueio (`db_target_mismatch`).
- **`TORRES_CLI_TARGET_REF`** deve estar definido e ser **igual** ao destino resolvido (link/`DB_PROJECT_ID`). Ausente, vazio ou divergente → bloqueio. Isso **não** substitui a política de produção: confirmar staging com essa variável **não** autoriza escrita se o destino resolvido for produção versionada.
- Destino = produção versionada → ainda exige `TORRES_ALLOW_PROD_DB_WRITE=1` (além de `TORRES_CLI_TARGET_REF` igual à produção).

Placeholder `SEND_EMAIL_HOOK_SECRET` é só para validação local do `config.toml` na CLI.

## Pré-voo local (`npm run supabase:preflight`)

Comando **somente leitura** de arquivos locais e variáveis de shell já exportadas:

- Não chama a API Supabase, não executa `supabase link`, migrations nem `db push`.
- Mostra refs **mascaradas**, classificação (`production_versioned`, `non_production_resolved`, `unknown`) e inconsistências.
- Encerra com código **1** se houver divergência (incluindo `TORRES_CLI_TARGET_REF` ausente).

Útil antes de `npm run supabase:cli` ou `db:push`, mas **não prova** que um projeto de staging existe na nuvem nem que o ambiente está autorizado para aplicar migrations — isso depende da fase operacional de provisionamento.

**Não aplique migrations remotas** (`db:push`, etc.) até a autorização explícita da fase operacional de staging/produção.

## Inventário por tipo de efeito

### Comandos protegidos pelos scripts do projeto

| Script | Efeito remoto | Guard |
|--------|---------------|-------|
| `db:push` | Escrita remota DB (cloud) | Wrapper + destino cloud |
| `db:reset`, `db:seed`, `db:migrate` | Escrita no Postgres **local** (Docker) | Wrapper + `TORRES_LOCAL_DB_WRITE_CONFIRM=1` |
| `supabase:cli -- …` | Conforme subcomando | Wrapper |
| `supabase:preflight` | Nenhum (só leitura local) | `cli-preflight.mjs` |
| `db:types` | Leitura remota de schema (ou `--local`) + escrita em `database.types.ts` | `db-types-guard.mjs` |
| `dev` | Conexão do frontend ao backend em `.env.local` / shell | `run-dev-guard.mjs` |
| `dev:staging` | Só `.env.staging.local` | `run-dev-staging.mjs` + `envDir` vazio no Vite |
| `test:e2e` | Testes contra staging | Staging env + webServer `dev:staging` |
| `smoke:laudo` | Pré-validação (sem emissão) | Staging env |
| `db:migrate-legacy-storage` | Storage + DB remoto (escrita) | `legacy-storage-target-guard.mjs` antes de `createClient` |
| `db:diagnose-legacy-storage` | Storage remoto (somente leitura) | Mesmo guard (`intent: read`) antes de `createClient` |

### Leitura remota / metadados

| Invocação | Guard | Notas |
|-----------|-------|--------|
| `npm run supabase:cli -- migration list` (etc.) | Wrapper (destino antes da rede) | Leitura remota |
| `npx supabase …` direto | **Nenhum** | Bypass total |
| `npx supabase gen types` manual | **Nenhum** | Use `npm run db:types` |
| `npm run test:db` | Não (comando local) | Via wrapper — `test db --local`; Postgres Docker |
| App (`src/infra/supabase/client.ts`) | Guards de **dev/E2E** apenas | Runtime do browser; não passa pelos scripts Node |
| Edge Functions (`supabase/functions/*`) | N/A no repo | Deploy via CLI; secrets no runtime Deno |

### Escrita local (arquivos no repo)

| Invocação | Notas |
|-----------|--------|
| `migration new`, `db diff` (típico) | Arquivos em `supabase/migrations/` |
| `db:types` | Atualiza `src/infra/supabase/database.types.ts` |

### Escrita remota (classificador `classifySupabaseCliInvocation`)

| CLI | Classe |
|-----|--------|
| `db push`, `pull` | `db_write` (cloud — guard de destino remoto) |
| `db reset`, `seed`, `migration up` | `db_write` local Docker — `TORRES_LOCAL_DB_WRITE_CONFIRM` |
| `migration up`, `migration repair` | `db_write` |
| `functions deploy`, `functions delete` | `functions_write` |
| `secrets set`, `secrets unset` | `secrets_write` |
| `config push` | `config_write` |

### Bypass direto da CLI

Qualquer comando acima executado como `npx supabase …` ou `supabase …` **contorna** o wrapper. Comandos seguros recomendados:

- Escrita remota: `npm run supabase:cli -- <args>`
- Tipos: `npm run db:types` (nunca `npx supabase gen types` direto em fluxo de equipe)
- Desenvolvimento staging: `npm run dev:staging`
- Desenvolvimento padrão: `npm run dev` (com guard de produção)

## `npm run db:types`

Antes de chamar a CLI:

1. Modo **remoto**: resolve projeto via link e/ou `DB_PROJECT_ID` (devem coincidir quando ambos existem).
2. Exige `TORRES_CLI_TARGET_REF` igual ao destino resolvido (mesma regra que escrita CLI).
3. Se existir `VITE_API_URL` / `VITE_SUPABASE_URL`, a referência extraída deve **coincidir** com o projeto selecionado.
4. Destino = produção versionada exige `TORRES_ALLOW_PROD_DB_WRITE=1` (leitura de schema é sensível).
5. Modo **local** (`npm run db:types -- --local`): exige `TORRES_DB_TYPES_LOCAL=1` e usa `supabase gen types --local`.

Não usa `TORRES_ENV` para inferir destino.

## Desenvolvimento frontend

| Comando | Fonte de env (Vite) | Guard | URL = produção versionada |
|---------|---------------------|-------|---------------------------|
| `npm run dev` | `.env.local` + shell; shell ganha em `VITE_*` | `run-dev-guard` → `local-dev-env` | Bloqueia sem `TORRES_ALLOW_PROD_DEV=1` |
| `npm run dev` com `VITE_AUTH_PROVIDER=torres` | Igual; o provedor é fixado no processo do Vite | `run-dev-guard` → `resolveDevLaunch` | **Permitido**: o modo Torres não alcança o cliente Supabase |
| `npm run dev:staging` | **Somente** vars injetadas de `.env.staging.local`; `envDir` vazio (`TORRES_STAGING_DEV=1`) | `run-dev-staging` → `staging-env` | Bloqueia; sem fallback para `.env.local` |
| `npm run build` | `.env`, `.env.local`, `.env.[mode]`, `.env.[mode].local` + shell `VITE_*` | `run-build-guard` → `frontend-build-env` | **Permitido** em modo `production` (deploy legítimo). Com `TORRES_STAGING_BUILD=1` ou `--mode staging`, exige backend ≠ produção |
| `npm run build:torres` | Nenhum arquivo: `envDir` vazio; só `VITE_APP_NAME` e `VITE_APP_URL` do shell | `scripts/lib/torres-build.mjs` + varredura do resultado | Não se aplica: recusa qualquer variável do Supabase |
| `npm run preview` | Não recarrega backend — usa bundle em `dist/` | `run-preview-guard` (scan de secrets) | Depende do último build; não valida URL |

`TORRES_ENV=development` **não** autoriza conexão com produção.

A exceção do modo Torres vale só para o valor exato `torres` (sem espaço, aspas,
maiúscula ou comentário na linha), no shell ou no `.env.local`; o shell decide
quando define a variável, mesmo vazia. Qualquer outro valor mantém o bloqueio. URL
inválida, shell contraditório, `build`, `preview` e `optimize` continuam sem
exceção. Testes: `tests/unit/config/dev-launch.test.ts`.

### Precedência (dev e build)

1. Variáveis `VITE_*` já definidas no **shell** do processo.
2. Arquivos de env do Vite, do mais genérico ao específico (`.env` → `.env.local` → `.env.production` → `.env.production.local` no build padrão).
3. `dev:staging` **não** lê `.env.local` do disco — apenas o arquivo de staging validado.

### Bundle do navegador (`src/infra/supabase/client.ts`)

- Usa somente `VITE_API_URL` / `VITE_API_ANON_KEY` (ou aliases `VITE_SUPABASE_*`) embutidos no build.
- **Não** há guard em runtime equivalente ao `run-dev-guard`; a validação ocorre nos scripts npm acima.
- Em dev sem URL, cai em placeholder local (`127.0.0.1:54321`) — **não** é prova de isolamento remoto.
- `validateEnv()` em `bootstrap` exige URL/anon em `import.meta.env.PROD` quando o app **executa** — não impede um build mal configurado se as variáveis existirem.

### Segredos privilegiados

- Apenas chaves **anon/public** podem aparecer em `VITE_*`.
- `run-build-guard` rejeita `VITE_*` com padrões de service role.
- `run-preview-guard` varre `dist/assets/*.js` por vazamento óbvio antes de servir.

### Bypass

- `npx vite`, `vite build` ou `vite preview` diretos contornam os guards.
- O CI (`.github/workflows/ci.yml`) usa os scripts `npm run`, com endereço e chave fictícios no build padrão.

## E2E (Playwright)

- Carrega e valida `.env.staging.local` antes do webServer.
- `reuseExistingServer` está **desabilitado** no fluxo de staging — sempre sobe `dev:staging` controlado.
- Variáveis de shell que contradizem o arquivo de staging bloqueiam a execução.

## Confirmações explícitas

| Variável | Uso |
|----------|-----|
| `TORRES_CLI_TARGET_REF` | Igual ao destino resolvido antes de escrita CLI, `db:types` remoto ou scripts de storage legado |
| `TORRES_ALLOW_PROD_DB_WRITE=1` | Produção versionada: escrita CLI, `db:types` remoto ou storage legado (leitura ou escrita) |
| `TORRES_ALLOW_PROD_DEV=1` | `npm run dev` com backend efetivo = produção versionada |
| `TORRES_DB_TYPES_LOCAL=1` | `db:types --local` |
| `TORRES_ALLOW_DESTRUCTIVE_TESTS=1` | Smoke/E2E em backend não-produção |
| `TORRES_E2E_STAGING=1` | E2E com credenciais `E2E_STAGING_*` |

Autorização de escrita em produção **não** é habilitada por padrão no repositório.

## Storage legado (`db:migrate-legacy-storage` / `db:diagnose-legacy-storage`)

Modos remotos exigem `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`. Há um modo **offline** de planejamento (abaixo).

Antes do primeiro `createClient`, `legacy-storage-target-guard.mjs`:

1. Extrai a referência de `SUPABASE_URL`.
2. Resolve destino via link local (`supabase/.temp/project-ref`) e `DB_PROJECT_ID` (devem coincidir quando ambos existem).
3. Exige `SUPABASE_URL` alinhada ao destino resolvido.
4. Exige `TORRES_CLI_TARGET_REF` igual ao destino resolvido.
5. Se o destino é produção versionada, exige também `TORRES_ALLOW_PROD_DB_WRITE=1` (vale para **leitura** de diagnóstico e para migração).

### Três modos da migração

| Modo | Rede | Guard remoto | Escrita |
|------|------|--------------|---------|
| `--plan-from-export=<arquivo.json>` | **Nenhuma** | Não aplicável | Nenhuma — imprime plano a partir de export **local** (não comprova estado remoto) |
| `--dry-run` | Sim (`select` em `legacy_storage_path_map`) | Sim (`intent: read`) | Nenhuma em Storage/DB |
| Execução padrão | Sim | Sim (`intent: write`) | copy/upload/remove + `update` |

O export JSON para `--plan-from-export` deve ser obtido por meio autorizado (ex.: consulta SQL exportada manualmente). O repositório **não** inclui snapshot dos pendentes.

### `--dry-run` (leitura remota)

- **Não** executa `copy`, `upload`, `remove` nem `update`.
- **Ainda consulta** o banco remoto — não é offline.

### Bypass

Executar `node scripts/migrate-legacy-storage.mjs` ou `diagnose-legacy-storage.mjs` diretamente **não** contorna o guard (ele está no próprio script). Contornar credenciais de produção ainda é possível se o operador exportar todas as flags corretas de forma intencional — o objetivo é evitar acidentes, não substituir governança humana.

## Matriz resumida — acesso remoto (auditoria 1B.3.6)

| Entrada | Serviço | R/W | Guard | Destino desconhecido | Bypass | Nível |
|---------|---------|-----|-------|----------------------|--------|-------|
| `supabase:cli` (não local) | Supabase API/DB | R ou W | `supabase-cli-invocation-guard` | Bloqueia | `npx supabase` | Mitigado no npm |
| `db:types` remoto | Schema API | R + arquivo local | `db-types-guard` | Bloqueia | `npx supabase gen types` | Mitigado no npm |
| `db:types --local` | Postgres local | Local | `TORRES_DB_TYPES_LOCAL` | N/A | CLI direta | Baixo |
| `dev` / `dev:staging` | HTTP API | R (+ writes via app) | `run-dev-guard` / staging | Bloqueia prod URL | `vite` direto | Parcial |
| `smoke:laudo` / E2E | HTTP API | Destrutivo potencial | staging + destructive | Bloqueia prod | Playwright manual | Parcial |
| `migrate-legacy-storage` | DB + Storage | W (ou R dry-run) | `legacy-storage-target-guard` | Bloqueia | Flags + service role | Mitigado no script |
| `migrate --plan-from-export` | Nenhum | Local | Nenhum | N/A | N/A | Baixo (snapshot pode estar velho) |
| `diagnose-legacy-storage` | Storage list | R | `legacy-storage-target-guard` | Bloqueia | service role direto | Mitigado no script |
| `test:db` | Postgres Docker | Local | Não | N/A | CLI direta | Local (não remoto) |
| `npm run build` / `preview` | HTTP no bundle | R/W via app | `frontend-build-env` / scan dist | Parcial (prod build intencional) | `vite` direto | Mitigado no npm |
| App browser `client.ts` | Supabase | R/W via RLS | Política app | N/A | N/A | Fora do escopo Node |
| Edge deploy | Supabase | W | Via `supabase:cli` se usar npm | Bloqueia no wrapper | CLI direta | Parcial |

## Pré-requisitos pendentes para staging isolado

1. Projeto Supabase dedicado (ref ≠ produção versionada).
2. Arquivo `.env.staging.local` (não versionado).
3. `supabase link` na fase operacional autorizada.
4. `TORRES_CLI_TARGET_REF` e URLs alinhadas ao staging.
5. `npm run supabase:preflight` com contexto coerente (evidência local apenas).
6. Autorização explícita antes de `db:push` ou migração de storage em nuvem.

**Runbook detalhado (provisionamento manual, sem execução remota pelo repo):** [staging-provisioning-runbook.md](./staging-provisioning-runbook.md) — inclui RBAC/seed, bootstrap de identidade, laudo oficial, checklist de aceite (Fase 1B.3.11).
