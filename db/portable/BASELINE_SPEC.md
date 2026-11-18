# Especificação da baseline portátil — Torres Vistorias (S1.2)

**Status:** especificação para implementação futura. **Não** contém SQL executável.

**Referências:** [`README.md`](./README.md), [`SCHEMA_INVENTORY.md`](./SCHEMA_INVENTORY.md), [`SECURITY_MODEL.md`](./SECURITY_MODEL.md), [`MIGRATION_STRATEGY.md`](./MIGRATION_STRATEGY.md), [`../../openapi/openapi.yaml`](../../openapi/openapi.yaml).

**Legenda:** **Fato** = evidência no repositório; **Decisão** = direção já assumida na documentação S1.0/S0.x; **Proposta** = sujeita a validação; **Pendente** = requer schema de referência ou aprovação.

---

## 5.1 Resumo executivo

### O que será a baseline portátil

Um **conjunto consolidado** de DDL/DML inicial em `db/portable/migrations/` (futuro), descrevendo PostgreSQL padrão para:

- Contas, sessões e memberships (substituindo Supabase Auth).
- Tenant (`companies` + `tenant_id` nas entidades de negócio).
- Domínio de vistorias, laudos, financeiro, auditoria, B2C consulta.
- Catálogos RBAC e seeds idempotentes.
- Opcionalmente RLS com contexto de aplicação (GUC), como defesa em profundidade.

### Por que não reproduzir as 72 migrations

**Fato:** migrations acoplam `auth.users`, `auth.uid()`, `storage.objects`, roles `anon`/`authenticated`, dezenas de `SECURITY DEFINER` e triggers em `auth.users` ([`SCHEMA_INVENTORY.md`](./SCHEMA_INVENTORY.md)).

Replay literal **não** atinge arquitetura-alvo (API `/api/v1`, storage S3, sessões próprias).

### Como eliminar dependências Supabase

| Supabase | Substituição arquitetural |
|----------|---------------------------|
| Auth + JWT | Backend + sessão HttpOnly + tabelas de conta |
| PostgREST / RPC expostas | Endpoints `/api/v1` + serviços de domínio |
| Storage + policies | `FileStoragePort` + R2/S3 + metadados em PG |
| Edge Functions | Handlers no backend / workers |

### Decisões bloqueantes antes de gerar SQL

Ver §5.17 — em especial: schema de referência validado, mapeamento de identidade, RBAC unificado (`INSPECTOR` vs `VISTORIADOR`), estratégia RLS+pool, segredo HMAC de laudo, nomenclatura de buckets, MFA em produção.

### Dependência de validação do schema real

**Pendente:** políticas finais, grants, drift remoto, paridade `database.types.ts` vs banco aplicado.

---

## 5.2 Matriz de origem e destino

