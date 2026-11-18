# Prontidão do ambiente local — Fase S1.3C

**Inspeção:** 2026-10-23 14:44:28 -03:00 (host local).

**Objetivo:** validar, de forma **não destrutiva**, se o ambiente está apto para uma futura **S1.3B-retry** (captura local do schema de referência), sem iniciar stack, sem migrations e sem acesso remoto.

**Conclusão:** **PRONTO COM RESSALVAS**

---

## 1. Estado Git

### Inicial (início S1.3C)

| Item | Valor |
|------|--------|
| Branch | `main` |
| HEAD | `ca94fefcb3087d42265cc087873d2ed08f53574e` |
| `git status --short` | 8 modificados + untracked (incl. `db/portable/*`, `docs/`, `scripts/lib/`, `openapi/`, etc.) |

**Modificados preexistentes:** `package.json`, `playwright.config.ts`, `scripts/diagnose-legacy-storage.mjs`, `scripts/generate-types.mjs`, `scripts/migrate-legacy-storage.mjs`, `scripts/supabase-with-config-env.mjs`, `tests/e2e/helpers.ts`, `vite.config.ts`.

**Não rastreados:** incluem toda a pasta `db/portable/` (documentação S1.0–S1.3B), guards, testes `tests/unit/config/`, entre outros — **não** atribuídos a esta fase.

### Final (após S1.3C)

| Item | Valor |
|------|--------|
| Branch / HEAD | Inalterados |
| Novo arquivo | `db/portable/LOCAL_ENVIRONMENT_READINESS.md` (este documento) |
| Demais entradas | Preservadas (não corrigidas nem descartadas) |

---

## 2. Ferramentas e versões

| Ferramenta | Disponível | Versão / resultado |
|------------|------------|-------------------|
| Node.js | Sim | v26.8.1 |
| npm | Sim | 12.0.2 |
| Supabase CLI (`npx supabase`) | Sim | 2.109.1 |
| Docker CLI | Sim | 29.9.2 (build a82e528) |
| Contexto Docker | `desktop-linux` | Confirmado via `docker context show` |
| Docker Engine | Ativo | Server 29.9.2; OS Docker Desktop; ~7,7 GiB RAM reportada |
| `psql` | **Não** | Ausente do PATH |
| `pg_dump` | **Não** | Ausente do PATH |

**WSL (`wsl -l -v`):** distribuição padrão `docker-desktop` listada com estado **Stopped**; engine Docker respondeu via contexto `desktop-linux` (0 containers). Não foi alterado nenhum estado WSL.

---

## 3. Evidências Docker (somente leitura)

| Comando | Resultado |
|---------|-----------|
| `docker ps -a` | **0** containers |
| `docker volume ls` | **0** volumes nomeados (apenas cabeçalho DRIVER) |
| `docker network ls` | Redes padrão (`bridge`, `host`, `none`) |
| `docker info` (resumo) | Containers: 0; Images: 0 |

**Revalidação do estado “0 containers / 0 imagens”:** confirmado nesta inspeção (diverge do relato inicial do usuário apenas se recursos foram criados depois — **não** foi o caso no momento dos comandos).

**Portas configuradas** (`supabase/config.toml`, leitura): API **54321**, Postgres **54322** (`[api].port`, `[db].port`).

**Listeners nas portas 54321/54322:** nenhuma conexão TCP listada via `Get-NetTCPConnection` (stack Supabase **não** em execução).

---

## 4. Stack Supabase local

| Indício | Evidência |
|---------|-----------|
| Containers `supabase_*` | **Ausentes** (`docker ps -a` vazio) |
| `npm run supabase:cli -- status` (wrapper) | Falha esperada: container local não existe (`No such container: supabase_db_<project_id do config.toml>`) — **sem** iniciar serviços |
| Nome do container esperado | Derivado de `project_id` em `config.toml` (produção versionada), **não** do link em `.temp` |
| Pasta `supabase/.temp/` | Existe; arquivos de metadados CLI (`project-ref`, versões, etc.) — **conteúdo não lido** neste relatório |

**Conclusão:** não há stack Supabase local inicializada no momento da inspeção; ambiente **limpo** para um primeiro `supabase start` futuro, sujeito ao plano da §8.

---

## 5. Proteções Supabase CLI (leitura de código + preflight)

### Wrapper `scripts/supabase-with-config-env.mjs`

- Repassa argumentos ao `supabase` após `evaluateSupabaseCliInvocationPolicy`.
- Injeta placeholder de `SEND_EMAIL_HOOK_SECRET` **somente** se ausente no ambiente (validação local do `config.toml`); **não** altera secrets reais.

### `scripts/lib/supabase-cli-invocation-guard.mjs`

| Categoria | Comandos |
|-----------|----------|
| **Local-only (sem checagem de destino remoto)** | `start`, `stop`, `status`, `init`; qualquer invocação com `--local`; `test db --local`; `gen types --local`; `--help` |
| **Bloqueados no wrapper** | `link`, `unlink` |
| **Demais** | Exigem `evaluateSupabaseCliRemoteDestination` (link, `DB_PROJECT_ID`, `TORRES_CLI_TARGET_REF`, produção versionada) |

### Classificação de escrita (`backend-target-guard.mjs`)

- `db push`, **`db reset`**, `db seed`, `db pull` → `db_write` (passam pelo guard de destino mesmo quando o alvo da CLI é o **Postgres local** do Docker).
- `migration up` / `repair` → `db_write`.
- **Bypass:** `npx supabase` direto **não** passa pelo wrapper (`docs/operational-guards.md`).

### `npm run supabase:preflight` (executado nesta fase)

