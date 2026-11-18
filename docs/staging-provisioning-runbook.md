# Runbook — provisionamento manual de staging isolado

**Versão:** Fase 1B.3.11 (consolidação do plano de bootstrap e critérios de aceite).  
**Escopo:** documentação e procedimentos **futuros** para operadores humanos. Nada neste arquivo implica que staging já foi criado, linkado, migrado ou validado remotamente.

Documentação complementar: [operational-guards.md](./operational-guards.md).

---

## Histórico de fases (o que já foi feito no repositório vs. o que ainda não foi)

| Fase / artefato | Status no repo (local) | Ainda **não** executado em staging remoto |
|-----------------|------------------------|-------------------------------------------|
| Guards (`scripts/lib/*`, wrappers npm) | Implementados e testados unitariamente | Aplicação contra projeto staging real |
| `docs/staging-provisioning-runbook.md` | Este documento (1B.3.11) | — |
| Projeto Supabase staging | — | Criação no Dashboard |
| `.env.staging.local` | Template `.env.staging.example` | Arquivo local preenchido |
| `supabase link` → staging | Bloqueado no wrapper npm | Link manual autorizado |
| `db push` / `db:seed` | Comandos existem com guards | Primeira execução no destino staging |
| Deploy Edge Functions | Funções versionadas em `supabase/functions/` | Deploy e secrets no projeto staging |
| Smoke / E2E contra staging | Scripts e guards locais | Execução com credenciais staging |

---

## 1. Pré-requisitos

### 1.1 Organizacionais

- Autorização explícita para **criar** projeto staging e, em fase posterior, para **primeira escrita remota** (migrations).
- Responsável que conhece a ref de produção versionada em `supabase/config.toml` (`project_id`) e confirma que staging usará **outra** ref.
- Decisão registrada sobre o modelo de bootstrap:
  - **Multi-tenant SaaS:** primeiro `platform_admin`, depois `onboard-company` por tenant; ou
  - **Tenant único de teste:** uso da company seedada pela migration inicial (`DEFAULT_COMPANY_ID` em `src/config/app.ts`) + primeiro `SUPER_ADMIN` pelo fluxo Auth documentado na seção 7.

### 1.2 Ferramentas locais (sem rede Supabase)

- Node/npm do projeto; Supabase CLI instalada.
- Git limpo o suficiente para o operador saber o que está deployando (commit/tag de referência).
- **Não** versionar `.env.staging.local` nem secrets.

### 1.3 Inventário estático do schema

- **72** arquivos em `supabase/migrations/` (ordem lexicográfica = ordem de aplicação).
- `supabase/seed.sql` **não** é migration; roda via `npm run db:seed` (guardado pelo wrapper).
- `20250623120000_demo_users_seed.sql` é **no-op** (`SELECT 1`) — não cria usuários.

### 1.4 Matriz A / B / C / D (recursos)

| Classe | Descrição | Exemplos |
|--------|-----------|----------|
| **A — Migrations** | Criados/aplicados com `db push` | Tabelas, RLS, buckets `INSERT` em migrations, funções SQL, extensão `pgcrypto` |
| **B — Dashboard** | Habilitar/configurar no painel Supabase | Auth providers, redirect URLs de staging, SMTP/Resend hook, Turnstile no GoTrue, `pg_cron` se indisponível na migration |
| **C — Externo / secrets** | Fora do `db push` | `RESEND_*`, `SEND_EMAIL_HOOK_SECRET`, `TURNSTILE_SECRET_KEY`, deploy das Edge Functions, pepper HMAC de documento (migration `fase_a_document_hmac`) |
| **D — Opcional em staging** | Pode ficar desligado se documentado | `pg_cron` (NOTICE se indisponível), migração física de storage legado, Turnstile obrigatório (`TURNSTILE_REQUIRED`), captcha Auth em `config.toml` (`enabled = false`) |

---

## 2. Criação manual do projeto staging (futuro — Fase S0)

