# Modelo de segurança — arquitetura portátil (S1.2)

**Status:** especificação proposta. **Não** descreve um sistema implantado ou auditado.

Documento complementar a [`BASELINE_SPEC.md`](./BASELINE_SPEC.md) e [`MIGRATION_STRATEGY.md`](./MIGRATION_STRATEGY.md). Inventário estático legado: [`SCHEMA_INVENTORY.md`](./SCHEMA_INVENTORY.md).

---

## 1. Fronteiras de confiança (diagrama textual)

```
                    ┌─────────────────────────────────────────┐
                    │           Internet / usuários            │
                    │  (navegador, apps — NÃO confiáveis)      │
                    └───────────────────┬─────────────────────┘
                                        │ HTTPS
                    ┌───────────────────▼─────────────────────┐
                    │  CDN / WAF (opcional, proposto)          │
                    └───────────────────┬─────────────────────┘
                                        │
┌───────────────────────────────────────▼───────────────────────────────────────┐
│  Frontend React (Torres Vistorias / Torres Consulta)                           │
│  Confia apenas em: cookies HttpOnly de sessão, respostas JSON da API         │
│  NÃO confia em: tenant_id/role no localStorage, JWT Supabase em produção     │
└───────────────────────────────────────┬───────────────────────────────────────┘
                                        │ /api/v1 + cookies
┌───────────────────────────────────────▼───────────────────────────────────────┐
│  Backend API (confiável se bem implementado)                                   │
│  - Autentica sessão, autoriza por permissão, resolve tenant do servidor        │
│  - Emite URLs assinadas de storage; nunca expõe credenciais S3/R2              │
│  - PREPARE/SEAL laudos; segredos HMAC dedicados                                │
└───────┬─────────────────────────────┬──────────────────────────┬──────────────┘
        │ role app_runtime            │ credenciais storage      │ workers
        ▼                             ▼                          ▼
┌───────────────┐              ┌──────────────┐           ┌─────────────┐
│ PostgreSQL    │              │ S3-compat    │           │ Scheduler   │
│ (RLS opcional)│              │ (ex. R2)     │           │ (ex-cron)   │
└───────────────┘              └──────────────┘           └─────────────┘

NÃO confiáveis / legado (staging apenas):
  Supabase Auth, PostgREST, storage.objects policies, Edge Functions como fronteira
```

---

## 2. Autenticação e identidade

| Elemento | Confiança | Notas |
|----------|-----------|--------|
| Cookie de sessão `torres_session` (nome proposto, ver `openapi/openapi.yaml`) | Emitido só pelo backend após credenciais/MFA | HttpOnly; valor opaco; mapeia a registro em tabela de sessões |
| Senha | Nunca persistida em claro | Hash Argon2id (proposta) ou bcrypt |
| Token de recuperação / verificação de e-mail | Uso único, TTL curto | Apenas hash armazenado |
| JWT Supabase | **Legado staging** | Não é fronteira de produção |
| Metadados `app_metadata` / `user_metadata` | **Não confiáveis** | Hoje usados em `handle_new_user` (migrations); produção deve ignorar metadados do cliente |

**Estabelecimento de identidade:** cada requisição autenticada carrega `principal_id`, `principal_type` (ver `src/core/rbac/roles.ts`: `PLATFORM_ADMIN`, `TENANT_MEMBER`, `CUSTOMER`, `PENDING_INSPECTOR`) e, quando aplicável, `tenant_id` + `tenant_role` derivados **do servidor**, não do body.

---

## 3. Autorização no backend (fonte primária)

- Decisões por **permissão** (`inspections.read.all`), não por string de papel solta — alinhado a `src/core/rbac/permissions.ts`.
- Toda mutação de negócio: `authorize(permission)` + `resolveTenantContext()` + checagem de escopo (ex.: `canViewInspection` em `permissions.ts` espelha RLS de inspeções).
- Operações privilegiadas (platform admin, LGPD, emissão de laudo, convites): rotas dedicadas, rate limit, auditoria.