| Componente legado | Evidência no repositório | Problema de portabilidade | Solução proposta | Dependências | Risco | Estado |
|-------------------|-------------------------|---------------------------|------------------|--------------|-------|--------|
| `auth.users` | `profiles.id` FK (`20250623000000_initial_schema.sql`); triggers | PG puro não tem schema `auth` | Tabela `app.accounts` (proposta) + credenciais | Backend auth, migração IDs | Alto | Proposta |
| `auth.uid()` | 35+ migrations; auditoria | Identidade Supabase | GUC `app.user_id` + `current_app_user_id()` (proposta) | Pool, SET LOCAL | Alto | Proposta |
| JWT / metadados | `handle_new_user` lê `raw_app_meta_data` | Cliente/Auth controla claims | Convites/memberships só no servidor | Tabelas invitation | Alto | Proposta |
| `profiles` | Tabela central; `role`, `tenant_id` | FK auth; papel único | `tenant_memberships` + perfil display (proposta) | RBAC | Médio | Proposta |
| `companies` | Tenant entity; nome mantido | Nome vs conceito tenant | Manter `companies` como tenant ( **Decisão** README S1.0) | — | Baixo | Confirmado |
| Papéis / enums | `tenant_role`, seeds `VISTORIADOR`/`INSPECTOR` | Divergência histórica | Unificar em `INSPECTOR` + seeds idempotentes | `permissions.ts` | Médio | Pendente |
| Sessões | Supabase session JWT | Não portável | Tabela `app.sessions` + cookie opaco | SECURITY_MODEL | Alto | Proposta |
| Recuperação de senha | Supabase Auth (implícito) | — | Tokens hash + e-mail worker | send-email edge hoje | Médio | Proposta |
| Convites | `tenant_invitations`, `invite-user` Edge | Service role | API admin + e-mail | onboard flow | Médio | Proposta |
| Cadastro vistoriador | `inspector-signup`, `inspector_registrations` | Edge + auth | API pública + fila aprovação | Platform admin | Médio | Proposta |
| RLS | ~136 policies (est.) | `auth.uid()` | RLS + GUC ou RLS simplificada + API forte | D-RLS | Alto | Proposta |
| `SECURITY DEFINER` | 40+ migrations | Superfície ampla | Reduzir; revisar cada uma | Auditoria funções | Alto | Proposta |
| `storage.objects` | Migrations storage_* | Não existe em PG SaaS | Storage S3 + autorização API | FileStoragePort | Alto | Proposta |
| `storage.buckets` | INSERT buckets SQL | Idem | Config R2 + metadados | Migração paths | Alto | Proposta |
| Fotos vistoria | `inspection-photos`, paths canônicos | Policies storage | Bucket privado + path `tenants/{tid}/inspections/{iid}/...` | photo-service | Médio | Proposta |
| Company assets | `company-assets` | Idem | Privado; SUPER_ADMIN write | company-service | Médio | Proposta |
| Laudos PDF | `inspection-reports` / `reports` (**conflito**) | Fase G server-only | Bucket privado; SEAL só backend | PREPARE/SEAL | Crítico | Pendente nome |
| Avatares | `avatars` bucket | PII | Privado; TTL URL curto | user-service | Baixo | Proposta |
| Auditoria | `audit_logs`, `record_audit_event` | RPC + triggers | API interna + triggers opcionais | redact PII | Médio | Proposta |
| RPCs | 11 chamadas `db.rpc` | PostgREST | Endpoints API | OpenAPI evoluir | Médio | Proposta |
| Edge Functions | 9 funções em `supabase/functions/` | Deno + service role | Backend routes/workers | §5.14 | Alto | Proposta |
| E-mail | `send-email` Edge | Supabase | SMTP/ESP no worker | secrets | Médio | Proposta |
| `pgcrypto` | `CREATE EXTENSION` inicial | Portável | Manter | — | Baixo | Confirmado |
| `pg_cron` | `20260813200000_schedule_*` | Hosting | Worker cron externo | consumer lifecycle | Baixo | Proposta |
| Seeds | `seed.sql`, `rbac_seed` | Papéis divergentes | Seed único portátil | §5.13 | Médio | Proposta |
| Validação pública laudo | `validate-report`, `validate_report` | Edge + RPC | `GET` público rate-limited | OpenAPI tag public | Médio | Proposta |
| Fluxo B2B | Tenant members, inspections | — | API + RBAC | — | — | Confirmado domínio |
| Fluxo B2C | `consumer_*` tables | Consumer auth Supabase | Contas CUSTOMER separadas | consulta RPCs | Médio | Proposta |

---

## 5.3 Modelo de identidade e autenticação

### Fatos no código

- `PrincipalType` e `UserRole` em `src/core/rbac/roles.ts`: separação **tipo de principal** vs **papel no tenant**.
- Papéis ativos na UI: `SUPER_ADMIN`, `INSPECTOR`; futuros reservados em `FutureUserRole`.
- Status de conta: `UserStatus` (`ACTIVE`, `INACTIVE`, `SUSPENDED`) alinhado a colunas em `profiles` (migrations).

### Proposta: separar conceitos

| Conceito | Responsabilidade |
|----------|------------------|
| **Account** (`app.accounts` — nome proposto) | Identidade global: e-mail, hash senha, estado, MFA |
| **Membership** (`tenant_memberships` proposta) | Vínculo account ↔ `companies.id`, papel no tenant, `joined_at`, revogado |
| **Consumer profile** | B2C: extensão 1:1 para `CUSTOMER` |
| **Platform admin** | `platform_admins` (fato: migration foundation) |
| **Pending inspector** | `inspector_registrations` + `PENDING_INSPECTOR` |

