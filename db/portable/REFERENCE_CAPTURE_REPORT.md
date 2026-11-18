# Relatório de captura do schema de referência — Fase S1.3B

**Classificação:** **Bloqueada** (execução operacional não iniciada).

**Data:** 2026-10-23  
**Consulta prévia:** [`REFERENCE_READINESS.md`](./REFERENCE_READINESS.md)

---

## 9.1 Resultado

A fase **S1.3B** está **bloqueada** porque o **Docker não está disponível** no PATH do ambiente de execução. Sem Docker, o fluxo documentado do projeto para Postgres local via Supabase CLI (`supabase start`, `supabase db reset`, `supabase test db --local`) **não pode ser executado com segurança** nesta fase.

**Não foi realizado:**

- `supabase start` / `stop` / `db reset` / `db seed`
- Exportação schema-only (`pg_dump` ou equivalente)
- Comparação estrutural com base em dump capturado
- Qualquer conexão ou operação remota

**Baseline portátil:** não implementada (fora de escopo).

---

## 9.2 Ambiente

| Ferramenta | Disponibilidade | Versão / observação |
|------------|-----------------|---------------------|
| Node.js | Sim | v26.8.1 |
| Supabase CLI (`npx supabase`) | Sim | 2.109.1 |
| Docker CLI | **Não** | Comando `docker` não reconhecido no PowerShell |
| Serviço Docker | **Não verificável** | Sem CLI |
| `psql` | **Não** | Não encontrado no PATH |
| `pg_dump` | **Não** | Não encontrado no PATH |
| Espaço em disco | **Não medido** | Irrelevante para esta execução bloqueada |
| Containers/volumes Supabase locais | **Não inspecionados** | Requer Docker; sem remoção ou start |

**Instalação:** conforme regras da S1.3B, **não** foi instalado Docker Desktop, **não** houve download de imagens e **não** houve alteração de PATH ou serviços.

---

## 9.3 Isolamento

### Estado Git (início da fase — confirmado)

| Item | Valor |
|------|--------|
| Branch | `main` |
| HEAD | `ca94fefcb3087d42265cc087873d2ed08f53574e` |
| Entradas `git status --short -u` | **49** (igual ao relatório S1.3A) |

### Evidência de que nenhuma operação remota foi executada

- Nenhum comando Supabase CLI de banco foi invocado nesta fase.
- Não foi usado `--linked`, `db push`, `gen types` remoto, `migration list` remoto ou consulta a Dashboard.
- Arquivos `.env*` e `supabase/.temp` **não** foram lidos.
- `supabase/config.toml` **não** foi modificado (sem diff de migrations/config nesta fase além de `package.json` preexistente modificado).

### Como o isolamento local seria demonstrado (fase futura autorizada)

Com base em inspeção estática já documentada em `docs/operational-guards.md` e `scripts/lib/supabase-cli-invocation-guard.mjs`:

| Mecanismo | Papel |
|-----------|--------|
| `supabase start` / `stop` / `status` | Classificados como **local-only** no wrapper |
| `db reset` via `npm run db:reset` | Atinge o Postgres da stack local (portas em `config.toml`: API 54321, DB 54322) — **somente após** `start` local |
| Wrapper `supabase-with-config-env.mjs` | Bloqueia `link`/`unlink`; exige política de destino para invocações não locais |
| Proibição explícita S1.3B | Sem `--linked`, sem `db push` |

**Limitação:** como `start`/`reset` **não** foram executados, o isolamento local **não foi comprovado em runtime** — apenas o plano de comandos foi validado contra a documentação do repositório.

### Critério §5 (uso do banco local)

| # | Condição | Atendida? |
|---|----------|-----------|
| 1 | Docker funcional | **Não** |
| 2 | Projeto local identificado | N/A (stack não iniciada) |
| 3 | Sem sobrescrever recurso preexistente | N/A |
| 4 | Sem destino remoto | **Sim** (nenhum comando executado) |
| 5 | Config preservada | **Sim** |
| 6 | Migrations intactas | **Sim** |
| 7 | Espaço em disco | Não avaliado |
| 8 | Comandos inspecionados | **Sim** (scripts/wrapper/guards) |
| 9 | Destino local inequívoco | **Não comprovado** sem Docker |

**Decisão:** interrupção operacional conforme §1.3 e §5 do escopo S1.3B.

---

## 9.4 Migrations

| Item | Status |
|------|--------|
| Aplicação local das 72 migrations | **Não executada** |
| Falhas de migration | **N/A** |
| Seeds (`supabase/seed.sql`, `db:seed`) | **Não executados** |
| Alteração em arquivos SQL | **Nenhuma** |

**Nota:** a S1.3A já registrou que o estado remoto **não** foi consultado; continua **desconhecido**.

---

## 9.5 Schema capturado