**Anti-escalação:** campos `role`, `tenant_id`, `is_platform_admin` nunca aceitos do cliente sem validação contra membership persistida.

---

## 4. Tenant context

| Camada | Responsabilidade |
|--------|------------------|
| API | Resolve tenant ativo da sessão ou do recurso pai (inspeção → tenant) |
| Domínio | Rejeita operações quando `resource.tenant_id !== session.tenant_id` |
| PostgreSQL (opcional) | GUCs `app.user_id`, `app.tenant_id`, `app.principal_type` setadas com `SET LOCAL` no início da transação |

Cliente **não** pode executar `SET` de GUCs: conexão usa role sem privilégio de bypass; apenas o pool interno do backend usa credencial que pode setar contexto (proposta).

---

## 5. RLS (defesa em profundidade — proposta)

**Estado legado (fato):** RLS extensivo com `auth.uid()` — ver `SCHEMA_INVENTORY.md`.

**Proposta portátil:**

- Manter RLS onde o runtime conecta com role limitada (`app_runtime`).
- Políticas chamam `current_app_user_id()` / `current_app_tenant_id()` lidos de GUC.
- Funções `SECURITY DEFINER` reduzidas; preferir lógica no backend quando possível.

**Riscos de GUC + pool (obrigatório mitigar):**

| Risco | Mitigação proposta |
|-------|-------------------|
| Transaction pooling (PgBouncer) reutiliza conexão sem limpar GUC | Modo session pooling para transações com RLS **ou** `SET LOCAL` apenas dentro de transação explícita + `RESET ALL` no release |
| Vazamento entre requests | Uma transação por request; nunca worker compartilhado sem reset |
| Bypass com superuser | Runtime nunca usa superuser; migrator só em deploy |
| Cliente define GUC | Role sem `SET` em GUCs de app; apenas função security definer interna do backend (evitar) |

RLS **não** substitui autorização na API.

---

## 6. Papéis e grants de banco (proposta, sem SQL)

| Role PostgreSQL | Uso | Privilégios |
|-----------------|-----|-------------|
| `app_migrator` | CI/deploy migrations | DDL + seeds controlados; não usado em runtime |
| `app_runtime` | API e workers | DML em `public` conforme RLS; sem DDL; sem `BYPASSRLS` |
| `app_readonly` | Relatórios/analytics (opcional) | SELECT restrito ou views |
| `app_maintenance` | Jobs (limpeza, cron substituto) | Funções/procedures específicas |

Revogar `EXECUTE` em funções sensíveis de `PUBLIC`, `anon`, `authenticated` (padrão legado em `20250623110000_revoke_function_execute.sql`).

Schema `private`: **sem** grant para `app_runtime`; acesso só via backend com credencial de worker dedicada (proposta) ou lógica movida para aplicação.

---

## 7. Runtime vs migrator

- **Migrator:** aplica baseline squash, seeds de catálogo, cria roles/grants.
- **Runtime:** credencial distinta, rotação independente, princípio do menor privilégio.
- Segredos de laudo (`LAUDO_ISSUE_HMAC`), pepper de documento, chaves R2: **somente** backend/worker, nunca frontend.

---

## 8. Escalada de privilégios — controles

- Triggers legados `prevent_profile_self_escalation`, `prevent_consumer_profile_self_escalation` (migrations) → equivalente em API + constraints.
- Platform admin em tabela `platform_admins` separada (`20260805122000_platform_admin_foundation.sql`).
- MFA TOTP para papéis privilegiados (**fato:** `src/core/auth/mfa.ts`, `require-privileged-mfa.tsx`) — hoje via Supabase MFA; produção precisa implementação própria ou IdP (decisão pendente D-MFA).

---

## 9. Arquivos e URLs assinadas

Contrato de domínio: `src/core/integrations/ports/file-storage.ts` — upload, remove, `getSignedUrl` / `getSignedUrls`; **sem URL pública permanente** para PII.