1. Criar **novo** projeto na organização Supabase (nome identificável como staging).
2. Anotar a **referência do projeto** (subdomínio público; não commitar).
3. Gerar **anon** e **service role** apenas do projeto novo no Dashboard — **não** copiar de produção.
4. **Não** executar ainda: `db push`, `db:seed`, deploy de functions, cópia de dados/Storage de produção.

---

## 3. Configuração segura das variáveis locais (futuro — Fase S1)

1. Copiar `.env.staging.example` → `.env.staging.local` (somente na máquina).
2. Preencher com valores **do projeto staging**:
   - `VITE_API_URL` / `VITE_SUPABASE_URL`
   - `VITE_API_ANON_KEY` / `VITE_SUPABASE_ANON_KEY`
   - `DB_PROJECT_ID` = ref staging
   - `TORRES_ENV=staging`
3. **Não** definir `TORRES_ALLOW_PROD_DB_WRITE` para fluxo staging.
4. Antes de qualquer CLI remota: `TORRES_CLI_TARGET_REF` no shell = mesma ref staging.
5. **Não** usar `npm run dev` (`.env.local`) para validar staging — usar `npm run dev:staging`.

| Tipo | Exemplos | Onde |
|------|----------|------|
| Público (frontend) | `VITE_*`, `VITE_TURNSTILE_SITE_KEY` | `.env.staging.local` |
| Privilegiado | Service role, secrets Edge, E2E | Shell pontual / Dashboard secrets — **nunca** `VITE_*` |
| Confirmação | `TORRES_CLI_TARGET_REF`, flags destrutivas | Shell apenas |

---

## 4. Validação do destino e guards (futuro — S2–S5)

### 4.1 Checklist local (sem revelar secrets)

| Verificação | Evidência |
|-------------|-----------|
| `.env.staging.local` existe | `test -f .env.staging.local` (ou equivalente) |
| Ref staging ≠ produção versionada | Comparar ref extraída da URL com `project_id` em `supabase/config.toml` |
| Link CLI | `supabase/.temp/project-ref` = `DB_PROJECT_ID` = `TORRES_CLI_TARGET_REF` após link autorizado |
| Pré-voo | `npm run supabase:preflight` exit **0** |

### 4.2 Comandos de referência

```text
npm run supabase:preflight
npm run dev:staging
```

- Exit **1** no pré-voo = **parar** — não migrar.
- O pré-voo **não prova** existência do projeto na nuvem; só alinha evidências locais.

### 4.3 Vínculo CLI (autorização explícita separada)

- `supabase link` está **bloqueado** em `npm run supabase:cli`; executar link fora do wrapper quando autorizado.
- Repetir pré-voo após link.

---

## 5. Revisão e aplicação autorizada das migrations (futuro — gate de escrita)

### 5.1 Gates obrigatórios (todos **sim** antes do primeiro `db push`)

1. Projeto staging criado; ref conhecida e **diferente** da produção versionada.
2. `.env.staging.local` sem credenciais de produção.
3. Link + `TORRES_CLI_TARGET_REF` + `DB_PROJECT_ID` alinhados.
4. `npm run supabase:preflight` exit 0.
5. Plano de migrations revisado (seção 5.2 e tabela de riscos em [operational-guards](./operational-guards.md)).
6. Decisão sobre `db:seed` (seção 6).
7. Plano de deploy Edge + secrets (seção 8).
8. **Autorização escrita** para escrita remota.

### 5.2 Riscos estáticos (primeira aplicação)

