# DECISION F1 — Ordem das funções na migration inicial

| Campo | Valor |
|---|---|
| Status | Aceita (análise F1 aprovada pelo responsável em 2026-11-18) |
| Escopo | `supabase/migrations/20250623000000_initial_schema.sql` |
| Decisão | Opção C — manter a reordenação local e formalizá-la neste ADR, sem migration corretiva |
| Gate associado | Verificação somente leitura do histórico remoto antes de qualquer `db push` (§10) |

Legenda de evidência:

- **[Comprovado]** — verificado localmente no repositório (Git, leitura de arquivos, grep).
- **[Inferido]** — conclusão técnica a partir de evidências, sem verificação direta.
- **[Não verificado]** — depende de acesso a ambiente remoto (staging/produção), ainda não autorizado.

---

## 1. Contexto e problema

**[Comprovado]** Na versão commitada (`22e4f0e`, 2026-06-23), a migration inicial cria três funções auxiliares de RLS logo após `public.set_updated_at()` e **antes** de `CREATE TABLE public.profiles`:

- `public.get_user_company_id()`
- `public.get_user_role()`
- `public.is_super_admin()`

As duas primeiras leem `public.profiles`; a terceira chama `public.get_user_role()`.

**[Relato do responsável]** O primeiro `init` local em banco novo falhou na criação de `get_user_company_id()`. Após a reordenação local, um `init` controlado aplicou todas as migrations.

Produção contém dados reais de clientes. O banco **não** pode ser tratado como greenfield: nenhuma tabela será recriada e nenhuma migration aplicada será reexecutada.

## 2. Causa técnica

O PostgreSQL aceita duas formas de corpo para funções `LANGUAGE sql`, com momentos de análise diferentes:

| Forma | Exemplo | Análise na definição | Análise definitiva |
|---|---|---|---|
| String literal | `AS $$ SELECT ... $$` | Validação controlada por `check_function_bodies` | Durante a execução (*runtime*): o corpo é analisado no momento da execução, e não na definição; dependências não são registradas em `pg_depend` |
| Corpo SQL padrão | `RETURN expr` ou `BEGIN ATOMIC ... END` | Sempre analisado na definição, independentemente de `check_function_bodies`; dependências registradas | Já resolvido na definição |

**[Comprovado — leitura do arquivo]** As três funções usam a forma **string literal** (`AS $$ ... $$`).

**[Comprovado — documentação oficial]** Com `check_function_bodies = on` (padrão), o `CREATE FUNCTION` valida o corpo em string de uma função `LANGUAGE sql`. Essa validação faz análise do SQL e pode identificar referências a relações inexistentes. Ela **não** é a análise definitiva usada na execução: o corpo é analisado durante a execução (*runtime*), e não na definição.

**[Relato do responsável]** No ambiente local, essa validação na criação rejeitou `get_user_company_id()` porque `public.profiles` ainda não existia (`relation "public.profiles" does not exist`).

**[Comprovado]** Nenhum arquivo do repositório altera `check_function_bodies`.

Em funções `LANGUAGE plpgsql` (como `set_updated_at()`), a estrutura procedural e sua sintaxe são verificadas na criação da função; já a análise/preparação dos comandos SQL internos e a resolução de referências a tabelas são adiadas para a execução. Por isso `set_updated_at()` permanece no topo.

Referências oficiais:

- CREATE FUNCTION: <https://www.postgresql.org/docs/current/sql-createfunction.html>
- `check_function_bodies`: <https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-CHECK-FUNCTION-BODIES>
- SQL functions: <https://www.postgresql.org/docs/current/xfunc-sql.html>

## 3. Alteração realizada (working tree, não commitada)

**[Comprovado]** Diff de +15/−15 linhas: 12 linhas de SQL e 3 linhas em branco **movidas** de logo após `set_updated_at()` para logo após:

```sql
CREATE TABLE public.profiles ( ...
  CONSTRAINT profiles_role_check CHECK (role IN ('SUPER_ADMIN', 'VISTORIADOR'))
);
```

A ordem interna é mantida: `get_user_company_id` → `get_user_role` → `is_super_admin` (que depende de `get_user_role`, ainda criada antes dela).

Nenhuma outra linha do arquivo foi alterada.

