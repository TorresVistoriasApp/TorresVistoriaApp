# Revisão das proteções de destino — Supabase CLI (Fase S1.3D)

**Data:** 2026-10-23  
**Escopo:** leitura de código e documentação; **nenhum** serviço iniciado, **nenhum** banco acessado, **nenhum** guard alterado.

**Referências cruzadas:** [`LOCAL_ENVIRONMENT_READINESS.md`](./LOCAL_ENVIRONMENT_READINESS.md), [`docs/operational-guards.md`](../../docs/operational-guards.md).

**Conclusão:** **EXIGE CORREÇÃO** (lacunas no guard antes de confiar só na automação) e **APROVADO PARA PLANEJAMENTO** da captura local **somente** se a fase operacional seguir o runbook procedural da §7 — sem `--linked`, sem `npx supabase` direto, com evidências de host/porta locais após `start`.

---

## 1. Fluxo de `npm run supabase:cli -- …`

### 1.1 Entrada

```
npm run supabase:cli -- <args>
  → node scripts/supabase-with-config-env.mjs <args>
      → evaluateSupabaseCliInvocationPolicy(args)
      → spawnSync("supabase", args, { env })
```

Arquivo: `scripts/supabase-with-config-env.mjs` (linhas 21–33).

O wrapper apenas acrescenta placeholder de `SEND_EMAIL_HOOK_SECRET` quando ausente — não altera destino da CLI.

### 1.2 Decisão no guard (`supabase-cli-invocation-guard.mjs`)

| Etapa | Condição | Resultado |
|-------|----------|-----------|
| A | `link` / `unlink` | **Bloqueio** (`cli_link_blocked`) |
| B | `isSupabaseCliLocalOnlyInvocation(args)` | **OK** — sem checagem de `TORRES_CLI_TARGET_REF` |
| C | Caso contrário | `evaluateSupabaseCliRemoteDestination` → exige destino cloud resolvido + confirmação |

**Whitelist local-only (cabeçalho do subcomando):** `start`, `stop`, `status`, `init`; qualquer argv contendo `--local`; `test` + `db` + `--local`; `gen` + `types` + `--local`; `--help`.

**Não está na whitelist:** `db reset`, `db push`, `db seed`, `migration list`, etc.

### 1.3 Resolução do “destino” (`backend-target-guard.mjs`)

Função `resolveSupabaseCliWriteTarget`:

1. Lê **link local** de `supabase/.temp/project-ref` (classificação: projeto **STAGING** ou outro **não-PRODUÇÃO** quando diferente do `config.toml`).
2. Lê **`DB_PROJECT_ID`** do ambiente do processo (shell).
3. Se ambos existem e **diferem** → `db_target_mismatch` → **bloqueio**.
4. Destino efetivo = link **ou** `DB_PROJECT_ID`; se nenhum → `db_target_unknown` → **bloqueio**.

Função `evaluateCliTargetRefConfirmation`:

- Exige `TORRES_CLI_TARGET_REF` **igual** ao destino resolvido (não é um valor “LOCAL”; é a **mesma referência de projeto cloud** que link/`DB_PROJECT_ID` representam — tipicamente **STAGING** neste repositório).

Função `evaluateProductionWriteTarget`:

- Se destino resolvido = **PRODUÇÃO** (`project_id` em `supabase/config.toml`) → exige adicionalmente `TORRES_ALLOW_PROD_DB_WRITE=1`.

**Classificação usada no pré-voo** (`cli-preflight.mjs`):

- `production_versioned` — destino = PRODUÇÃO versionada.
- `non_production_resolved` — destino ≠ PRODUÇÃO (ex.: STAGING linkado).
- `unknown` — sem link e sem `DB_PROJECT_ID`.

### 1.4 Diagrama de decisão (escrita / leitura remota classificada)

```mermaid
flowchart TD
  A[npm run supabase:cli] --> B{link/unlink?}
  B -->|sim| X[Bloqueia]
  B -->|não| C{local-only whitelist?}
  C -->|sim| OK[spawn supabase]
  C -->|não| D[resolve link + DB_PROJECT_ID]
  D --> E{destino conhecido?}
  E -->|não| X
  E -->|sim| F{TORRES_CLI_TARGET_REF == destino?}
  F -->|não| X
  F -->|sim| G{destino == PRODUÇÃO?}
  G -->|sim| H{TORRES_ALLOW_PROD_DB_WRITE?}
  H -->|não| X
  H -->|sim| OK
  G -->|não| OK
```

---

## 2. O que `TORRES_CLI_TARGET_REF` **não** é

| Pergunta | Resposta (evidência no código) |
|----------|-------------------------------|
| Representa destino **LOCAL**? | **Não.** Confirma intencionalidade sobre o projeto **cloud** resolvido (STAGING/PRODUÇÃO). |
| Garante que `db reset` atinge só Docker local? | **Não.** O guard não inspeciona `--linked` nem host do Postgres. |
| Substitui `TORRES_DB_TYPES_LOCAL`? | **Não.** Modo local de tipos usa flag separada (`db-types-guard.mjs`). |

