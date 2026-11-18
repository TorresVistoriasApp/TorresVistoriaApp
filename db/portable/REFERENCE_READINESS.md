# Diagnóstico de prontidão — schema de referência (Fase S1.3A)

**Objetivo:** determinar, por inspeção local **não destrutiva**, a forma mais segura e confiável de obter um **schema de referência** para validar o inventário (S1.1) e projetar a baseline portátil (S1.2), **sem** implementar baseline, **sem** executar migrations e **sem** acesso a banco.

**Data:** 2026-10-23  
**HEAD registrado:** `ca94fefcb3087d42265cc087873d2ed08f53574e` (branch `main`)

---

## 1. Objetivo e escopo

| Incluído | Excluído |
|----------|----------|
| Leitura de documentação e migrations como texto | Conexão a qualquer banco |
| Verificação de ferramentas no PATH (sem instalar) | `db push`, `db reset`, seeds, dumps |
| Comparação das alternativas A/B/C | Alteração de código, `.env*`, `config.toml` |
| Atualização analítica das decisões D-* | SQL executável, commits, remoto |

**Premissa arquitetural (documentos S1.0–S1.2):** a baseline portátil futura **não** será replay das 72 migrations; o schema de referência serve para **validar o legado** antes do squash, não para ser copiado literalmente em produção portátil.

---

## 2. Estado Git inicial (esta fase)

| Item | Valor |
|------|--------|
| Branch | `main` |
| HEAD | `ca94fefcb3087d42265cc087873d2ed08f53574e` |
| Entradas `git status --short -u` (início S1.3A) | **48** |

**Documentos das fases anteriores — presentes (não rastreados, exceto onde indicado):**

| Caminho | Status no `git status` |
|---------|-------------------------|
| `db/portable/README.md` | `??` |
| `db/portable/SCHEMA_INVENTORY.md` | `??` |
| `db/portable/BASELINE_SPEC.md` | `??` |
| `db/portable/SECURITY_MODEL.md` | `??` |
| `db/portable/MIGRATION_STRATEGY.md` | `??` |
| `openapi/openapi.yaml` | `??` |

**Alterações preexistentes (modificados):** `package.json`, `playwright.config.ts`, `scripts/diagnose-legacy-storage.mjs`, `scripts/generate-types.mjs`, `scripts/migrate-legacy-storage.mjs`, `scripts/supabase-with-config-env.mjs`, `tests/e2e/helpers.ts`, `vite.config.ts`.

**Outros untracked preexistentes:** `.env.staging.example`, `docs/operational-guards.md`, `docs/staging-provisioning-runbook.md`, `scripts/lib/*`, guards npm, `tests/unit/config/*`, etc. (lista completa no `git status` do início da fase).

**Arquivo criado nesta fase:** `db/portable/REFERENCE_READINESS.md` (este documento).

---

## 3. Arquivos e documentos inspecionados

### 3.1 Documentação portátil e OpenAPI

- `db/portable/README.md`, `SCHEMA_INVENTORY.md`, `BASELINE_SPEC.md`, `SECURITY_MODEL.md`, `MIGRATION_STRATEGY.md` — lidos por referência cruzada (conteúdo não alterado).
- `openapi/openapi.yaml` — esqueleto `/api/v1` (não alterado).

### 3.2 Supabase e operações

- `supabase/config.toml` — **PostgreSQL major_version = 17** (`[db]`); API/schemas incluem `public`, `storage`, `graphql_public`; `extra_search_path` inclui `extensions`; Auth habilitado. `project_id` versionado (mascarado em docs operacionais; não repetido aqui).
- `supabase/seed.sql` — existe; dados de catálogo RBAC e settings demo; **não** é migration.
- `supabase/migrations/` — **72** arquivos SQL (inventário S1.1).
- `supabase/tests/*.sql` — testes pgTAP (isolamento tenant/consumer/fases A–E).

### 3.3 Scripts npm e guards (inspeção estática)

| Script | Efeito relevante para referência |
|--------|----------------------------------|
| `npm run db:reset` | Wrapper → `supabase db reset` (**escrita local/remota** — proibido na S1.3A) |
| `npm run db:migrate` / `db:push` | Escrita remota/local via CLI |
| `npm run db:seed` | Seed após reset |
| `npm run db:types` | Gera `database.types.ts` (remoto ou `--local` com `TORRES_DB_TYPES_LOCAL=1`) |
| `npm run test:db` | `supabase test db --local` — **pressupõe** stack local + Docker (doc `operational-guards.md`) |
| `npm run supabase:preflight` | Somente leitura local de destino CLI |
| `scripts/lib/supabase-cli-invocation-guard.mjs` | Local-only: `start`, `stop`, `status`, `init`, `gen types --local`, `test db --local` |