### Multi-tenant por usuário

**Fato:** `profiles` hoje modela **um** `tenant_id` por usuário.  
**Fato:** tabelas `company_team_members`, `tenant_invitations` (SaaS foundation) sugerem **multi-membership futura**.  
**Proposta:** baseline já incluir `tenant_memberships` com tenant ativo na sessão; não assumir mono-tenant permanente.

### Alternativas

| Abordagem | Prós | Contras |
|-----------|------|---------|
| A) Membership explícita | Escalável, convites claros | Migração de `profiles` |
| B) Manter só `profiles.tenant_id` | Simples | Dificulta multi-empresa |

**Recomendação:** A para baseline nova; migrar `profiles` → membership + perfil.

### Anti auto-atribuição de papel/tenant

- Nenhum endpoint aceita `role` ou `tenant_id` arbitrário sem checagem contra membership persistida.
- Triggers legados `prevent_profile_self_escalation` → constraints + API (fato: migrations).
- Convites: token assinado, tenant e role fixados no registro do convite.

### Fluxos (proposta)

| Fluxo | Comportamento |
|-------|----------------|
| Convite | Admin cria invitation → e-mail → aceite cria membership |
| Signup inspector | Registro público → `PENDING_INSPECTOR` → aprovação platform |
| Consumer signup | Conta `CUSTOMER` separada; sem tenant B2B |
| E-mail verification | Token uso único |
| Password reset | Token uso único; invalida sessões (proposta) |
| MFA TOTP | **Fato:** obrigatório para privilegiados (`mfa.ts`, guards); **Pendente** implementação fora Supabase |

---

## 5.4 Senhas, sessões e tokens

**Proposta configurável** (não valores existentes):

| Parâmetro | Sugestão |
|-----------|----------|
| Hash senha | Argon2id (preferido) ou bcrypt cost ≥ 12 |
| Cookie sessão | `HttpOnly`, `Secure` (prod), `SameSite=Lax` |
| TTL sessão absoluta | 7–14 dias |
| Inatividade | 30–120 min (refresh sliding opcional) |
| Rotação | Nova sessão após login e após elevação MFA |
| CSRF | Token double-submit ou SameSite + métodos seguros para mutações |
| Recovery token | 32+ bytes aleatórios; TTL 15–60 min; hash SHA-256 armazenado |
| Rate limit login | Por IP + por e-mail (bucket DB ou Redis — proposta) |
| Enumeração | Mensagens genéricas (“credenciais inválidas”) |

Armazenar em sessão: `session_id`, `account_id`, `principal_type`, `active_tenant_id` (opcional), `mfa_verified_at`.

---

## 5.5 Multi-tenancy e autorização

### Definições

- **Tenant:** registro em `public.companies` (**Fato** naming).
- **Escopo:** toda linha de negócio carrega `tenant_id` (pós-rename migration).

### Papéis e escopo (fato + proposta)

| Papel | Escopo |
|-------|--------|
| `SUPER_ADMIN` | Tenant inteiro; permissões `*.all` |
| `INSPECTOR` | Próprias vistorias (`inspector_id` / `created_by`) salvo permissão ampla |
| `PLATFORM_ADMIN` | Cross-tenant administrativo; sem tenant ou com contexto explícito |
| `CUSTOMER` | Apenas `consumer_*` próprios |
| Pendente aprovação | Leitura mínima; sem dados de tenant B2B |

### IDOR / BOLA

- Resolver recurso por ID **e** validar `tenant_id` / membership / `inspector_id`.
- FKs compostas candidatas: `(tenant_id, id)` em filhos de inspeção (proposta — validar cardinalidade).

### RLS com GUC (proposta)