## 4. Corpos SQL idênticos

**[Comprovado]** Os blocos movidos são byte a byte iguais aos originais:

```sql
CREATE OR REPLACE FUNCTION public.get_user_company_id()
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT company_id FROM public.profiles WHERE id = auth.uid() AND deleted_at IS NULL LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.get_user_role()
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT role::TEXT FROM public.profiles WHERE id = auth.uid() AND deleted_at IS NULL LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(public.get_user_role() = 'SUPER_ADMIN', FALSE);
$$;
```

Assinatura, volatilidade, `SECURITY DEFINER` e `search_path` inalterados.

## 5. Redefinições posteriores

**[Comprovado]**

| Função | Migration posterior | Efeito |
|---|---|---|
| `get_user_company_id()` | `20260724160000_audit_remaining_hardening.sql` | Recriada com `AND is_active = true` |
| `get_user_role()` | `20260724160000_audit_remaining_hardening.sql` | Recriada com `AND is_active = true` |
| `get_user_company_id()` | `20260806170000_rename_company_id_to_tenant_id.sql` | `ALTER FUNCTION ... RENAME TO get_user_tenant_id` (OID preservado; policies continuam válidas) e depois `CREATE OR REPLACE get_user_tenant_id()` lendo `tenant_id` |
| `is_super_admin()` | — | Nunca redefinida; apenas `GRANT`/`REVOKE` em `20250623110000` e `20250623140000` |

**[Comprovado]** Não há `DROP` dessas funções em nenhuma migration. Todos os usos em policies e funções (`get_user_company_id(` 184, `is_super_admin(` 117, `get_user_tenant_id(` 31 ocorrências) estão em migrations posteriores à inicial.

**[Inferido]** Portanto, o estado final do schema após todas as migrations é idêntico com a ordem original ou com a nova ordem.

## 6. Histórico do conjunto paralelo `0000*`

**[Comprovado]**

- O commit `22e4f0e` introduziu simultaneamente `20250623000000_initial_schema.sql` e um conjunto paralelo `00000000000000_initial_schema.sql` … `00000000000004_functions.sql`.
- `00000000000000_initial_schema.sql` era idêntico ao `20250623000000` original (diferenças apenas: BOM na linha 1 e newline final).
- O conjunto `0000*` foi removido no commit `e1ce221` (2026-07-24).
- `git log --follow` mostra um único commit tocando `20250623000000_initial_schema.sql` (`22e4f0e`).
- Ambos os arquivos usam `CREATE TABLE` sem `IF NOT EXISTS`.

**[Inferido]** Os dois conjuntos não poderiam ter sido aplicados integralmente no mesmo banco.

**[Não verificado]** Como o schema de produção foi originalmente construído. Hipóteses, nenhuma confirmada:

1. Execução manual via SQL Editor, em trechos.
2. Aplicação pelo conjunto `0000*` seguida de ajuste do histórico (`migration repair`).
3. A versão `20250623000000` não consta no histórico remoto.

## 7. Alternativas avaliadas

| | A — Manter a alteração | B — Reverter + migration corretiva | C — A formalizada (escolhida) |
|---|---|---|---|
| Ambientes novos (local/CI/staging) | Funcionam | **Continuam quebrados**: a corretiva roda depois da inicial, que falha antes | Funcionam |
| Ambientes existentes | Sem efeito (versão já aplicada não reexecuta) [Inferido] | Exigiria versão anterior a `20250623000000`, que seria aplicada em produção num `db push` — risco desnecessário | Sem efeito [Inferido] |
| Imutabilidade do arquivo | Quebrada | Preservada | Quebrada, porém documentada e auditável |
| Rastreabilidade | Baixa sem documentação | — | ADR + gate remoto |
| Migration corretiva | Não | Sim (ineficaz) | Não |
| PostgreSQL independente | Neutro — a baseline portátil não reexecuta as 72 migrations (BASELINE_SPEC) | Neutro | Neutro |

Variantes descartadas:

- `SET check_function_bodies = off;` no topo do arquivo: também edita o arquivo e oculta erros reais de validação.
- Squash/nova baseline Supabase: desproporcional e altera o histórico de produção.

## 8. Justificativa da decisão C