Documentação em `docs/operational-guards.md` (§Resolução do destino) alinha-se a isso: destino vem de link / `DB_PROJECT_ID`, confirmado por `TORRES_CLI_TARGET_REF`.

Template `.env.staging.example` documenta `TORRES_CLI_TARGET_REF` alinhado a `DB_PROJECT_ID` de **STAGING** (placeholders; arquivo de exemplo — **não** lido `.env.staging.local` nesta fase).

---

## 3. `db reset` e risco operacional

### 3.1 Classificação

`DB_WRITE_SUBCOMMANDS` inclui `reset` (`backend-target-guard.mjs`, ~346–369).  
`npm run db:reset` → wrapper trata como **`db_write`** → passa por `evaluateSupabaseRemoteWriteDestination` antes de executar a CLI.

### 3.2 Comportamento da Supabase CLI (conhecimento externo + docs do projeto)

- **`supabase db reset`** (sem `--linked`): por padrão recria o banco do **stack local** (containers Docker nomeados com `project_id` do `config.toml` — **PRODUÇÃO versionada** como *identificador de stack local*, não como host remoto).
- **`supabase db reset --linked`**: aplica reset no projeto **remoto** linkado — **destrutivo em nuvem**.

### 3.3 Lacuna crítica: `--linked` não é bloqueado no argv

O wrapper **bloqueia** subcomandos `link`/`unlink`, mas **não** rejeita a flag `--linked` em `db reset`, `db push`, etc.

Teste unitário confirma que `["db", "push", "--linked"]` é classificado como escrita (`backend-target-guard.test.ts`), porém **não** há regra que impeça a execução após confirmação de STAGING.

**Cenário perigoso:** operador define `TORRES_CLI_TARGET_REF` = STAGING, executa `npm run supabase:cli -- db reset --linked` → guard pode **permitir** → reset **remoto** em STAGING.

**Correção mínima proposta (não aplicada — aguardar autorização):**

1. Em `evaluateSupabaseCliInvocationPolicy` ou antes do `spawnSync`, **bloquear** qualquer token `--linked` em invocações `db_write` (e opcionalmente em todas as invocações exceto documentação explícita).
2. Opcional: para `db reset` sem `--linked`, exigir confirmação dedicada (`TORRES_LOCAL_DB_RESET=1`) **sem** confundir com destino cloud — separar “confirmo reset local” de “confirmo projeto cloud”.

### 3.4 O guard garante stack local?

**Não.** Garante coerência de **identidade de projeto Supabase Cloud** associada ao workspace CLI, não o host `127.0.0.1:54322`.

**Evidências locais inequívocas** devem ser obtidas **fora** do guard, na fase operacional:

- `supabase status` após `start` (whitelist local-only) — URLs `http://127.0.0.1:54321`, DB local.
- `docker ps` — containers `supabase_*` no host Docker.
- Ausência de `--linked` na linha de comando.
- Portas 54321/54322 em uso **apenas** pela stack local.

---

## 4. Contornos e limitações

| Vetor | Mitigação atual | Lacuna |
|-------|-----------------|--------|
| `npx supabase` / binário direto | Documentação | **Bypass total** dos guards |
| `--linked` em `db reset` / `push` | Nenhuma no código | **EXIGE CORREÇÃO** |
| `DB_PROJECT_ID` no shell errado | `db_target_mismatch` se ≠ link | Depende de link existente |
| Produção versionada | `TORRES_ALLOW_PROD_DB_WRITE` | Reset local ainda usa **nome** de container derivado do `project_id` de PRODUÇÃO no `config.toml` (confusão operacional, não host remoto) |
| `migration list` | Classificado **read**, mas exige destino como escrita remota no wrapper | Pode chamar API remota se rede — **proibido** na captura |
| `test:db` | `supabase test db --local` **sem** wrapper npm de destino | Script direto no `package.json` — local, mas inicia uso do PG local |

**Em dúvida:** política do código é **bloquear** (`ok: false`, exit 1 no wrapper / preflight).

---

## 5. Condições para provar destino local (antes de `db reset`)

Checklist **procedural** (nenhum item substitui correção futura do guard):

| # | Evidência | Como obter (fase futura autorizada) |
|---|-----------|-------------------------------------|
| 1 | Docker sem volumes críticos não documentados | `docker volume ls` (leitura) |
| 2 | Stack iniciada só após autorização | `npm run supabase:cli -- start` (local-only) |
| 3 | API/DB locais | `npm run supabase:cli -- status` — hosts loopback, portas do `config.toml` |
| 4 | Comando de reset **sem** `--linked` | Revisar argv literal; preferir script documentado |
| 5 | Confirmação cloud coerente (se usar wrapper) | `TORRES_CLI_TARGET_REF` = destino **STAGING** resolvido; **não** usar como prova de local |
| 6 | Preflight | `npm run supabase:preflight` — exit 0 antes de `db reset` via npm |
| 7 | Não misturar `DB_PROJECT_ID` de produção no shell | Alinhar com runbook staging |