1. Backend autentica sessão → abre transação → `SET LOCAL app.user_id = …`, `SET LOCAL app.tenant_id = …`.
2. Cliente PostgreSQL não recebe credencial com permissão de `SET` arbitrário em GUCs de aplicação.
3. `SET LOCAL` limita ao escopo da transação.
4. Pool: session mode ou reset garantido; testes de concorrência obrigatórios (ver [`SECURITY_MODEL.md`](./SECURITY_MODEL.md)).
5. Runtime sem `BYPASSRLS`.

**Pendente:** decisão D-RLS se RLS será mandatória na v1 portátil ou fase 2.

---

## 5.6 Modelo de RBAC

### Divergências (fato)

| Fonte | Papéis |
|-------|--------|
| Migration inicial | `VISTORIADOR` |
| `seed.sql` / enum | `INSPECTOR` |
| `permissions.ts` | `SUPER_ADMIN`, `INSPECTOR` |
| `roles` CHECK legado | `VISTORIADOR` → evoluído em migrations posteriores |

**Proposta:** código canônico = `INSPECTOR`; baseline seeds só `INSPECTOR`; migração renomeia legado.

### Matriz conceitual de permissões

| Perfil | Capacidades principais | Limites |
|--------|------------------------|---------|
| Platform admin | Onboard empresa, aprovar inspector, suporte | Auditado; MFA |
| SUPER_ADMIN (tenant) | Tudo no tenant per `permissions.ts` | Um tenant por sessão ativa |
| Gestor (futuro) | Leitura ampla, equipes | Sem `financial.manage` até implementado |
| INSPECTOR | CRUD own inspections, laudo, consulta own | Sem `users.manage`, sem read.all |
| CUSTOMER | `consulta.*` own | Sem acesso B2B |
| Pendente | Completar cadastro | Sem tenant até aprovação |

**Fato:** matriz detalhada em `src/core/rbac/permissions.ts` — baseline deve seedar `permissions` + `role_permissions` compatíveis.

Autorização **global** (platform) vs **tenant** (membership) — nunca misturar sem `principal_type` explícito.

---

## 5.7 Inventário lógico das entidades

Grupos consolidados (nomes **fato** = existem no inventário S1.1). Campos novos = **proposta**.

### Identidade e autenticação

| Entidade | Responsabilidade | Tenant | LGPD | Supabase dep. | Pendências |
|----------|------------------|--------|------|---------------|------------|
| `profiles` | Perfil B2B ligado a user | Sim | Alta | `auth.users` FK | Migrar para membership |
| `consumer_profiles` | B2C | Não | Alta | Auth | Conta própria |
| `platform_admins` | Admin SaaS | Não | Média | Auth | — |
| `inspector_registrations` | Fila cadastro | Não | Alta | Edge | API |
| `private.inspector_signup_intents` | Intent HMAC | Não | Alta | private schema | Backend worker |
| `app.accounts` (proposta) | Credenciais | Não | Alta | — | Schema novo |

### Empresas e membros

| Entidade | Responsabilidade |
|----------|------------------|
| `companies` | Tenant, dados cadastrais laudo |
| `settings` | Tema, rodapé legal, identidade impressa |
| `tenant_invitations` | Convites |
| `company_*` SaaS | Subscriptions, teams, branches (muito reservado) |

### Vistorias e ordens

| Entidade | Responsabilidade |
|----------|------------------|
| `inspections` | Agregado principal; `inspector_id`, status, draft |
| `inspection_orders` | Pedidos vinculados a serviços |
| `platform_services` | Catálogo serviços plataforma |
| `inspection_types` | Tipos/preços tenant |

### Checklist, fotos, laudos

| Entidade | Responsabilidade |
|----------|------------------|
| `inspection_checklists`, `inspection_paint_items`, `inspection_comments` | Detalhes |
| `inspection_photos` | Metadados + `storage_path` |
| `inspection_reports` | Versão, hash, código verificação |
| `photo_sections`, `photo_categories` | Catálogo fotos |

### Financeiro, auditoria, B2C

| Entidade | Responsabilidade |
|----------|------------------|
| `financial_entries` | Lançamentos |
| `audit_logs` | Trilha |
| `consumer_consultas`, `consumer_credit_balances` | Torres Consulta |
| `notifications` | Notificações in-app |

### Configuração / legado