- **Sem rede** (somente leitura de `config.toml` e `supabase/.temp/project-ref`).
- Exit code **1** por `cli_target_ref_missing`: `TORRES_CLI_TARGET_REF` não definido no shell da inspeção.
- Classificação reportada: `non_production_resolved` (link local aponta para projeto **não** igual ao `project_id` de produção no `config.toml` — refs mascaradas no stdout do preflight).
- **Limitação:** preflight **não** prova isolamento de `db reset` local; apenas coerência de destino para operações classificadas como escrita/remota via npm.

### Riscos documentados

1. **`db reset` via `npm run db:reset`** exigirá `TORRES_CLI_TARGET_REF` alinhado ao destino resolvido (mesmo para reset **local**) — planejar variáveis antes da S1.3B-retry ou usar fluxo explicitamente autorizado.
2. **`npx supabase` direto** contorna guards — evitar em fluxo de equipe salvo exceção documentada.
3. **Link local ≠ `project_id` do config.toml:** containers locais usam id do `config.toml`; link afeta comandos `--linked` (proibidos nesta fase e na captura local).

**Nenhum comando remoto** (`--linked`, `db push`, `migration list` remoto) foi executado nesta fase.

---

## 6. Lacunas e riscos ainda não resolvidos

| ID | Descrição |
|----|-----------|
| R1 | **D-REF:** schema de referência ainda não capturado (S1.3B bloqueada anteriormente por falta de Docker). |
| R2 | **`psql` / `pg_dump` ausentes** — export schema-only pode depender de `supabase db dump` ou instalação futura de client tools (autorização separada). |
| R3 | **Guard vs `db reset` local** — pode exigir env vars de confirmação mesmo sem tocar staging. |
| R4 | Estado **remoto** (staging/produção) continua **desconhecido** — não consultado. |
| R5 | Primeira `supabase start` **baixará imagens** — fora do escopo S1.3C; requer autorização na fase operacional seguinte. |
| R6 | Falha em migration ao reset local (dependências `auth`/`storage`) — tratar na captura sem editar SQL legado. |

---

## 7. Checklist de pré-condições — próxima fase (S1.3B-retry, **não executar aqui**)

- [ ] Docker Engine ativo (confirmado S1.3C).
- [ ] `docker ps -a` / `docker volume ls` — inventariar **antes** de `start`; preservar volumes desconhecidos (hoje: nenhum).
- [ ] Portas 54321/54322 livres (confirmado).
- [ ] Autorização explícita do responsável para: `supabase start`, pull de imagens, `db reset` **local**, seed opcional.
- [ ] Definir env para wrapper: `TORRES_CLI_TARGET_REF` = ref do link staging (ver `.env.staging.example` / runbook) **sem** `db push` remoto.
- [ ] Preferir `npm run supabase:cli -- start` e `npm run supabase:cli -- db reset` (nunca `--linked`).
- [ ] Após reset: `migration list` **local** (se disponível sem remoto) ou logs da CLI; registrar primeira falha sem corrigir migrations.
- [ ] Export estrutural: `supabase db dump --local` (schema-only) ou `pg_dump -s` **para diretório temporário fora do Git**; sem dados.
- [ ] Diff com `SCHEMA_INVENTORY.md`; atualizar `REFERENCE_CAPTURE_REPORT.md` ou anexo autorizado.
- [ ] Não usar staging/produção; não `db push`.

---

## 8. Plano seguro da próxima fase (descritivo)

### 8.1 Comprovar destino estritamente local

1. Usar apenas `start` / `stop` / `status` / `db reset` **sem** `--linked`.
2. Confirmar URLs locais (`127.0.0.1:54321`, DB `127.0.0.1:54322`) no output de `status` após start.
3. Não definir `DB_PROJECT_ID` de nuvem no mesmo shell se isso desviar `gen types` remoto; para captura, preferir flags `--local` e dumps locais.

### 8.2 Preservar recursos preexistentes

1. Antes de `start`, registrar `docker ps -a` e `docker volume ls`.
2. Se volumes `supabase_*` aparecerem no futuro e contiverem dados não descartáveis, **não** executar `reset` sem decisão do responsável.
3. Não executar `prune` automático em falhas.

### 8.3 Captura sem remoto

1. Stack local → migrations aplicadas pelo reset → export **schema-only** → artefato fora do repositório.
2. Validar presença de schemas `public`, `auth`, `storage`, `extensions` (esperado no stack Supabase).
3. Comparar contagens (tabelas, policies) com inventário estático; marcar gaps de exportador.

### 8.4 Falhas

- Registrar stderr/exit code; **não** editar migrations; **não** `db push` remoto; **não** reset repetido em loop sem nova autorização.

---

## 9. Operações realizadas nesta fase (auditoria)

| Realizado | Não realizado |
|-----------|----------------|
| `git status`, versões, `docker info/ps/volume/network` | `supabase start`, `db reset`, `db push`, seeds |
| `npm run supabase:preflight` | `docker compose up`, pull explícito, prune |
| `npm run supabase:cli -- status` (falha local esperada) | Conexão a staging/produção |
| Leitura de código dos guards | Alteração de `.env*`, `config.toml`, migrations |
| Criação deste Markdown | Commit, push, deploy |

**Segredos:** não exibidos neste documento; preflight usou mascaramento de project-ref no stdout.

---

## 10. Declaração

Nenhum commit, push ou deploy foi realizado nesta fase. Nenhuma operação remota ou de escrita em banco foi executada. Nenhum container ou volume foi criado, removido ou alterado. A baseline portátil não foi implementada.

---

*Fase S1.3C — diagnóstico apenas.*