**Distinção inequívoca LOCAL vs remoto no código versionado:**

- **LOCAL (operação):** subcomandos whitelist + URLs loopback em `status` + containers Docker locais.
- **PRODUÇÃO versionada:** `project_id` em `config.toml` — identificador de **stack local** e referência de **projeto cloud de produção**; papéis diferentes.
- **STAGING:** link em `.temp/project-ref` quando ≠ PRODUÇÃO — contexto cloud para guards; **não** deve ser alvo de `db reset` se `--linked` (nunca usar flag).

---

## 6. Lacunas e riscos (resumo)

1. **`--linked` não bloqueado** — risco de escrita/remoto em STAGING ou PRODUÇÃO.
2. **`db reset` tratado como “escrita remota”** na documentação operacional (`operational-guards.md` tabela) — semanticamente confunde operadores; reset padrão é local.
3. **Guard não prova host** — dependência de procedimento humano + `status`.
4. **Bypass `npx supabase`** — política de equipe insuficiente para auditoria automática.
5. **Container local nomeado com id PRODUÇÃO do `config.toml`** — não é conexão remota, mas exige treinamento para não interpretar como “reset em produção”.

---

## 7. Plano proposto — captura de referência (não executar nesta fase)

Legenda: **R** = somente leitura | **C** = cria recursos locais | **W** = escrita em banco local

| Passo | Tipo | Ação |
|-------|------|------|
| 0 | R | Git limpo de intenção; preflight; `docker ps -a` / `volume ls` |
| 1 | R | Exportar no log: versões CLI/Docker; **não** commitar |
| 2 | C | `npm run supabase:cli -- start` (pull de imagens — autorização explícita) |
| 3 | R | `npm run supabase:cli -- status` — confirmar loopback |
| 4 | R | `docker ps` — containers `supabase_*` |
| 5 | W | Shell com `TORRES_CLI_TARGET_REF` = STAGING (mesmo ref do link); **sem** `--linked`; `npm run db:reset` **ou** `npm run supabase:cli -- db reset` |
| 6 | R | Registrar migrations aplicadas / primeira falha (stdout), sem editar SQL |
| 7 | W | Seed opcional (`db:seed`) — só se autorizado; dados locais |
| 8 | R/W | Export schema-only para diretório **temporário fora do Git** (`supabase db dump --local` ou ferramenta futura) |
| 9 | R | Diff estrutural vs `SCHEMA_INVENTORY.md`; atualizar `REFERENCE_CAPTURE_REPORT.md` se autorizado |
| 10 | C | `npm run supabase:cli -- stop` quando encerrar (opcional) |

**Proibido em todo o plano:** `--linked`, `db push`, `migration list` remoto, `npx supabase` sem guard, consulta staging/produção via rede.

---

## 8. Correções recomendadas (aguardando autorização de implementação)

| Prioridade | Mudança | Arquivo sugerido |
|------------|---------|------------------|
| P0 | Rejeitar argv contendo `--linked` no wrapper | `supabase-cli-invocation-guard.mjs` |
| P1 | Confirmação `TORRES_LOCAL_DB_RESET=1` para `db reset` sem `--linked` | mesmo + docs |
| P2 | Ajustar documentação: `db reset` local ≠ escrita remota DB | `operational-guards.md` (fase docs separada) |
| P3 | `test:db` passar pelo wrapper ou documentar risco | `package.json` / guards |

---

## 9. Trechos de código relevantes (referência)

**Whitelist local-only:**

```17:35:scripts/lib/supabase-cli-invocation-guard.mjs
export function isSupabaseCliLocalOnlyInvocation(cliArgs) {
  // ...
  if (LOCAL_ONLY_HEADS.has(head)) return true;
  // test db --local, gen types --local, --local em qualquer posição
  return false;
}
```

**`db reset` como escrita:**

```346:369:scripts/lib/backend-target-guard.mjs
const DB_WRITE_SUBCOMMANDS = new Set(["push", "reset", "seed", "pull"]);
// ...
if (headLower === "db" && sub && DB_WRITE_SUBCOMMANDS.has(sub.toLowerCase())) {
  return { kind: "db_write" };
}
```

**Confirmação de destino cloud:**

```165:183:scripts/lib/backend-target-guard.mjs
export function evaluateCliTargetRefConfirmation(resolvedProjectRef, confirmedRef) {
  // TORRES_CLI_TARGET_REF deve igualar resolvedProjectRef
}
```

**Bloqueio apenas de link/unlink:**

```53:60:scripts/lib/supabase-cli-invocation-guard.mjs
if (BLOCKED_HEADS.has(head)) {
  return { ok: false, code: "cli_link_blocked", ... };
}
```

---

## 10. Auditoria S1.3D

| Item | Status |
|------|--------|
| Banco acessado | Não |
| Serviços iniciados | Não |
| Docker alterado | Não |
| Arquivos preexistentes modificados | Não (apenas este arquivo novo) |
| Segredos exibidos | Não |
| Commit | Não |

---

*Fase S1.3D — revisão documental.*
