# Inventário técnico do schema — Fase S1.1

**Data:** 2026-10-23  
**Método:** análise estática de `supabase/migrations/*.sql`, `supabase/seed.sql` e referências RPC no frontend (`src/`).  
**Sem conexão a banco remoto, sem `db push`, sem execução SQL.**

Este documento prepara a futura baseline em `db/portable/migrations/` (ver `README.md`). **Não substitui** um dump ou inventário do schema efetivamente aplicado em staging/produção.

---

## 1. Resumo executivo

O histórico legado (**72** migrations ordenadas por timestamp) define um schema PostgreSQL rico em **RLS**, **funções `SECURITY DEFINER`** e **integração profunda com Supabase Auth e Storage**. A tabela `public.companies` permanece como entidade de tenant (coluna `tenant_id` nas tabelas de negócio após `20260806170000_rename_company_id_to_tenant_id.sql`).

**Principais bloqueios para uma baseline “copiar e colar”:**

| Área | Risco |
|------|--------|
| Identidade | `profiles.id` referencia `auth.users`; trigger `on_auth_user_created` em `auth.users`; metadados JWT (`raw_app_meta_data`) |
| Storage | Políticas em `storage.objects`, buckets, helpers `storage.foldername` |
| Autorização | ~136 políticas RLS e dezenas de funções que chamam `auth.uid()` |
| Laudos (Fase G) | Escrita de PDF/relatório removida do JWT; depende de **service role** / servidor |
| Extensões | `pgcrypto` (portável); `pg_cron` (opcional, job de lifecycle B2C) |
| Schema `extensions` | `extensions.gen_random_bytes` / `extensions.hmac` na Fase A (documento HMAC) |

**Conclusão:** gerar baseline portátil com segurança exige **squash + redesign** de identidade, storage e grants — não replay literal das 72 migrations em PG puro.

---

## 2. Escopo analisado

| Fonte | Observação |
|-------|------------|
| `supabase/migrations/` | **72** arquivos `.sql` (todas analisados) |
| `supabase/seed.sql` | Dados de referência locais (roles, permissions, settings demo); **não** é migration |
| `supabase/migrations/20250623130100_rbac_seed.sql` | Seed RBAC dentro do histórico de migrations |
| `supabase/migrations/20250623120000_demo_users_seed.sql` | Seed demo (auth); tratar como legado staging |
| `supabase/tests/*.sql` | Testes pgTAP de isolamento (referência para validação futura) |
| Frontend `db.rpc(...)` | 11 chamadas RPC mapeadas (complemento ao inventário SQL) |

**Exceções / limitações do parser usado na S1.1:** contagem de objetos via regex sobre o texto das migrations pode **subestimar** views, políticas recriadas com `DROP POLICY`, renomeações de função (`ALTER FUNCTION … RENAME`) e estado final exato de grants. Números abaixo são **indicativos**; validar em PG vazio na S1.2+.

---

## 3. Visão geral do schema (estado líquido estimado)

### 3.1 Schemas

| Schema | Uso |
|--------|-----|
| `public` | Domínio principal (tenant, vistorias, financeiro, auditoria, B2C, SaaS futuro) |
| `private` | Pepper HMAC de documento, intents de signup, rate limit (sem acesso direto ao cliente) |

### 3.2 Extensões

| Extensão | Migration | Portabilidade |
|----------|-----------|---------------|
| `pgcrypto` | `20250623000000_initial_schema.sql` | **Portável** (ajustar schema se necessário) |
| `pg_cron` | `20260813200000_schedule_consumer_account_cleanup_cron.sql` | **Portável com adaptação** — job `finalize_expired_consumer_accounts`; migration tolera ausência de cron |

### 3.3 Tipos enumerados

| Tipo | Migration |
|------|-----------|
| `public.tenant_role` | `20260805140000_tenant_role_enum_inspector.sql` (evolução de `profiles.role` / papéis) |

### 3.4 Tabelas (`public` + `private`) — 36 objetos `CREATE TABLE` líquidos

**Núcleo tenant / RBAC**