### 3.4 Documentação operacional

- `docs/operational-guards.md` — destino CLI, whitelist local, proibição de push sem autorização.
- `docs/staging-provisioning-runbook.md` — 72 migrations, seed separado, gates de escrita remota, dependências Dashboard/cron.

### 3.5 Artefatos de schema no repositório

| Artefato | Evidência |
|----------|-----------|
| Dump `.sql` / `.dump` versionado | **Não encontrado** (busca por `*.dump`, `*.sql.gz`, `schema.sql` no repo) |
| `src/infra/supabase/database.types.ts` | **Rastreado no Git** — tipos gerados; reflete **algum** schema usado na última geração, **sem** provar paridade com 72 migrations nem com remoto |
| Baseline portátil SQL | **Ausente** (por design até fase de implementação) |

---

## 4. Ferramentas locais (verificação sem efeitos colaterais)

Comandos executados apenas para detectar presença/versão no ambiente da análise:

| Ferramenta | Resultado |
|------------|-----------|
| **Node.js** | Presente — v26.8.1 |
| **Supabase CLI** (`npx supabase --version`) | Presente — 2.109.1 (devDependency `^2.109.1` em `package.json`) |
| **psql** | **Não** encontrado no PATH |
| **Docker** | **Não** encontrado no PATH |

**Não verificado:** PostgreSQL server instalado fora do PATH; WSL; Podman; serviços em execução.

**Implicação:** na máquina usada nesta fase, **não há evidência** de capacidade imediata para `supabase start` (documentação do projeto associa Postgres local Supabase a Docker) nem para `psql` direto, **sem** instalação prévia autorizada em fase futura.

**Ferramentas de diff de schema no `package.json`:** não há script dedicado (ex.: migra, atlas); validação prevista via `db:types`, pgTAP (`test:db`) e diff manual/documental.

---

## 5. Evidências sobre referência local (sem conexão a banco)

| Pergunta | Resposta comprovada |
|----------|---------------------|
| Documentação de PG local? | Sim — `operational-guards.md`, `test:db`, `db:types --local`, runbook staging |
| Scripts presumem banco local? | Sim — `supabase start`/`db reset` via CLI; `test:db --local` |
| Config de teste aponta PG? | Playwright/e2e usam staging env (arquivos presentes); não inspecionado conteúdo de `.env*` |
| Dump/schema exportado no repo? | **Não** |
| Pasta `supabase/.temp` | **Existe** no disco (Test-Path); conteúdo **não** lido (pode conter link CLI; tratado como config local sensível) |
| `.env.local` / `.env.staging.local` | **Existem**; conteúdo **não** lido nesta fase |
| Banco local vazio ou populado? | **Desconhecido** (sem conexão) |

**Caminho viável futuro para referência descartável (conceitual):** stack **Supabase local** (Docker) → `db reset` **apenas no localhost** da stack → `pg_dump --schema-only` (ou `supabase db dump`) para artefato **gitignored** ou armazenamento interno — fase **S1.3B** com autorização explícita.

**PostgreSQL “puro” aplicando só `supabase/migrations/*.sql`:** **não comprovado como viável** sem schemas `auth` e `storage` e roles Supabase — ver §6.

---

## 6. Dependências identificadas nas migrations (texto)

Consolidado de `SCHEMA_INVENTORY.md` e amostragem grep no diretório `supabase/migrations/`:

| Categoria | Evidência | Impacto em PG puro |
|-----------|-----------|-------------------|
| **PostgreSQL** | `config.toml` → major **17** | Alinhar versão na referência |
| **pgcrypto** | `20250623000000_initial_schema.sql` | Portável |
| **pg_cron** | `20260813200000_schedule_consumer_account_cleanup_cron.sql` | Opcional; job pode falhar sem extensão |
| **schema `auth`** | `profiles` → `auth.users`; triggers `ON auth.users` | **Bloqueante** sem Supabase/GoTrue |
| **auth.uid()** | Dezenas de migrations | **Bloqueante** sem Supabase Auth |
| **storage.*** | Buckets, policies em `storage.objects` | **Bloqueante** sem Supabase Storage |
| **extensions.*** | HMAC documento (Fase A) | Adaptável com `pgcrypto` em path correto |
| **Roles** `anon`, `authenticated`, `service_role` | Grants/revokes | Específicos Supabase |
| **Seeds** | `seed.sql`, `rbac_seed`, `demo_users_seed` | Necessários para comportamento de teste completo |