| Área | Risco | Evidência |
|------|--------|-----------|
| `auth.users` | Triggers em signup; metadados JWT | `handle_new_user`, fase A (`20260902120000` … `20260902150000`) |
| SECURITY DEFINER | Elevação; revisar `search_path` | Várias migrations (consulta, laudo, signup) |
| Storage | Buckets e RLS; laudo oficial só service role | `20250623100000`, `20260724140000`, fase G (`20260903120000`, `20260903140000`) |
| Legacy | Mapa + script físico separado | `20260805200000` + `npm run db:migrate-legacy-storage` |
| `pg_cron` | Job opcional | `20260813200000` — NOTICE se `cron` indisponível |
| Crypto | `pgcrypto`, `extensions.gen_random_bytes`, HMAC | `initial_schema`, `fase_a_document_hmac` |
| Company placeholder | Row fixa na migration inicial | `20250623000000_initial_schema.sql` — UUID `00000000-0000-4000-8000-000000000001` |

### 5.3 Comandos protegidos (após gates)

| Objetivo | Comando |
|----------|---------|
| Aplicar schema | `npm run db:push` |
| Tipos TS | `npm run db:types` |
| Seed opcional | `npm run db:seed` |

Registrar em log operacional: hash Git, data/hora, ref staging, versão migration aplicada (`supabase migration list` remoto, quando autorizado).

---

## 6. Seed e RBAC

### 6.1 Fontes de papéis e permissões (comparação estática)

| Fonte | Papéis / permissões | Momento |
|-------|---------------------|---------|
| `20250623130100_rbac_seed.sql` | Permissões core de vistoria/financeiro/settings/users; `role_permissions` para códigos **`SUPER_ADMIN`** e **`VISTORIADOR`** na tabela `roles` | Migration (antes do rename) |
| `20260805140000_tenant_role_enum_inspector.sql` | Renomeia **`VISTORIADOR` → `INSPECTOR`** em `profiles`, `roles`, `auth.users`; enum `tenant_role`; insere papéis **reservados** (`FINANCIAL`, `MANAGER`, …); `normalize_tenant_role`, `is_inspector()` | Migration |
| `20260806160000_consulta_permissions.sql` | Permissões `consulta.*`; `role_permissions` para **`SUPER_ADMIN`** e **`INSPECTOR`** | Migration |
| Outras migrations | Ex.: `settings.company.identity`, escopo financeiro inspector | Migration |
| `supabase/seed.sql` | Insere **`SUPER_ADMIN`**, **`INSPECTOR`**, papéis reservados em `roles`; permissions ampliadas (incl. `settings.company.identity`, `consulta.*`); `role_permissions`; **`settings`** para tenant `000…001` | Pós-migration via `db:seed` |
| `src/core/rbac/permissions.ts` | Matriz **frontend** — papéis ativos **`SUPER_ADMIN`**, **`INSPECTOR`** (não `VISTORIADOR`) | Código; teste `tests/integration/rbac-seed.test.ts` compara com DB |

### 6.2 Significado dos papéis no modelo atual

| Identificador | Significado |
|---------------|-------------|
| **`SUPER_ADMIN`** | Administrador do **tenant** (empresa cliente): gestão de usuários, configurações, escopo amplo dentro do `tenant_id`. Atribuído por `onboard-company` / `invite-user` / metadados Auth. **Não** é o mesmo que operador da plataforma. |
| **`INSPECTOR`** | Papel operacional de vistoriador (sucessor de **`VISTORIADOR`**). Subset de permissões. |
| **`VISTORIADOR`** | Legado: normalizado para **`INSPECTOR`** na migration `tenant_role_enum`; ainda aceito em `normalize_tenant_role` para metadata antiga. |
| **`platform_admin`** | Fora do enum tenant; tabela `platform_admins`; onboarding de empresas via `onboard-company`. Metadados Auth `is_platform_admin=true` (trigger `handle_new_user`). |

### 6.3 Conflitos e lacunas (evidência)

1. **Nenhuma migration faz `INSERT` de linhas `SUPER_ADMIN` / `INSPECTOR` (nem `VISTORIADOR`) em `public.roles`.**  
   - `rbac_seed` e `consulta_permissions` fazem `JOIN` em `roles` por código — se a tabela estiver vazia para esses códigos, **`role_permissions` correspondente não é criada**.  
   - `tenant_role_enum` só insere papéis reservados (`FINANCIAL`, …) e faz `UPDATE` de `VISTORIADOR` → `INSPECTOR` **se** existir linha legada.