- `public.companies`, `public.profiles`, `public.settings`
- `public.roles`, `public.permissions`, `public.role_permissions`
- `public.platform_admins`

**Vistorias e mídia**

- `public.inspections`, `public.inspection_checklists`, `public.inspection_photos`, `public.inspection_comments`, `public.inspection_reports`
- `public.inspection_types`, `public.inspection_paint_items`, `public.photo_sections`, `public.photo_categories`
- `public.inspection_orders`, `public.platform_services` (+ validação em triggers)

**Financeiro e operação**

- `public.financial_entries`, `public.notifications`, `public.audit_logs`

**B2C (Torres Consulta)**

- `public.consumer_profiles`, `public.consumer_credit_balances`, `public.consumer_consultas`

**Onboarding / registro**

- `public.inspector_registrations`, `private.inspector_signup_intents`

**SaaS futuro / integrações**

- `public.company_subscriptions`, `public.tenant_invitations`, `public.company_branches`, `public.company_teams`, `public.company_team_members`, `public.integration_connections`, `public.company_custom_permissions`

**Migração legada**

- `public.legacy_storage_path_map`

**Segurança / rate limit**

- `private.inspector_document_pepper`, `private.rate_limit_buckets`

**Views materializadas / views:** nenhuma `CREATE VIEW` encontrada nas migrations (pode haver dependência apenas em funções SQL).

### 3.5 RLS (multi-tenancy)

- **RLS habilitado** no lote inicial (`20250623000001_rls_and_triggers.sql`) para: `companies`, `roles`, `permissions`, `role_permissions`, `profiles`, `settings`, `inspections`, `inspection_checklists`, `inspection_photos`, `inspection_comments`, `inspection_reports`, `financial_entries`, `audit_logs`, `notifications`.
- Tabelas posteriores habilitam RLS em migrations dedicadas (consumer, SaaS, `inspection_orders`, etc.).
- **`private.*`:** RLS ativo; políticas tipicamente negam `authenticated` (acesso só via `SECURITY DEFINER`).
- **Helpers centrais** (evoluídos ao longo do histórico, nomes atuais):
  - `get_user_tenant_id()` (ex-`get_user_company_id`)
  - `can_access_tenant_row`, `can_access_inspection_row`, `can_access_financial_row`
  - `is_super_admin`, `is_inspector`, `is_platform_admin`, `is_consumer`, `is_pending_inspector`
  - `dashboard_inspector_scope` (escopo “own vs all” para INSPECTOR)

**Isolamento:** políticas combinam `tenant_id` (pós-rename), papel do perfil e, para INSPECTOR, `created_by` / `inspector_id` (`20260805160000_rls_inspector_created_by_scope.sql` e correlatas).

**Lacuna de evidência:** políticas finais após múltiplos `DROP/CREATE` só são comprováveis com `pg_policies` em banco aplicado.

### 3.6 Funções (~71 nomes distintos em `CREATE FUNCTION`)

Grupos funcionais:

| Grupo | Exemplos | Notas |
|-------|----------|--------|
| Tenant / papel | `get_user_tenant_id`, `get_user_role`, `normalize_tenant_role` | `SECURITY DEFINER`, `auth.uid()` |
| Acesso RLS | `can_access_*` | Embutidas em dezenas de políticas |
| Dashboard / busca | `get_dashboard_stats`, `get_monthly_inspections`, `search_inspections`, … | RPCs usadas pelo frontend; várias recriações anti cross-tenant |
| Auditoria | `audit_log_changes`, `record_audit_event`, `redact_audit_jsonb` | PII redaction Fase C |
| Auth lifecycle | `handle_new_user`, `strip_own_auth_document_metadata`, `stash_and_strip_auth_document` | Ligadas a `auth.users` |
| LGPD | `anonymize_user_account` | RPC + lógica privilegiada |
| Consumer | `request_consumer_consulta`, `request_consumer_account_deletion`, `finalize_expired_consumer_accounts` | Rate limit + cron |
| Laudo / storage path | `validate_inspection_report_storage_path`, `is_canonical_report_object_path`, `validate_report` | Fase G restringe escrita pelo cliente |
| Inspeção | `assign_inspection_number`, `prevent_completed_inspection_tamper`, `cleanup_expired_inspection_drafts` | Draft em colunas de `inspections` (não tabela separada) |
| Documento HMAC | `private.hmac_inspector_document`, `public.hmac_inspector_document` | `extensions.hmac` + pepper em `private` |