**Ordem de dependência:** migrations lexicográficas por timestamp; rename `company_id` → `tenant_id` recria funções (texto em `20260806170000_rename_company_id_to_tenant_id.sql`).

**Risco de executar legado fora do Supabase:** falha em DDL referenciando `auth`, `storage`, triggers em `auth.users`, e possível divergência se `pg_cron` indisponível.

**O que validar antes de qualquer execução (fase futura):** checklist §13; plano de rollback local; confirmar destino `127.0.0.1` / portas `54322` do `config.toml`, não remoto.

---

## 7. Comparação das alternativas A, B e C

### Alternativa A — PostgreSQL / Supabase local descartável

| Critério | Avaliação |
|----------|-----------|
| Requisitos | Docker (não no PATH nesta máquina); Supabase CLI **presente**; `supabase start` |
| Compatibilidade migrations | **Alta** no stack Supabase local (fornece `auth`, `storage`, roles) |
| PG puro sem Supabase | **Baixa** para as 72 migrations integrais |
| Risco a dados existentes | **Baixo** se restrito a containers/volumes locais dedicados |
| Reprodutibilidade | **Alta** com `db reset` + mesma versão CLI e Git hash |
| Descarte | `supabase stop`, remover volume Docker |
| Prova de descartável | Portas locais `54321`/`54322`; sem `db:push`; preflight sem destino remoto de escrita |

**Sequência futura sugerida (não executada):** `supabase start` → `db reset` (local) → `db seed` (opcional, catálogo) → export schema-only → `pg_policies` / inventário diff.

### Alternativa B — Dump estrutural pré-existente

| Critério | Avaliação |
|----------|-----------|
| Origem no repo | **Nenhum** dump encontrado |
| Confiabilidade | N/A até existir artefato autorizado |
| Risco PII | Dumps podem conter dados — exigir `--schema-only` e revisão |
| Completude | Policies, grants, extensions exigem validação |

**Estado atual:** **não utilizável** sem gerar ou importar dump em fase autorizada.

### Alternativa C — Schema remoto como referência

| Critério | Avaliação |
|----------|-----------|
| Presunção de vazio | **Inválida** — histórico S0.6 indicou possível descompasso migrations remotas vs locais; **revalidar** quando autorizado |
| Autorização | Leitura remota explícita; escopo read-only; mascaramento |
| Segurança | Usar `migration list`, `gen types`, ou dump via CLI com projeto staging; **nunca** assumir produção |
| PII | Schema-only; sem export de tabelas de negócio sem necessidade |
| Escrita acidental | Evitar `db push`; usar guards; preferir comandos classificados como leitura em `operational-guards.md` |
| Separação | Schema ≠ dados ≠ histórico Git migrations |

**Papel:** complementar A quando local indisponível ou para comparar drift staging vs migrations; **não** padrão só porque staging existe.

---

## 8. Recomendação técnica

**Recomendação principal:** **Alternativa A** — referência via **stack Supabase local descartável** (Docker + `supabase start` + `db reset` local), seguida de **exportação schema-only** para diff com `SCHEMA_INVENTORY.md` e `database.types.ts`.

**Justificativa:**

1. **Reprodutibilidade** a partir do Git (72 migrations + seed opcional).
2. **Sem efeitos remotos** quando o destino for estritamente local e comandos de escrita remota bloqueados.
3. **Compatibilidade** com dependências `auth`/`storage` do legado.
4. **Independência de produção** e de presumir estado do staging.
5. **Custo pedagógico** moderado para quem aprende DB: um fluxo documentado (`start` → `reset` → dump) vs.administrar PG + recriar schemas Supabase manualmente.

**Bloqueio no ambiente atual da S1.3A:** **Docker e psql ausentes do PATH** — a Alternativa A **não está operacionalmente pronta** nesta workstation até instalação/configuração em fase futura **explicitamente autorizada** (instalar dependências estava proibido na S1.3A).

**Alternativa B:** usar quando um dump schema-only for produzido ao final de A (artefato interno, não necessariamente commitado).

**Alternativa C:** fase separada, read-only, para **correlacionar** staging com referência local — não substitui A para primeira referência reproduzível.

---

## 9. Decisões bloqueantes (atualização analítica — sem aprovação)