2. **`supabase/seed.sql` é a única fonte versionada que insere `SUPER_ADMIN` e `INSPECTOR` em `roles`.**  
   - Comentário no arquivo: ambiente local / pós-reset.  
   - **Decisão pendente de produto/ops:** em staging, `db push` sozinho é suficiente para RBAC relacional ou `db:seed` é obrigatório para paridade com testes de integração RBAC?

3. **Permissões:** migrations cobrem subset; `seed.sql` duplica permissions com `ON CONFLICT DO NOTHING` — **sem duplicação de código**, mas pode **atualizar** descrições se usar `DO UPDATE` só nas migrations. Permissões exclusivas do seed (`settings.company.identity`) também entram em migrations posteriores — conferir paridade via `rbac-seed.test` após push.

4. **`settings` no seed:** `INSERT` com `tenant_id` = company da migration inicial — **FK satisfeita** após `initial_schema`; em tenant novo criado só via `onboard-company`, settings são criados pela Edge (`onboard-company`).

5. **Runtime da aplicação:** `permission-service.ts` resolve permissões pela matriz em `permissions.ts` + `profiles.role` — **não** consulta `role_permissions` em tempo real. A tabela `role_permissions` importa para consistência de dados e testes de integração.

6. **Conflito de identificadores:** não há dois papéis distintos para `INSPECTOR` vs `VISTORIADOR` após migrations; enum `tenant_role` é canônico em `profiles.role`.

### 6.4 Procedimento recomendado para staging vazio (mais seguro)

| Ordem | Ação | Notas |
|-------|------|-------|
| 1 | `db push` apenas | Schema + permissions via migrations |
| 2 | Decisão explícita sobre `db:seed` | Se **sim**: popula `roles` + `role_permissions` + `settings` placeholder; se **não**: documentar que testes `rbac-seed` podem falhar até seed ou insert autorizado |
| 3 | **Não** assumir seed obrigatório para Auth | Usuários **nunca** vêm do seed — ver seção 7 |

**Não** executar seed nesta fase documental; **não** alterar `seed.sql` aqui.

---

## 7. Primeiro tenant e usuário administrativo

### 7.1 Dependências (cadeia)

```text
auth.users  →  trigger handle_new_user  →  profiles (tenant_id, role)
                    ↓
              platform_admins (se is_platform_admin)
```

- `profiles` exige `auth.users` e `tenant_id` válido (exceto fluxo platform admin).
- `invite-user` exige chamador **`SUPER_ADMIN`** do tenant (`requireSuperAdmin`).
- `onboard-company` exige **`platform_admin`** (`requirePlatformAdmin`) — cria **nova** company, auth user com `app_metadata.role = SUPER_ADMIN`, atualiza profile, `settings`, `inspection_types`.

### 7.2 Caminhos autorizados (preferir aplicativo / Edge)

| Objetivo | Fluxo | Pré-condição |
|----------|-------|----------------|
| Novo cliente SaaS | Login como **platform admin** → painel `/admin` → `onboard-company` | Pelo menos um usuário Auth com `raw_app_meta_data.is_platform_admin = true` (trigger popula `platform_admins`) |
| Novo usuário no tenant | `SUPER_ADMIN` logado → `invite-user` | Tenant e admin inicial já existem |
| Vistoriador | `inspector-signup` / aprovação `inspector-registrations` | Políticas de cadastro e platform approver |

### 7.3 Bootstrap do primeiro platform admin (manual controlado)

**Quando:** staging vazio sem nenhum operador da plataforma.

1. Dashboard Supabase → Authentication → criar usuário (ou convite) com metadados de app conforme migrations `handle_new_user`:  
   `is_platform_admin: true` (string `"true"` nos triggers existentes).  
   **Sem** `tenant_id` de cliente se o trigger tratar platform admin separadamente (ver `20260805122000_platform_admin_foundation.sql`).