Lista completa de nomes (última definição por migration, não validada em runtime): ver apêndice A.

### 3.7 Triggers (~54 `CREATE TRIGGER` no histórico)

Inclui: `set_updated_at`, soft delete, auditoria em tabelas de negócio, sync financeiro, proteção de perfil/consumidor, integridade de `inspection_orders`, tamper em vistoria `COMPLETED`, triggers em **`auth.users`** (signup e strip de documento).

### 3.8 Políticas RLS (~136 `CREATE POLICY`)

Concentradas em tabelas `public`, `storage.objects` e negação em `private.*`. Storage evolui de paths por tenant para paths canônicos por inspeção (`20260805170000_storage_canonical_paths.sql` e fixes posteriores).

### 3.9 Storage Supabase (buckets referenciados)

| Bucket (id) | Introdução / notas |
|-------------|-------------------|
| `inspection-photos` | `20250623100000_storage_and_notifications.sql` |
| `company-assets` | idem |
| `inspection-reports` | `20250624130000_professional_report_fields.sql` |
| `avatars` | `20250624190000_avatars_storage_bucket.sql` |
| Políticas PII / escopo inspector | `20260724140000_*`, `20260724150000_*`, Fase G |

**Portabilidade:** substituir por metadados em tabelas + `FileStoragePort`; reimplementar regras de path no backend (não em `storage.objects`).

---

## 4. Dependências Supabase por categoria

### 4.1 `auth.uid()` — **Dependente do Supabase** → adaptação obrigatória

Presente em **35+** arquivos de migration (políticas, triggers de auditoria, RPCs).  
**Substituição proposta (não validada):** `current_setting('app.user_id', true)::uuid` (ou GUC equivalente) definido pelo backend no início de cada transação/request; funções `get_user_tenant_id()` passam a ler o GUC em vez de `auth.uid()`.  
**Impacto:** pooling (PgBouncer transaction mode), limpeza de contexto, testes de isolamento.  
**Testes:** pgTAP existentes + novos para GUC; suites `supabase/tests/tenant_isolation.test.sql`, `consumer_isolation.test.sql`.

### 4.2 `auth.users` — **Dependente do Supabase**

- FK `profiles.id REFERENCES auth.users`
- Triggers `on_auth_user_created`, `trg_auth_users_stash_strip_document` (`20260902140000_fase_a_strip_document_before_jwt.sql`)
- Funções leem `raw_app_meta_data` / `raw_user_meta_data` (tenant, role, documento)

**Substituição proposta:** tabela `app.accounts` (credenciais, estado) + `profiles` desacoplada; criação de perfil no fluxo de registro/convite do backend; sem trigger em schema `auth`.

### 4.3 `storage.objects` / `storage.buckets` — **Dependente do Supabase**

Políticas `TO authenticated` com `storage.foldername(name)` e helpers de path canônico.  
**Substituição:** API de upload/download assinada; tabela `file_objects` ou colunas `storage_path` já existentes nas entidades.

### 4.4 Roles `anon`, `authenticated`, `service_role` — **Dependente do Supabase**

Grants e `REVOKE` explícitos em funções sensíveis (ex.: `prevent_completed_inspection_tamper`, laudo Fase G).  
**Substituição:** roles `app_runtime`, `app_migrator`, `app_background`; backend usa role privilegiada só no worker.

### 4.5 `SECURITY DEFINER` + `search_path` — **Portável com adaptação**

Dezenas de funções; padrão atual `SET search_path = public` (bom). Revisar cada DEFINER para: checagem de tenant, não confiar em input do cliente, ownership `postgres` vs role de migração.