Autorização antes de assinar: backend valida tenant + permissão + vínculo com inspeção/usuário.

---

## 10. Proteção de laudos

| Controle | Evidência atual | Alvo portátil |
|----------|-----------------|---------------|
| PREPARE + SEAL em duas etapas | `pdf-service.ts` `registerProfessionalLaudo` | Endpoint API equivalente |
| Token HMAC com TTL ~20 min | `report-issue-token.ts` `ISSUE_TTL_MS` | Segredo dedicado `LAUDO_ISSUE_HMAC` (proposta; hoje usa `SUPABASE_SERVICE_ROLE_KEY` — **risco**) |
| Binding digest + verificationCode + tenant + version | Testes `laudo-seal-security.test.ts` | Preservar |
| Cliente não grava laudo oficial | Fase G migrations + create-report | API só com sessão + permissão |
| Validação pública | Edge `validate-report` + RPC `validate_report` | Endpoint público com rate limit |

---

## 11. Gestão de segredos

- Variáveis de ambiente no backend (KMS/secret manager em produção).
- Rotação documentada para HMAC de laudo e pepper de documento (`private.inspector_document_pepper`).
- Proibir log de cookies, tokens, senhas, PDFs completos em auditoria (`redact_audit_jsonb` — fato em migrations Fase C).

---

## 12. Auditoria e redaction

- `record_audit_event` RPC (frontend `audit-service.ts`) → endpoint interno.
- Campos: quem, tenant, entidade, ação, resultado; sem PII desnecessária.
- Retenção: decisão jurídica pendente para laudos e logs.

---

## 13. Modelo de ameaças (resumo)

| ID | Ameaça | Superfície |
|----|--------|------------|
| T1 | Acesso cross-tenant | API, SQL, storage paths |
| T2 | IDOR em inspeção/foto/laudo | IDs UUID previsíveis |
| T3 | Forja de laudo ou token SEAL | create-report |
| T4 | Escalação de papel | profiles.role, metadata |
| T5 | Vazamento via URL assinada longa | storage |
| T6 | Contexto PG residual | connection pool |
| T7 | Enumeração de contas | login/recuperação |
| T8 | Abuso consulta B2C | rate limit buckets |

---

## 14. Cenários adversariais e defesas

| Adversário | Ataque | Defesa proposta |
|------------|--------|-----------------|
| Membro tenant A | `GET /inspections/{id}` de tenant B | Autorização + tenant do recurso; RLS opcional |
| INSPECTOR | Ler vistoria de outro inspector | `inspections.read.own` + `inspector_id === user` |
| CUSTOMER | Ver consulta de outro | Políticas consumer + API |
| Usuário autenticado | PATCH `role: SUPER_ADMIN` | Sem update direto; membership server-side |
| Cliente | `tenant_id` no JSON | Ignorar; derivar da sessão ou FK pai |
| Cliente | Chamar endpoint SEAL sem PREPARE | Token HMAC + expiração + binding |
| Atacante | Reutilizar `issueToken` | Uso único / fingerprint persistido (confirmar em create-report — pendente leitura completa) |
| Atacante | Adivinhar path S3 | Paths opacos + assinatura curta |
| Atacante | Explorar pool GUC | SET LOCAL + reset; testes de concorrência |
| Platform operator | Excesso de privilégio | MFA + auditoria + RBAC fino |

---

## 15. Riscos residuais

- Consistência eventual entre PG e objeto storage (sem 2PC).
- Divergência código ↔ schema remoto não validado.
- MFA ainda acoplado ao Supabase no código atual.
- HMAC de laudo atrelado à service role key (deve mudar antes de produção).

---

## 16. Controles a comprovar em testes

Ver seção 5.15 de [`BASELINE_SPEC.md`](./BASELINE_SPEC.md): isolamento tenant, SEAL, pool, signed URL TTL, LGPD, ausência de grants `anon`/`authenticated` na baseline portátil.

---

*Fase S1.2 — documentação apenas.*