2. Confirmar linha em `platform_admins` (SQL read-only ou Dashboard Table Editor) — **somente após** migrations aplicadas.
3. Fazer login no app nas rotas de platform admin (`platform-admin-route.tsx`).
4. Usar `onboard-company` para criar tenant de teste + `SUPER_ADMIN` — **não** reutilizar SQL ad hoc em `profiles`.

**Riscos:** metadados incorretos → profile sem tenant ou role errada; promoção manual de `SUPER_ADMIN` em tabela sem Auth quebra RLS/JWT.

### 7.4 Bootstrap tenant único (company placeholder da migration)

A migration inicial já insere company `Torres Vistoria` com id fixo (`DEFAULT_COMPANY_ID`).

**Problema do ovo e da galinha:** `invite-user` precisa de `SUPER_ADMIN` existente.

**Opções documentadas (escolher uma na autorização de staging):**

1. **Platform admin + onboard-company** (cria **outro** tenant) — melhor para testar SaaS multi-tenant.
2. **Primeiro usuário via Auth Admin API / Dashboard** com `app_metadata`: `tenant_id` = UUID da company placeholder, `role` = `SUPER_ADMIN` — trigger `handle_new_user` deve criar/atualizar profile. Validar senha, `email_confirm`, `must_change_password`.
3. **Não recomendado:** `UPDATE` direto em `profiles.role` ou concessão indiscriminada de `SUPER_ADMIN` / `INSPECTOR` sem passar por Auth e triggers.

### 7.5 Verificação de isolamento multi-tenant (após provisionamento)

- Dois tenants criados via `onboard-company`; usuário do tenant A não lista inspections/profiles do tenant B (RLS).
- `is_platform_admin()` não substitui isolamento de dados de vistoria — platform admin usa políticas `companies_platform_all`, não acesso casual a PII de tenant via app tenant.

---

## 8. Edge Functions e secrets

### 8.1 Funções versionadas

| Função | Papel no produto |
|--------|------------------|
| **`create-report`** | Laudo **oficial**: PREPARE (sem PDF) + SEAL (com PDF); storage `reports`; `inspection_reports` |
| **`validate-report`** | Validação pública por código; service role; Turnstile opcional |
| **`generate-pdf`** | Prévia cliente — **não** emite laudo oficial (`official: false` no comentário) |
| **`onboard-company`** | Novo tenant + admin (platform admin) |
| **`invite-user`** | Usuários do tenant (super admin) |
| **`inspector-signup`** / **`inspector-registrations`** | Cadastro e aprovação de vistoriadores |
| **`send-email`** | Hook / Resend |
| **`compress-image`** | Pipeline de imagens |

Deploy (futuro, autorizado): `npm run supabase:cli -- functions deploy <nome>` — conferir lista completa no diretório.

### 8.2 Secrets e variáveis (servidor — classe C)

| Variável | Uso |
|----------|-----|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Injetadas pelo Supabase no runtime Edge; service role em `createServiceClient` |
| `SUPABASE_SERVICE_ROLE_KEY` | Também usada como **segredo HMAC** de `issueToken` em `report-issue-token.ts` — rotacionar service role invalida tokens em flight |
| `SITE_URL` / `VITE_APP_URL`, `ALLOWED_ORIGINS` | CORS e URL de validação do laudo |
| `TURNSTILE_SECRET_KEY`, `TURNSTILE_REQUIRED` | `validate-report` e shared turnstile |
| `RESEND_API_KEY`, `RESEND_FROM_*`, `SEND_EMAIL_HOOK_SECRET` | `send-email` |

**Frontend:** apenas anon key e Turnstile **site** key via `VITE_*`.

### 8.3 O que `db push` **não** faz

- Não publica Edge Functions.
- Não define secrets do projeto.
- Não configura Auth hook de e-mail nem Turnstile no GoTrue (ver `config.toml` comentários — **Dashboard**, não push cego).