### 4.6 Schema `extensions` — **Portável com adaptação**

`20260902120000_fase_a_document_hmac_and_tenant_lock.sql` usa `extensions.gen_random_bytes` e `extensions.hmac`. Em PG padrão: `pgcrypto` em `public` ou `extensions` instalado de forma explícita.

### 4.7 `pg_cron` — **Portável com adaptação**

Job para `finalize_expired_consumer_accounts` — substituir por scheduler externo ou fila.

### 4.8 JWT / metadados — **Portável com adaptação**

Fase A remove documento de metadados antes do JWT; em arquitetura sem Supabase Auth, documento não deve trafegar em token de cliente de qualquer forma.

---

## 5. RPCs e superfície usada pelo frontend (evidência aplicativo)

| RPC | Arquivo TS (referência) | Classificação |
|-----|---------------------------|---------------|
| `search_inspections` | `inspection-service.ts` | Portável com adaptação (DEFINER + tenant) |
| `cleanup_expired_inspection_drafts` | `draft-service.ts` | Portável com adaptação |
| `get_financial_summary`, `get_dashboard_stats`, `get_monthly_inspections`, `get_inspections_by_brand` | `queries.ts` | Portável com adaptação |
| `strip_own_auth_document_metadata` | `supabase-auth-adapter.ts` | **Dependente Supabase Auth** → endpoint backend |
| `request_consumer_consulta` | `consumer-consulta-repository.ts` | Portável com adaptação + rate limit |
| `request_consumer_account_deletion`, `reactivate_consumer_account` | `consumer-account-service.ts` | Portável com adaptação |
| `record_audit_event` | `audit-service.ts` | Portável com adaptação |
| `anonymize_user_account` | `lgpd-service.ts` | Crítico LGPD; manter server-only |

**Lacuna:** Edge Functions (`create-report`, `validate-report`, etc.) não foram re-inventariadas nesta fase; pressupõem service role e schema acima.

---

## 6. Dados de referência necessários

| Origem | Conteúdo |
|--------|----------|
| `20250623130100_rbac_seed.sql` | `permissions`, `role_permissions` (SUPER_ADMIN, VISTORIADOR legado) |
| `supabase/seed.sql` | Roles estendidos (`INSPECTOR`, reservados), permissions adicionais (`consulta.*`, `settings.company.identity`), settings demo tenant UUID |
| Migrations de papéis | Evolução `VISTORIADOR` → `INSPECTOR`, enum `tenant_role` |
| `platform_services` / tipos de inspeção | Catálogos de negócio inseridos ou derivados em migrations |

**Risco:** papéis em `roles` vs `profiles.role` vs enum — alinhar na baseline com `src/core/rbac/permissions.ts`.

**Não assumir:** staging remoto contém seeds aplicados (S0.6 indicou migrations remotas possivelmente não aplicadas — **lacuna de evidência**).

---

## 7. Segurança — pontos críticos para revisão na baseline

1. **Cross-tenant:** histórico de fixes (`20260805120000_fix_cross_tenant_rpc_bypass.sql`, rename tenant, tighten RPC) — baseline deve incorporar versão **final** das funções dashboard/search.
2. **INSPECTOR scope:** `created_by` em tabelas filhas; storage por inspeção; financeiro `financial.read.own`.
3. **Platform admin:** `platform_admins` separado de tenant.
4. **Consumer isolation:** perfis B2C, créditos, consultas — políticas e triggers anti-escalação.
5. **Documento / PII:** pepper em `private`, strip de metadata, redaction em auditoria (`redact_audit_jsonb`).
6. **Laudos oficiais (Fase G):** sem INSERT/UPDATE de relatório pelo JWT; tamper trigger em vistoria `COMPLETED`; validação pública via `validate_report` (evoluir para API).
7. **Rate limit:** `private.rate_limit_buckets` + `consume_rate_limit` (Fase B).
8. **LGPD:** `anonymize_user_account` — validar efeitos em storage e laudos.

Não relaxar RLS na portabilidade; backend deve reforçar autorização e usar GUC/roles de forma segura com pool.