| Entidade | Responsabilidade |
|----------|------------------|
| `legacy_storage_path_map` | Migração paths storage |
| `roles`, `permissions`, `role_permissions` | RBAC DB |

---

## 5.8 Integridade referencial e isolamento

**Princípios propostos:**

- PKs UUID v4/v7 (decisão pendente D-UUID).
- FKs: filhos de `inspections` incluem `tenant_id` redundante para FK composta `(tenant_id, inspection_id)` onde custo justificado.
- Unicidade: `(tenant_id, inspection_number)` (**fato** inicial schema).
- Soft delete: `deleted_at` (**fato**); triggers `soft_delete_row`.
- Auditoria: append-only; sem update destrutivo em logs.
- Concorrência laudo: lock otimista por versão / `409` na API.
- Idempotência: SEAL com mesmo token rejeitado ou no-op documentado (**confirmar** create-report).
- Órfãos: job limpa storage sem linha PG e vice-versa (compensação).

Índices: **candidatos** apenas — `tenant_id`, `(tenant_id, inspector_id)`, `(tenant_id, inspection_date)` — validar com queries reais na fase SQL.

---

## 5.9 Abstração de armazenamento

**Fato:** `FileStoragePort` (`src/core/integrations/ports/file-storage.ts`) — sem URL pública; signed URLs.

**Fato:** constantes em `src/infra/storage/buckets.ts`.

| Grupo legado | Constante código | Migration bucket | Proposta destino |
|--------------|------------------|------------------|------------------|
| Fotos | `inspection-photos` | `inspection-photos` | Privado; path canônico por inspeção |
| Assets empresa | `company-assets` | `company-assets` | Privado; SUPER_ADMIN write |
| Laudos | `reports` | `inspection-reports` (SQL) | **Pendente** unificar nome; privado |
| Avatares | `avatars` | `avatars` | Privado |

Por grupo:

- **Autorização:** API valida permissão antes de upload/assinatura.
- **MIME/tamanho:** limites das migrations (ex. 50MB fotos) como referência.
- **Verificação conteúdo:** magic bytes no backend (proposta); não confiar no Content-Type do browser.
- **Upload interrompido:** lifecycle multipart + garbage collection.
- **LGPD:** exclusão coordenada PG + objeto.

R2 preferencial; contrato S3 genérico.

---

## 5.10 Laudos: PREPARE → PDF → SEAL

### Fluxo atual (**fato** código)

1. **PREPARE:** `invokeCreateReport({ inspectionId })` → `verificationCode`, `contentDigest`, `issueToken`, `validationUrl` (`pdf-service.ts` ~518–527).
2. **PDF:** gerado no cliente com marcadores (`src/shared/lib/pdf-binding-markers.ts`, espelho Edge).
3. **SEAL:** segundo `invokeCreateReport` com `pdfBase64`, `issueToken`, `verificationCode`, `contentDigest` → `integrityHash`, `storagePath`.

### Token (**fato** + risco)

- Payload: `inspectionId`, `tenantId`, `verificationCode`, `contentDigest`, `nextVersion`, `expMs` (`report-issue-token.ts`).
- TTL **20 min** (`ISSUE_TTL_MS`).
- Assinatura HMAC usa **`SUPABASE_SERVICE_ROLE_KEY`** hoje — **Proposta:** `LAUDO_ISSUE_HMAC` dedicado (mencionado em planejamento S0.9).

### Requisitos preservados (proposta)

- Cliente não INSERT em `inspection_reports` / bucket oficial (Fase G SQL).
- Binding digest + tenant + version; testes adversariais em `tests/unit/supabase/laudo-seal-security.test.ts`.
- Concorrência: `409` se versão divergente.
- Transação PG + upload: commit após upload bem-sucedido ou compensação delete objeto.
- Validação pública: rate limit; resposta mínima.

**Pendente:** idempotência exata do SEAL no `create-report/index.ts` (leitura completa não feita nesta fase — marcar).

---

## 5.11 Auditoria e LGPD