---

## 9. Storage e arquivos legados

### 9.1 Buckets (classe A — via migrations)

Incluem, entre outros: fotos de vistoria, avatars, **`reports`** (laudos PDF). Políticas evoluem em migrations de PII e fase G.

**Validação pós-push:** objeto de teste no bucket `reports` **não** deve ser gravável com JWT de usuário (somente leitura conforme policy); gravação oficial via Edge com service role.

### 9.2 Migração legada (classe C / operação separada)

- Tabela `legacy_storage_path_map` (`20260805200000`).
- Scripts `npm run db:migrate-legacy-storage` / diagnose — exigem guards de destino; **não** são primeira etapa de staging vazio.
- Em staging **sem** dados legados: documentar como **opcional (D)**.

---

## 10. Fluxo oficial do laudo (PREPARE → PDF → SEAL → storage → validação)

### 10.1 Sequência (código)

1. **PREPARE** — cliente chama Edge `create-report` com `{ inspectionId }` apenas (`pdf-service.ts` → `invokeCreateReport`).  
   Resposta: `needsClientPdf`, `verificationCode`, `contentDigest`, `issueToken` (HMAC), `validationUrl`, `official: true`.

2. **PDF no cliente** — `generateLaudoPdf` mode `official` com marcadores de binding (`pdf-binding-markers.ts`).

3. **SEAL** — segunda chamada `create-report` com `pdfBase64`, `issueToken`, `verificationCode`, `contentDigest`.  
   Servidor (`requireCaller` → **service role**): valida token HMAC, digest, marcadores no PDF, faz upload `reports`, insert `inspection_reports`, soft-delete versões anteriores, pode setar inspection `COMPLETED`.

4. **Validação pública** — rota app `/validar/:code` → Edge `validate-report` (service role, Turnstile se exigido) lê `inspection_reports` e storage.

**Não usar** `generate-pdf` Edge para emissão oficial.

### 10.2 Tabelas / objetos principais

- `inspections`, `inspection_checklists`, `inspection_photos`, `inspection_reports`
- Bucket `reports`, policies `storage_reports_*` (fase G)
- Rate limits: memória + `consumePersistentRateLimit` (RPC persistida)

### 10.3 Integridade e idempotência

- `issueToken` TTL ~20 min; digest deve coincidir entre PREPARE e SEAL.
- Reemissão incrementa `version`; versões anteriores soft-deleted.
- Falha no insert remove upload storage (rollback parcial em `create-report`).

### 10.4 Smoke test (futuro)

| Etapa | Comando / ação | Evidência |
|-------|----------------|-----------|
| Pré-guard local | `npm run smoke:laudo` | Exit 0 — **não** emite laudo |
| Pós-deploy functions | Login staging → vistoria completa → emitir laudo oficial | Row em `inspection_reports`, arquivo no bucket, código válido em `/validar` |
| Opcional | `validate-report` com captcha se `TURNSTILE_REQUIRED` | Resposta JSON esperada |

**Inspeção estática não declara o fluxo pronto para produção** — exige smoke acima após deploy.

---

## 11. Smoke tests e critérios de aceite do staging

Checklist **verificável**. Marcar como concluído **somente** com evidência anexada (log, screenshot sanitizado, hash, data). Estado inicial desta fase: **todos pendentes**.

