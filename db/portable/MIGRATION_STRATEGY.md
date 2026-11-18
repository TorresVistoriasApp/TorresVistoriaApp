# Estratégia de migração — legado Supabase → PostgreSQL portátil (S1.2)

**Status:** planejamento. Nenhuma exportação, importação ou comando remoto foi executado nesta fase.

Complementa [`BASELINE_SPEC.md`](./BASELINE_SPEC.md) e [`SECURITY_MODEL.md`](./SECURITY_MODEL.md).

---

## 1. Três “schemas” distintos

| Conceito | Definição | Fonte de verdade hoje |
|----------|-----------|------------------------|
| **Schema legado (migrations)** | 72 arquivos em `supabase/migrations/` | Repositório Git; **não prova** estado remoto |
| **Schema de referência** | Instância PostgreSQL com migrations aplicadas e validadas | **Pendente** — fase futura autorizada (dump/`pg_dump --schema-only`, ou Supabase local reset) |
| **Baseline portátil** | Squash novo em `db/portable/migrations/` | A ser implementado após aprovação da spec S1.2 |

Produção alvo usa **baseline portátil**, não replay das 72 migrations.

---

## 2. Por que não reaplicar as 72 migrations em produção

1. Dependências `auth.*`, `storage.*`, roles Supabase.
2. Histórico incremental com recriações de funções e políticas — difícil auditar.
3. Dados de seed/demo misturados (`demo_users_seed`, buckets).
4. Risco de drift entre ordem local e remoto.
5. Objetivo arquitetural: backend próprio, não PostgREST.

---

## 3. Validar schema de referência (fase futura — não executada)

**Pré-condições:** autorização explícita; ambiente definido (staging linkado ou PG local).

Passos propostos:

1. `migration list --linked` vs 72 locais (já auditado em S0.6 — **0 remotas** reportadas na época; **revalidar** antes de confiar).
2. Schema-only dump ou consultas a `information_schema`, `pg_policies`, `pg_proc`.
3. Diff estrutural contra [`SCHEMA_INVENTORY.md`](./SCHEMA_INVENTORY.md) — registrar divergências.
4. Diff comportamental: executar `supabase/tests/*.sql` em PG de referência.

**Não presumir** banco remoto vazio ou completo.

---

## 4. Comparação estrutural (checklist)

| Artefato | Método de comparação |
|----------|---------------------|
| Tabelas/colunas | `information_schema.columns` vs inventário |
| FKs / UNIQUE | `pg_constraint` |
| Índices | `pg_indexes` |
| Funções | `pg_proc` + `prosecdef` |
| Policies RLS | `pg_policies` |
| Grants | `information_schema.role_table_grants` |
| Extensões | `pg_extension` |

Registrar cada divergência com severidade: bloqueante / cosmética / dados.

---

## 5. Divergências código ↔ migrations ↔ banco

Fontes a cruzar:

- `src/infra/supabase/database.types.ts` (gerado)
- `src/core/rbac/*`
- RPCs em `src/**/*.ts`
- Bucket `REPORTS_BUCKET = "reports"` vs migration `inspection-reports` (**conflito documentado S1.2**)

Processo: matriz “esperado pelo app” vs “definido em SQL” vs “medido no referência”.

---

## 6. Migração de dados de negócio (quando necessário)

**Decisão pendente:** cutover greenfield vs migração de tenant existente.

Se migração for necessária:

### 6.1 Ordem sugerida (proposta)

1. Congelar escrita (janela de corte).
2. Exportar dados `public.*` (sem `auth.*` inicialmente).
3. Mapear identidades (seção 7).
4. Exportar objetos storage (seção 8).
5. Importar na baseline portátil em transações por tenant.
6. Validar contagens, checksums de laudos, paths.
7. Smoke test API + validação pública de laudo.

### 6.2 Idempotência

Scripts de import com chaves naturais ou `ON CONFLICT` documentado; reruns seguros em dry-run.

### 6.3 Falhas

- Log por tenant/lote; retry com backoff.
- Rollback: restaurar snapshot pré-corte + reabrir legado (plano B).

---

## 7. Identidades (`auth.users` → modelo portátil)

| Legado | Destino proposto |
|--------|------------------|
| `auth.users.id` | `app.accounts.id` (novo UUID ou preservar UUID para FK estável — **decisão D-ID-MAP**) |
| `profiles` | `tenant_memberships` + perfil; desacoplar FK de `auth.users` |
| `consumer_profiles` | Conta B2C ligada a `app.accounts` |
| `platform_admins` | Flag/tabela separada |
| Metadados JWT tenant/role | Tabelas `tenant_invitations`, memberships |

Mapeamento email → account: tabela de correlação durante migração; não importar senhas Supabase (forçar reset ou SSO futuro).

---

## 8. Arquivos Supabase Storage → S3/R2

1. Inventariar `storage_path` em `inspection_photos`, `inspection_reports`, avatars, company assets.
2. Usar `legacy_storage_path_map` se populado (`20260805200000_legacy_data_migration.sql`).
3. Copiar objetos com credencial servidor; verificar hash/tamanho.
4. Reescrever metadados com convenção portátil (ver BASELINE_SPEC §5.9).
5. Não expor URLs públicas durante migração.

Dry-run: copiar amostra por tenant; validar leitura via API assinada.

---

## 9. Laudos — integridade na migração

Para cada `inspection_reports`:

- Preservar `verification_code`, `integrity_hash`, `version`, `storage_path`.
- Revalidar `validate_report` / marcadores PDF após cópia.
- Não reemitir SEAL em massa sem necessidade legal.

---

## 10. Ensaios locais (futuro)

1. PG descartável (Docker ou instalado) — **fora do escopo S1.2**.
2. Aplicar baseline portátil + seeds.
3. Import subset anonimizado.
4. Testes automatizados (BASELINE_SPEC §5.15).

---

## 11. Staging Supabase vs produção portátil

- Staging atual permanece para testes legados até descomissionamento acordado.
- Produção portátil: novo cluster PG, novo storage, sem compartilhar service role Supabase.
- Guards existentes (`scripts/supabase-preflight.mjs`, etc.) evitam push acidental — **não alterados nesta fase**.

---

## 12. Janela de corte e rollback

| Fase | Ação |
|------|------|
| T-7d | Congelar schema legado; tag release |
| T-1d | Dry-run completo |
| T0 | Read-only legado; último sync |
| T+ | Tráfego para API nova |

Rollback: DNS/feature flag volta ao legado; dados escritos na janela exigem reconciliação manual.

---

## 13. Verificação pós-migração (destino sem Supabase)

- [ ] Nenhuma variável obrigatória `SUPABASE_*` no backend de produção
- [ ] Frontend usa `/api/v1` apenas (modo produção)
- [ ] Sem chamadas `db.rpc` / `functions.invoke` no caminho crítico
- [ ] Storage via `FileStoragePort` + R2
- [ ] Auth via sessão própria

---

## 14. Etapas que exigem autorização explícita futura

1. Conectar ao projeto Supabase remoto (read-only ou dump).
2. `db push` / reset em qualquer ambiente.
3. Cópia de objetos storage reais.
4. Import de PII em ambiente de desenvolvimento.
5. Cutover de DNS/produção.

---

*Fase S1.2 — documentação apenas.*