- Registrar ações sensíveis (emissão laudo, anonimização, admin platform).
- `redact_audit_jsonb` (**fato** migration Fase C) — replicar política no backend.
- `anonymize_user_account` RPC (**fato** `lgpd-service.ts`) — endpoint restrito; avaliar retenção laudos (**validação jurídica pendente**).
- Não logar senhas, cookies, tokens, secrets.
- Endpoints públicos: minimizar PII.

---

## 5.12 Funções PostgreSQL e extensões

**Estratégia:**

| Tipo | Ação proposta |
|------|----------------|
| Dashboard/search RPCs | Mover para repositórios no backend |
| `can_access_*` | Manter só se RLS adotada; senão remover |
| `handle_new_user` | **Eliminar** — lógica no backend |
| `validate_report` | Pode permanecer SQL ou API — avaliar |
| `pgcrypto` | Manter `gen_random_bytes`, `digest` |
| `hmac` documento | `pgcrypto` sem schema `extensions` |
| `pg_cron` | Worker externo |

Cada função remanescente: owner, `search_path` fixo, `REVOKE PUBLIC`, documentação de tenant check.

---

## 5.13 Seeds e dados iniciais

**Fontes legado:** `supabase/seed.sql`, `20250623130100_rbac_seed.sql`, demo seed.

**Princípios propostos:**

- Um arquivo seed portátil idempotente (`ON CONFLICT`).
- Papéis/permissões alinhados a `permissions.ts`.
- Ambientes: dev pode ter tenant demo; produção sem senhas embutidas.
- Primeiro platform admin: bootstrap CLI ou secret one-time (proposta).
- Sem PII real em fixtures.

---

## 5.14 RPCs e Edge Functions

### RPCs (**fato** chamadores)

| RPC | Chamador | Destino proposto |
|-----|----------|------------------|
| `search_inspections` | `inspection-service.ts` | `GET /api/v1/inspections?...` |
| `cleanup_expired_inspection_drafts` | `draft-service.ts` | Worker cron |
| `get_financial_summary`, `get_dashboard_stats`, `get_monthly_inspections`, `get_inspections_by_brand` | `queries.ts` | Endpoints dashboard |
| `strip_own_auth_document_metadata` | `supabase-auth-adapter.ts` | Remover com auth próprio |
| `request_consumer_consulta` | `consumer-consulta-repository.ts` | `POST /api/v1/consumer/consultas` |
| `request_consumer_account_deletion`, `reactivate_consumer_account` | `consumer-account-service.ts` | Endpoints consumer account |
| `record_audit_event` | `audit-service.ts` | Interno / `POST /audit` |
| `anonymize_user_account` | `lgpd-service.ts` | Admin API + worker |

### Edge Functions (**fato** `supabase/functions/`)

| Função | Chamador | Destino | Auth |
|--------|----------|---------|------|
| `create-report` | `create-report-client.ts` | `POST .../official-report/prepare` + `.../seal` | Sessão + permissão |
| `generate-pdf` | `pdf-service.ts` | Incorporar ou manter worker PDF | Sessão |
| `validate-report` | `inspection-service.ts` | `GET` público validação | Rate limit |
| `inspector-signup` | `supabase-auth-adapter.ts` | `POST /auth/inspector/signup` | Público |
| `onboard-company` | `platform-company-service.ts` | `POST /platform/companies` | Platform admin |
| `invite-user` | `admin-users-service.ts` | `POST /tenant/users/invite` | `users.manage` |
| `inspector-registrations` | `platform-inspector-registration-service.ts` | `POST /platform/inspector-registrations` | Platform admin |
| `send-email` | (interno) | Serviço e-mail | — |
| `compress-image` | Legado | **Remoção** — **fato:** retorna mensagem para usar client-side (`compress-image/index.ts`) |

Critérios de aceitação por endpoint: autorização, idempotência onde aplicável, testes de contrato migrados dos `tests/integration/fase-*`.

---

## 5.15 Plano de testes (futura implementação)

Cenários adversariais (não apenas nomes):