| Item | Status |
|------|--------|
| Artefato schema-only temporário | **Não criado** |
| Versão PostgreSQL efetiva | **Desconhecida** (config versionada: major **17** em `supabase/config.toml`) |
| Escopo da exportação | **N/A** |
| Objetos contemplados | **N/A** |
| Limitações | Sem Docker/`pg_dump`, captura impossível neste ambiente |

Nenhum dump de dados foi gerado.

---

## 9.6 Comparação com `SCHEMA_INVENTORY.md`

**Não realizada** contra um schema materializado — não há referência exportada.

### Situação atual (somente inferência a partir de documentação existente)

| Categoria | Observação |
|-----------|------------|
| Schemas `public`, `private`, `auth`, `storage` | Inventário S1.1 descreve `public`/`private` nas migrations; `auth`/`storage` são **dependências Supabase** esperadas na stack local, **não** validadas aqui |
| Tabelas (~36 líquidas em parser S1.1) | Continua **não comprovado** em PG até captura |
| RLS / policies (~136 CREATE POLICY no parser) | **Pendente** export `pg_policies` |
| Funções / triggers | **Pendente** `\df` / dump |
| `pgcrypto`, `pg_cron` | Documentados no inventário; **não verificados** em instância |
| Divergências código vs SQL (ex. bucket `reports` vs `inspection-reports`) | **Pendente** inspeção de `storage.buckets` na referência |

**Não** se deve concluir que o inventário estático está correto ou incorreto sem a captura S1.3B bem-sucedida.

---

## 9.7 Bloqueadores

1. **Docker ausente do PATH** — pré-requisito para `supabase start` no modelo documentado do projeto.
2. **`psql` / `pg_dump` ausentes** — exportação schema-only local alternativa indisponível sem instalar cliente PostgreSQL.
3. **D-REF (schema de referência validado)** — permanece **bloqueante** para implementação SQL da baseline portátil.
4. **Ambiente Windows** — instalação de Docker Desktop exige **autorização específica** do responsável (proibida nesta fase).

### Pré-requisitos para desbloquear (autorização futura)

1. Instalar e validar **Docker Desktop** (ou engine equivalente) — `docker info` funcional.
2. Opcional: **PostgreSQL client tools** (`pg_dump`, `psql`) no PATH.
3. Autorização explícita para operações **locais**: `supabase start` → `db reset` (somente localhost) → export schema-only para diretório **fora do Git** ou gitignored.
4. Reexecutar **S1.3B** ou **S1.3B-retry** com checklist de [`REFERENCE_READINESS.md`](./REFERENCE_READINESS.md) §13.

---

## 9.8 Próxima fase recomendada

**S1.3B-retry — Captura local (após Docker):** repetir §6–8 do escopo original: start local, reset local confirmado, migration list local, dump estrutural, diff com `SCHEMA_INVENTORY.md`, atualizar **este** relatório ou anexo `REFERENCE_CAPTURE_DIFF.md` (somente se autorizado).

**Alternativa (fase separada, read-only remota):** inspeção schema-only em staging **com autorização expressa** — não substitui reprodutibilidade local; ver `MIGRATION_STRATEGY.md`.

**S1.4+ / implementação baseline:** permanece bloqueada até **D-REF** resolvido.

---

## 10. Verificação final e preservação

| Verificação | Evidência |
|-------------|-----------|
| Arquivos de aplicação alterados nesta fase | **Não** — apenas criação deste Markdown |
| Migrations históricas alteradas | **Não** — `git diff supabase/migrations` vazio |
| `.env*` modificados | **Não verificado por hash**; nenhum comando os alterou |
| `supabase/config.toml` intacto | **Sim** — sem diff nesta verificação |
| Comandos remotos | **Nenhum** |
| Commit / push / deploy | **Nenhum** |
| Dump de dados | **Nenhum** |
| Secrets no relatório | **Nenhum** |

### Git (final)

| Item | Valor |
|------|--------|
| Branch | `main` |
| HEAD | `ca94fefcb3087d42265cc087873d2ed08f53574e` |
| Entradas `git status --short -u` | **50** (+1: `db/portable/REFERENCE_CAPTURE_REPORT.md`) |

**Arquivo criado nesta fase:** `db/portable/REFERENCE_CAPTURE_REPORT.md` apenas.

**Preexistentes:** 8 modificados e untracked anteriores preservados (não corrigidos nem descartados).

**Limitação:** não foi executado diff completo de todos os arquivos preexistentes; preservação inferida por ausência de comandos destrutivos Git e por `git status` coerente com S1.3A + 1 arquivo novo.

---

### Declaração final obrigatória

**Nenhum commit, push ou deploy foi realizado. Nenhuma operação remota foi executada. A baseline portátil não foi implementada. Qualquer fase posterior de implementação, alteração de configuração ou operação remota dependerá de autorização explícita do usuário.**