| ID | Evidência disponível | Falta confirmar | Estático? | Exige banco? | Aprovação usuário? | Próximo passo |
|----|-------------------|-----------------|-----------|--------------|-------------------|---------------|
| **D-REF** | Inventário S1.1; tipos TS versionados; sem dump | Schema real pós-72 migrations; `pg_policies` | Parcial | **Sim** | Sim (fase 3B) | Executar A autorizada; diff |
| **D-RLS** | SPEC + SECURITY_MODEL; inventário RLS | Políticas finais no PG | Parcial | **Sim** | Sim | Export `pg_policies` na referência |
| **D-ID / D-ID-MAP** | BASELINE_SPEC proposta; FK legado | Dados reais em `auth.users` | Parcial | Sim (se migração dados) | Sim | Só schema na 3B; dados depois |
| **D-RBAC** | `permissions.ts`, seeds SQL | Estado `roles` após seed | **Sim** (parcial) | Sim (comportamento) | Sim | Diff seed vs migrations |
| **D-LAUDO-HMAC** | `report-issue-token.ts` usa service role | Comportamento create-report completo | **Sim** (código) | Não para decisão segredo | Sim | Decidir env dedicado |
| **D-BUCKET** | `buckets.ts` `reports` vs SQL `inspection-reports` | Bucket real no storage | Parcial | Sim (storage meta) | Sim | Inspecionar `storage.buckets` na ref. A |
| **RPC/Edge → API** | BASELINE_SPEC §5.14; grep invoke | Contratos request/response | **Sim** | Não | Sim | OpenAPI incremental |

Nenhuma decisão foi marcada como aprovada; documentos S1.2 **não** foram alterados.

---

## 10. Pré-requisitos para a próxima fase (S1.3B sugerida)

1. **Autorização explícita** do responsável para operações **locais** de banco (não remoto).
2. **Docker Desktop** (ou equivalente) instalado e funcional — **ausente no PATH** na S1.3A.
3. Opcional: **psql** ou cliente PG para validação manual.
4. Definir **artefato de saída:** caminho gitignored (ex. `db/reference/schema-only.sql`) — **proposta**, não criado.
5. Registrar **hash Git** e versão Supabase CLI no log da captura.
6. Executar `npm run supabase:preflight` antes de qualquer CLI (leitura local).
7. Confirmar que comandos usam **whitelist local** (`start`, `stop`, `db reset` no localhost da stack — reset ainda é escrita, mas local).

---

## 11. Operações que exigirão autorização expressa (futuro)

| Operação | Escopo |
|----------|--------|
| `supabase start` / `stop` | Local; inicia serviços |
| `npm run db:reset` / `db:seed` | Escrita no PG local da stack |
| `pg_dump` / `supabase db dump` | Leitura local; arquivo pode ser sensível |
| `npm run db:types` remoto | Leitura schema projeto linkado |
| `migration list` remoto | Leitura remota |
| Qualquer `db:push` | **Escrita remota** — gate runbook |
| Dump ou query remota | Fase C dedicada, read-only |
| Instalar Docker/psql | Fora do escopo S1.3A; requer OK do usuário |

---

## 12. Limitações desta análise

- Nenhuma conexão a banco; estado de volumes Docker desconhecido.
- Conteúdo de `.env*` e `supabase/.temp` não inspecionado.
- Não executado `supabase:preflight` nesta fase (poderia ler refs mascaradas — opcional; evitado para minimizar leitura de config local).
- `database.types.ts` não diffado linha a linha contra migrations.
- Não comprovado que `supabase/.temp` contém link staging vs produção.

---

## 13. Checklist de segurança — futura fase com banco

- [ ] Autorização escrita do responsável (local vs remoto)
- [ ] `supabase:preflight` exit 0; destino remoto de escrita não acidental
- [ ] Confirmar host/porta local (`127.0.0.1`, portas do `config.toml`)
- [ ] Proibir `db:push` na mesma sessão, salvo fase operacional distinta
- [ ] Dump **schema-only**; sem tabelas de PII em arquivo commitado
- [ ] Revisar artefato exportado por secrets acidentais
- [ ] Log: Git SHA, CLI version, data/hora
- [ ] Rollback: destruir volume local se contaminação
- [ ] Separar referência **legado Supabase** da baseline **portátil** (não misturar trilhas)

---

## 14. Próxima fase sugerida

**S1.3B — Captura local autorizada do schema de referência (legado):**

1. Preparar Docker + documentar portas.
2. `supabase start` (local).
3. `db reset` + seed opcional conforme runbook.
4. Export schema-only + inventário `pg_policies` / extensions.
5. Diff estruturado vs `SCHEMA_INVENTORY.md`; atualizar pendências D-REF.
6. **Sem** implementar `db/portable/migrations/` ainda.

Não iniciada automaticamente.

---

*Fase S1.3A — somente diagnóstico. Nenhum SQL executável anexo.*