| # | Critério | Evidência necessária | Status |
|---|----------|----------------------|--------|
| 1 | Destino separado da produção | Ref staging ≠ `config.toml`; pré-voo exit 0 | ☐ Pendente |
| 2 | Guards e pré-voo | Log `supabase:preflight`; `dev:staging` sobe sem guard de produção | ☐ Pendente |
| 3 | Migrations aplicadas | `migration list` remoto; `database.types.ts` gerado com `db:types` | ☐ Pendente |
| 4 | RBAC consistente | `tests/integration/rbac-seed.test.ts` verde **ou** decisão documentada seed sim/não + query roles/permissions | ☐ Pendente |
| 5 | Primeiro tenant + admin pelo fluxo autorizado | ID tenant + usuário criado via onboard ou Auth metadata documentado — **não** SQL ad hoc | ☐ Pendente |
| 6 | RLS / isolamento | Teste manual ou script: usuário A não vê dados do tenant B | ☐ Pendente |
| 7 | Buckets e policies | Upload leitura conforme papel; laudo não gravável pelo client JWT | ☐ Pendente |
| 8 | Edge Functions deployadas | Lista functions no Dashboard = repo; invoke sem 5xx | ☐ Pendente |
| 9 | Secrets configurados | Dashboard secrets presentes (sem expor valores); `create-report` não retorna erro de config | ☐ Pendente |
| 10 | Laudo oficial | Emissão + arquivo + validação pública | ☐ Pendente |
| 11 | Auth / redirects / e-mail | Login, recovery, redirect URLs staging no Dashboard; e-mail se no escopo | ☐ Pendente |
| 12 | Testes automatizados | `tests/unit/config/*` no CI local; E2E staging com `.env.staging.local` registrado | ☐ Pendente |
| 13 | Limitações opcionais | Doc: pg_cron, legacy storage, Turnstile, captcha Auth | ☐ Pendente |

### 11.1 Testes unitários do repositório (local, sem staging)

```text
npm run test -- tests/unit/config
```

Não substitui critérios 1–13 contra projeto remoto.

---

## 12. Recuperação diante de falhas

| Situação | Ação |
|----------|------|
| Pré-voo falha | Parar; alinhar ref/link/env; **não** `TORRES_ALLOW_PROD_DB_WRITE` |
| `db push` falha mid-way | Não resetar produção; em staging, avaliar repair migration ou reset **somente** staging com autorização |
| Seed parcial | Transação do `db seed` — revisar erro FK (tenant inexistente) |
| Deploy function sem secret | Logs Edge; completar secrets; redeploy |
| Laudo falha SEAL | Verificar relógio, token expirado, digest alterado, function com service role |

---

## 13. Operações proibidas sem autorização

- `supabase link` / `unlink` via wrapper (bloqueado) ou link para produção por engano.
- `db push`, `db reset`, `db:seed` sem gates da seção 5.
- `npx supabase` direto contornando guards.
- Migração legacy storage contra destino errado.
- Commit de `.env.staging.local`, service role, ou tokens.
- Copiar Storage/`auth.users` de produção para staging.
- Conceder `SUPER_ADMIN` / `INSPECTOR` via SQL direto sem processo Auth documentado.
- Declarar staging “pronto” sem checklist seção 11.

---

## 14. Referência rápida — comandos úteis (pós-autorização)

| Objetivo | Comando |
|----------|---------|
| Dev UI staging | `npm run dev:staging` |
| Pré-voo | `npm run supabase:preflight` |
| Schema | `npm run db:push` |
| Seed opcional | `npm run db:seed` |
| Smoke laudo (guard) | `npm run smoke:laudo` |
| Build artefato staging | `TORRES_STAGING_BUILD=1` + `VITE_*` staging |

---

## 15. Questões em aberto (registro 1B.3.11)

1. **Fonte canônica das linhas `roles` para `SUPER_ADMIN` / `INSPECTOR`:** migrations não inserem; `seed.sql` insere. Decisão ops: obrigatoriedade de `db:seed` em staging.
2. **Primeiro platform admin em staging:** procedimento Dashboard padronizado e auditoria de metadados.
3. **Rotação de service role** vs tokens de emissão de laudo (acoplamento em `report-issue-token.ts`).
4. **URLs de redirect e `site_url`** para domínio de staging (não coberto só por `config.toml` de produção).
5. **Pepper HMAC documento (fase A):** valor em secret/migration — validar provisionamento fora do escopo deste runbook local.

---

*Fim do runbook 1B.3.11. Staging não está criado nem migrado por este documento.*