---

## 8. Matriz de portabilidade (resumo)

| Objeto / mecanismo | Categoria | Substituição / ação |
|--------------------|-----------|---------------------|
| Tabelas `public.*` (colunas, FKs, checks) | Portável com adaptação | Remover FK para `auth.users`; garantir `tenant_id` |
| Enum `tenant_role`, RBAC tables | Portável | Replay de seeds na baseline |
| Funções sem `auth.*` / storage | Portável | Revisar DEFINER |
| Funções com `auth.uid()` | Portável com adaptação | GUC + `current_app_user_id()` |
| Triggers em `auth.users` | Dependente Supabase | Lógica no backend |
| Políticas `storage.objects` | Dependente Supabase | Autorização na API + metadados |
| Buckets Supabase | Dependente Supabase | R2/S3 + convenção de path documentada |
| `pgcrypto` | Portável | Manter |
| `pg_cron` | Portável com adaptação | Worker agendado |
| `extensions.*` helpers | Portável com adaptação | Qualificar `pgcrypto` |
| Jobs / dados em `20260805200000_legacy_data_migration.sql` | Necessita investigação | Só relevante se ambiente legado existir |
| Estado remoto staging | Necessita investigação | `migration list` ≠ schema drift |

---

## 9. Riscos que impedem baseline segura imediata

1. **Desconhecimento do schema remoto** — 72 migrations locais podem não estar aplicadas ou podem divergir (drift manual).
2. **Acoplamento Auth** — signup, convite, consumer e inspector flows espalhados em `handle_new_user` recriado muitas vezes.
3. **Storage** — regras distribuídas entre SQL e cliente; mapa legado `legacy_storage_path_map`.
4. **Service role** — laudos e operações privilegiadas não estão totalmente modelados em SQL isolado.
5. **Análise estática** — não lista grants finais nem dependências circulares entre políticas e funções.
6. **Nome legado** — `companies` como tenant; funções ainda podem expor `p_company_id` por compatibilidade (`20260806170000_*`).

---

## 10. Plano recomendado para projetar a baseline (S1.2+)

1. **Congelar inventário vivo:** após autorização, rodar em staging (ou PG local com migrations aplicadas) `\dt`, `\df`, `pg_policies`, `information_schema` — diff contra este documento.
2. **Escolher estratégia de squash:** uma migration inicial `0001_baseline.sql` + trilha portátil futura, em vez de replay das 72.
3. **Modelar identidade:** `app.accounts`, sessões, remover schema `auth` das FKs.
4. **Reescrever camada de contexto:** `get_user_tenant_id()` → GUC; documentar contrato com pool.
5. **Extrair regras de storage** para documento de path + tabela de metadados.
6. **Portar seeds:** RBAC unificado (`seed.sql` + `rbac_seed` + evoluções).
7. **Migrar testes:** adaptar `supabase/tests/*.sql` para PG sem roles Supabase.
8. **Validar laudo e LGPD** em ambiente isolado antes de qualquer cutover.

---

## 11. Verificações antes de executar baseline em PostgreSQL local

- [ ] Todas as 72 migrations legadas aplicadas em ambiente de referência OU dump validado
- [ ] Inventário `pg_policies` exportado e comparado ao esperado
- [ ] Lista de funções `SECURITY DEFINER` com `proconfig` (`search_path`)
- [ ] Grants para roles de runtime (sem `anon`/`authenticated`)
- [ ] Seeds RBAC + tenant demo mínimo
- [ ] Testes pgTAP / integração tenant + consumer + laudo
- [ ] Confirmação de que Edge/worker substitui `service_role` para Fase G
- [ ] Sem secrets em repositório; peppers via env/KMS na aplicação

---

## Apêndice A — Funções identificadas nas migrations (nomes)