1. É a alternativa mais direta e de menor risco entre as opções avaliadas para tornar a instalação reproduzível a partir de um banco vazio, sem introduzir nova versão a ser aplicada em produção.
2. A alteração é pura mudança de posição; os corpos são idênticos (§4) e as funções são redefinidas depois (§5).
3. Não há DML novo; nenhuma alternativa toca dados.
4. O custo — divergência entre o texto do arquivo e o registrado remotamente — é aceito, documentado aqui e verificável pelo gate (§10).

## 9. Riscos e limitações ainda não verificados

| # | Item | Status |
|---|---|---|
| R1 | A Supabase CLI não reaplica versões já registradas em `supabase_migrations.schema_migrations` e não compara hash do arquivo | [Inferido] — comportamento conhecido da CLI, não testado contra o remoto |
| R2 | `20250623000000` consta no histórico remoto de staging e produção | [Não verificado] |
| R3 | Se R2 for falso, `db push` tentaria aplicar o arquivo e falharia em `CREATE TABLE public.companies` (já existente). Falha provavelmente transacional, sem perda de dados, mas bloquearia o deploy | [Inferido] |
| R4 | A coluna `statements` em `schema_migrations` guarda o texto original em produção e o texto reordenado em ambientes novos | [Inferido] — depende da versão da CLI usada na aplicação original |
| R5 | O arquivo não é idempotente (sem `IF NOT EXISTS`) e nunca deve ser reaplicado em banco existente | [Comprovado] — inalterado pela decisão |
| R6 | Execução local completa a partir de banco vazio com a nova ordem | Relato do responsável, sem evidência documental no repositório; revalidação formal pendente (fase futura com Docker autorizado). Não é comprovado pela lista de versões do S1.3B.4 (§11) |

## 10. Gate obrigatório antes de qualquer `db push`

Antes de qualquer `supabase db push` em staging ou produção:

1. Com autorização expressa, usando apenas o wrapper protegido (`scripts/supabase-with-config-env.mjs`, sem `--linked`) e `TORRES_CLI_TARGET_REF` coerente, executar `migration list` (somente leitura) no destino.
2. Confirmar que a versão `20250623000000` aparece como aplicada no remoto.
3. Opcionalmente, em leitura, comparar `statements` da versão `20250623000000` com o arquivo local e registrar a divergência esperada (R4).
4. **Se a versão não constar: parar.** Não executar `db push`. O tratamento (por exemplo `migration repair`) é operação de escrita remota separada, exige diagnóstico próprio e nova aprovação.

Sem este gate concluído e registrado, nenhum `db push` está autorizado.

## 11. Referência S1.3B.4

São evidências distintas e não devem ser confundidas:

| Evidência | O que prova | O que **não** prova |
|---|---|---|
| S1.3B.4 — lista de migrations do ambiente de referência com **72 versões** (relato do responsável; ainda não registrado em documento de `db/portable/`) | Que as 72 versões constam no histórico daquele ambiente | Igualdade byte a byte do conteúdo (R4); que um reset local foi executado com sucesso |
| Execução local completa após a reordenação (R6) | — (relato do responsável, sem evidência documental) | — |

A lista de versões do S1.3B.4 **não** é prova de que o reset local tenha sido concluído com sucesso. R6 permanece como relato do responsável, com revalidação formal pendente. A atualização de `REFERENCE_CAPTURE_REPORT.md` e `MIGRATION_STRATEGY.md` para referenciar este ADR fica para fase posterior autorizada.

---

## Nota de acompanhamento — segurança (fora do escopo desta decisão)

As três funções usam `SECURITY DEFINER` com `SET search_path = public`. Essa configuração deverá ser revisada em uma etapa específica de hardening de segurança, considerando as permissões de criação no schema `public` e a resolução de objetos (por exemplo, `search_path` restrito ou vazio com nomes totalmente qualificados). As funções **não** são alteradas nesta fase.

---

## Próximos passos (cada um sujeito a autorização própria)

- Commit isolado da migration reordenada + este ADR, feito pelo responsável, sem linhas de coautoria.
- Teste estático opcional garantindo que as três funções aparecem após `CREATE TABLE public.profiles`.
- Revalidação local com `db reset` (sem `--linked`) e comparação de `pg_get_functiondef`.
- Execução do gate §10 em staging e produção.
