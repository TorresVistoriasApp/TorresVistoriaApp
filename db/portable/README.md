# PostgreSQL portátil — estratégia de portabilidade (Torres Vistorias)

Este diretório abrigará o **histórico de schema independente** da produção futura (API própria + PostgreSQL padrão + armazenamento S3-compatível).

**Status (Fase S1.0):** documentação de estratégia apenas. **Não há baseline SQL, migrations aplicáveis nem schema portátil pronto nesta pasta.**

## Relação com `supabase/migrations/`

| Trilha | Uso | Regra |
|--------|-----|--------|
| `supabase/migrations/` (72 arquivos) | Histórico legado do ambiente **Supabase** (staging e testes durante a transição) | **Não reescrever** nem substituir nesta fase de preparação |
| `db/portable/migrations/` (futuro) | Histórico **independente** para produção | Será criado em fase posterior, após baseline validada |

As duas trilhas coexistem de propósito: staging continua aplicando o legado Supabase; produção evolui pelo schema portátil sem acoplar `auth.users`, PostgREST ou `storage.objects` do Supabase.

## Baseline portátil (futuro — não gerada na S1.0)

A baseline inicial deverá ser produzida por **análise comparativa do schema efetivo**, não apenas pela leitura linear dos arquivos SQL legados. A leitura das migrations **não comprova** paridade completa com o que o aplicativo e as Edge Functions esperam em runtime.

A baseline deverá cobrir, no mínimo:

- Tabelas, colunas, tipos e enums em `public` e schemas de apoio (ex.: `private` para peppers e dados sensíveis).
- Constraints, índices, triggers e funções de negócio.
- Políticas de acesso (RLS) e **grants** para roles de aplicação.
- Dados de referência necessários (papéis, permissões, catálogos), alinhados ao RBAC do produto.

**Validação obrigatória antes de uso real:** aplicar a trilha portátil em um **PostgreSQL vazio** (local/CI), executar testes de integridade (constraints, triggers, políticas) e suites de isolamento multi-tenant adaptadas.

## Substituições em relação ao Supabase

Referências que aparecem no legado e precisarão de equivalentes **PostgreSQL padrão**:

| Legado (Supabase) | Direção portátil (planejada) |
|-------------------|------------------------------|
| `auth.users` | Tabela de contas/sessões da aplicação (ex.: `app.accounts`) |
| `auth.uid()` em policies/RPCs | Função `current_app_user_id()` lendo GUC `SET LOCAL` na transação |
| Roles `anon` / `authenticated` | Roles `app_runtime`, `app_migrator` (nomes a confirmar) |
| `storage.objects` + buckets | Metadados em tabelas + objetos em storage S3-compatível (`FileStoragePort`) |
| Extensões em schema `extensions` | `pgcrypto` e demais extensões em schema padrão ou documentado |
| `pg_cron` | Jobs agendados externos (scheduler/worker), quando necessário |
| Edge Functions privilegiadas | Endpoints e workers do backend próprio |

Não se deve assumir que o schema já é portátil até que a baseline e os testes em PG vazio sejam concluídos.

## Modelo de dados e requisitos transversais

O schema portátil deve suportar explicitamente:

- **Multi-tenant:** `tenant_id` em entidades de negócio; isolamento na API e, em profundidade, RLS com contexto de requisição.
- **RBAC:** papéis de tenant (`SUPER_ADMIN`, `INSPECTOR`, …), `platform_admin` fora do tenant, consumidor B2C separado — alinhado a `src/core/rbac/`.
- **Sessões próprias:** sem Supabase Auth na produção; identidade não vem do JWT Supabase no cliente.
- **Auditoria:** eventos e trilhas compatíveis com o módulo de auditoria existente.
- **LGPD:** fluxos de anonimização/exclusão sem depender de RPCs expostas ao browser.

## Armazenamento de arquivos

Arquivos (fotos, laudos PDF, avatars, assets de empresa) **não** residem no PostgreSQL. O backend usará um adaptador compatível com S3 (ex.: Cloudflare R2), conforme a porta `src/core/integrations/ports/file-storage.ts`. Credenciais de storage **não** são expostas ao frontend.

## Laudos oficiais

A emissão oficial (PREPARE → PDF → SEAL → validação pública) permanece **controlada pelo servidor** na arquitetura-alvo. O contrato HTTP planejado está descrito em `openapi/openapi.yaml` (esqueleto); a implementação é fase posterior.

## Próximas fases (referência — não executar aqui)

1. Definir baseline SQL em `db/portable/migrations/` (squash ou sequência inicial).
2. Ambiente PostgreSQL local/CI e testes pgTAP adaptados.
3. Implementação gradual da API `/api/v1` conforme OpenAPI.
4. Cutover por domínio no frontend (strangler), mantendo Supabase apenas em staging até desativação acordada.

## Documentação relacionada

- Planejamento de API: `openapi/openapi.yaml`
- Staging Supabase (legado): `docs/staging-provisioning-runbook.md`
- Decisões de portabilidade (auditoria S0.7–S0.9): relatórios de fase no histórico do projeto (sem duplicar aqui).