`private.consume_rate_limit`, `private.hmac_inspector_document`, `private.strip_auth_user_document`,  
`public.anonymize_user_account`, `public.assign_inspection_number`, `public.audit_log_changes`,  
`public.can_access_financial_row`, `public.can_access_inspection_row`, `public.can_access_tenant_row`,  
`public.cleanup_expired_inspection_drafts`, `public.company_inspection_revenue`, `public.company_manual_revenue`,  
`public.consume_rate_limit`, `public.dashboard_inspector_scope`, `public.discard_inspector_signup_intent`,  
`public.enforce_inspection_order_integrity`, `public.enforce_inspector_company_update_scope`,  
`public.finalize_expired_consumer_accounts`, `public.get_dashboard_stats`, `public.get_default_tenant_company_id`,  
`public.get_default_tenant_id`, `public.get_entity_history`, `public.get_financial_summary`,  
`public.get_inspections_by_brand`, `public.get_migration_health_report`, `public.get_monthly_inspections`,  
`public.get_request_ip`, `public.get_request_user_agent`, `public.get_user_company_id` (renomeada para `get_user_tenant_id` em migration posterior),  
`public.get_user_role`, `public.get_user_tenant_id`, `public.handle_new_user`, `public.hmac_inspector_document`,  
`public.initialize_consumer_credit_balance`, `public.inspection_photo_matches_storage_object`,  
`public.inspection_photo_object_category`, `public.inspection_photo_thumbnail_path`,  
`public.is_canonical_inspection_photo_object_path`, `public.is_canonical_report_object_path`,  
`public.is_consumer`, `public.is_inspector`, `public.is_pending_inspector`, `public.is_platform_admin`,  
`public.is_super_admin`, `public.mark_storage_path_migrated`, `public.normalize_tenant_role`,  
`public.notify_inspection_completed`, `public.prepare_inspector_signup`, `public.prevent_completed_inspection_tamper`,  
`public.prevent_consumer_consulta_tampering`, `public.prevent_consumer_profile_self_escalation`,  
`public.prevent_profile_self_escalation`, `public.reactivate_consumer_account`, `public.record_audit_event`,  
`public.redact_audit_jsonb`, `public.request_consumer_account_deletion`, `public.request_consumer_consulta`,  
`public.search_inspections`, `public.set_inspection_draft_expiry`, `public.set_updated_at`,  
`public.soft_delete_row`, `public.stamp_row_audit_user_fields`, `public.stash_and_strip_auth_document`,  
`public.strip_own_auth_document_metadata`, `public.sync_inspection_financial_entry`,  
`public.sync_inspection_type_price_change`, `public.sync_profile_status_fields`,  
`public.validate_inspection_photo_storage_path`, `public.validate_inspection_platform_service`,  
`public.validate_inspection_report_storage_path`, `public.validate_report`.

---

## Apêndice B — Migrations com dados ou seeds embutidos

- `20250623120000_demo_users_seed.sql`
- `20250623130100_rbac_seed.sql`
- Trechos `INSERT`/`ON CONFLICT` em outras migrations (serviços, tipos, buckets)

---

## Apêndice C — Cronologia temática (72 arquivos)

| Período (prefixo) | Tema |
|-------------------|------|
| `20250623*` | Schema inicial, RLS, storage buckets, RBAC seed, dashboard RPCs, soft delete |
| `20250624*`–`20250629*` | Laudo profissional, tipos financeiros, fotos, drafts, LGPD |
| `20250702*` | Fix auditoria companies |
| `20260724*` | Hardening perfil, storage PII, tighten RPC |
| `20260805*`–`20260806*` | Platform admin, tenant rename, inspector scope, auditoria, SaaS foundation |
| `20260811*`–`20260813*` | Consumer B2C, inspector registrations, cron lifecycle |
| `20260819*` | Platform services, inspection orders |
| `20260820*` | Fixes storage select |
| `20260902*` | Fases A–C (HMAC documento, signup intent, consulta rate limit, redact audit) |
| `20260903*` | Fase G laudo servidor + hardening |
| `20260914*` | Canonical path / default tenant revoke |
| `20260925*` | Inspector company identity settings |

---

*Documento gerado na Fase S1.1. Propostas de substituição são planejamento — não implementadas nem testadas.*