1. **Tenant A** tenta UUID de inspeção de **Tenant B** → 404/403 uniforme.
2. **INSPECTOR** lista inspeções → só próprias; admin vê todas.
3. **CUSTOMER** acessa `consulta` alheia → negado.
4. Body com `tenant_id` falso em POST inspeção → ignorado; usa sessão.
5. **SEAL** com digest alterado → rejeição (casos em `laudo-seal-security.test.ts`).
6. Token expirado após 20 min → rejeição.
7. Duas SEAL concorrentes mesma versão → uma ganha, outra `409`.
8. Upload foto sem permissão → sem URL assinada.
9. URL assinada expirada → 403 no storage.
10. Sessão revogada → cookie inválido imediato.
11. Recovery token reutilizado → falha.
12. Pool: 100 requests paralelos dois tenants → sem vazamento (teste carga).
13. Seed rodado 2x → sem duplicata permissões.
14. Baseline em PG limpo sem extensões Supabase → sucesso.
15. pgTAP adaptado de `supabase/tests/tenant_isolation.test.sql`.

---

## 5.16 Critérios de entrada e saída (fase SQL futura)

### Entrada (go/no-go)

- [ ] Schema de referência documentado e diff com inventário
- [ ] Versão PostgreSQL alvo (ex. 15+) e extensões (`pgcrypto` only mínimo)
- [ ] D-RLS, D-ID, D-RBAC, D-LAUDO-HMAC, D-BUCKET-NAMES resolvidos
- [ ] Mapa RPC/Edge → API aprovado
- [ ] Estratégia seeds e roles PG (`app_runtime` / `app_migrator`)

### Saída (baseline aprovada)

- [ ] Migrations portáteis aplicam em PG vazio
- [ ] Testes §5.15 verdes
- [ ] Nenhuma dependência obrigatória Supabase no caminho documentado
- [ ] SECURITY_MODEL controles comprovados

Inspeção remota do schema: **fase separada autorizada** (ver [`MIGRATION_STRATEGY.md`](./MIGRATION_STRATEGY.md)).

---

## 5.17 Decisões pendentes

| ID | Decisão | Alternativas | Recomendação | Impacto | Risco se adiar | Evidência | Aprovador | Estado | Classificação |
|----|---------|------------|--------------|---------|----------------|-----------|-----------|--------|---------------|
| D-REF | Schema de referência | Dump staging / local reset | Fase autorizada read-only | Alta | Bloqueia SQL | migration list | Owner | Pendente | **Bloqueante** |
| D-RLS | RLS na v1 | Só API / API+RLS | API+RLS com GUC | Segurança | Médio | SCHEMA_INVENTORY | Arquiteto | Pendente | **Bloqueante** |
| D-ID | Modelo accounts/memberships | Só profiles | Membership table | Migração | Alto | roles.ts | Owner | Pendente | **Bloqueante** |
| D-ID-MAP | Preservar UUID auth.users | Novos UUIDs | Preservar para FK | Migração dados | Alto | profiles FK | Owner | Pendente | Importante |
| D-RBAC | Nome papel | VISTORIADOR / INSPECTOR | INSPECTOR only | Seeds | Médio | permissions.ts | Owner | Pendente | **Bloqueante** |
| D-LAUDO-HMAC | Segredo emissão | Service role / dedicado | `LAUDO_ISSUE_HMAC` | Crítico | Crítico | report-issue-token.ts | Security | Pendente | **Bloqueante** |
| D-BUCKET | Nome bucket laudos | reports / inspection-reports | Alinhar código+migration | Storage | Médio | buckets.ts vs SQL | Eng | Pendente | Importante |
| D-MFA | MFA produção | Próprio / IdP | IdP ou TOTP próprio | Privilegiados | Alto | mfa.ts | Owner | Pendente | Importante |
| D-MULTI | Multi-tenant por user | Mono / multi | Multi membership | UX | Baixo | company_team_* | Produto | Pendente | Durante impl. |
| D-CRON | Lifecycle consumer | pg_cron / worker | Worker | Ops | Baixo | migration cron | Eng | Pendente | Durante impl. |
| D-DATA | Migrar dados legado | Greenfield / migração | Decisão negócio | Projeto | Alto | — | Owner | Pendente | Importante |

---

*Fase S1.2 — especificação. Nenhum SQL executável incluído.*
