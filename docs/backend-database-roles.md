# Papéis do PostgreSQL: execução da API × migrations (P1.5.1)

A RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`) é a segunda barreira de isolamento entre empresas.
Ela **não vale** para superusuário nem para papel com `BYPASSRLS`, e o **dono** de uma tabela pode
desligá-la (`ALTER TABLE ... NO FORCE ROW LEVEL SECURITY`). Por isso a API usa um papel de execução
restrito, separado do papel que cria e altera a estrutura.

> Este documento não contém senhas nem URLs reais. Os comandos abaixo são para execução **manual**
> por quem administra o banco; nada aqui é executado pela API, pelas migrations ou pelos testes.

## Papéis

| Papel | Tipo | Finalidade | Atributos |
|---|---|---|---|
| `torres_runtime` | grupo (`NOLOGIN`) | Recebe **só** os privilégios de dados que a API usa (migration `grant-runtime-role-privileges`) | nenhum atributo administrativo; não é dono de nada; não é membro de nenhum papel |
| `torres_maintenance` | grupo (`NOLOGIN`) | Recebe **só** o que a manutenção das fotos usa (migration `add-vistoria-photo-maintenance`, P1.6.8) | nenhum atributo administrativo; não é dono de nada; não é membro de nenhum papel; nunca membro de `torres_runtime` |
| `torres_auth_maintenance` | grupo (`NOLOGIN`) | Recebe **só** o que a limpeza da autenticação usa (migration `grant-auth-maintenance-cleanup`) | nenhum atributo administrativo; não é dono de nada; não é membro de nenhum papel |
| `torres_laudo_verifier` | grupo (`NOLOGIN`) | **Dono** da função `vistoria.verify_laudo_code` da validação pública do laudo (migration `create-vistoria-laudo-verification`, P1.7.4); lê só as colunas que ela usa | nenhum atributo administrativo; dono só dessa função; não é membro de nenhum papel; nenhum papel de login (API, manutenção) é membro dele; só o papel de migrations pode assumi-lo (`SET`) |
| `torres_app` (nome sugerido) | login da API | Conexão da `DATABASE_URL` | `LOGIN`, membro de `torres_runtime`; sem `SUPERUSER`, `BYPASSRLS`, `CREATEDB`, `CREATEROLE`, `REPLICATION` |
| papel de migrations | login administrativo | Conexão da `MIGRATION_DATABASE_URL`: executa migrations e o seed de desenvolvimento; é o **dono** de esquemas, tabelas e funções | local: o usuário do container (`POSTGRES_USER`); produção: `torres_owner`, sem atributos administrativos (ver "Produção") |
| papel de teste | login de testes | `TORRES_TEST_DATABASE_URL`: cria bancos temporários e é dono deles | `CREATEDB` (só no cluster local: é como cria os bancos temporários); sem `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`; membro de `torres_runtime` só com `SET` (`INHERIT FALSE`), para os testes de integração da P1.5.1 |

Os papéis valem para o **servidor inteiro** (não para um banco), por isso são provisionados fora das
migrations. As migrations só concedem e revogam privilégios em objetos do banco.

## Privilégios do papel de execução

Levantados das consultas atuais em `server/src` (nenhum além do necessário):

| Objeto | Privilégio | Uso |
|---|---|---|
| esquemas `iam`, `tenancy`, `vistoria` | `USAGE` | acesso aos objetos |
| `iam.accounts` | `SELECT`; `UPDATE (password_hash, password_algo)` | login; regravação do hash |
| `iam.sessions` | `SELECT`, `INSERT`; `UPDATE (last_seen_at, idle_expires_at, revoked_at, revoked_reason)` | sessão, rotação, logout, troca de empresa. Desde a P1.5.2.5.2: `client_label` (rótulo genérico do dispositivo, gravado só na criação; sem `UPDATE`) e o gatilho que, ao revogar a sessão, revoga as elevações MFA dela. Também desde a P1.5.2.5.2: `mfa_challenge_id`, `mfa_factor_id`, `mfa_totp_step` e `mfa_recovery_code_id` (prova do login com MFA, gravada só na criação pelo `INSERT` da tabela, sem `UPDATE`); o gatilho da criação confere a prova e consome o desafio. O `INSERT` é da tabela inteira (inclusive `mfa_verified_at`): risco documentado em backend-mfa.md, "Risco temporário" |
| `iam.memberships`, `iam.platform_admins`, `tenancy.tenants` | `SELECT` | identidade e escopo |
| `iam.auth_events` | `INSERT` (só os eventos da API, por RLS); `SELECT (id)` | trilha só de acréscimo. O `SELECT` vale só para a coluna `id`, exigida pelo `RETURNING id` do login, do logout e da troca de empresa: a API recupera o identificador gerado e não lê conta, evento, IP nem sessão. Desde a P1.5.2.4 (M5, `restrict-runtime-auth-events`) a tabela tem RLS **sem** `FORCE`: a política `auth_events_runtime_insert` (só `torres_runtime`) aceita apenas a lista fechada de eventos que a API produz (`login_succeeded`, `login_failed`, `logout`, `tenant_switched`, `mfa_enrollment_started`, `mfa_enrolled`, `mfa_verified`, `mfa_failed`, `mfa_recovery_used`, `mfa_challenge_issued`, `mfa_lockout` e, desde a P1.5.2.5.2 (`allow-session-management-events`), `mfa_elevated`, `session_revoked`, `logout_all`); qualquer outro (emissão de bootstrap, desativação de MFA, senha, bloqueio de conta...) é recusado com 42501. Exceção: com a migration `require-proof-for-bootstrap-revocation` (P1.5.2.5.5, não aplicada em banco persistente), gravar `mfa_bootstrap_revoked` diretamente é recusado com 23514, por um gatilho que roda antes da política; o evento é gravado só pelo gatilho da revogação, e uma terceira política (`auth_events_runtime_bootstrap_revoked`) o aceita apenas com a prova N5 desta transação. A política `auth_events_runtime_returning` (`SELECT ... USING (true)`) existe só porque o `RETURNING` exige a linha visível; a leitura continua limitada à coluna `id` pelo privilégio. O dono (migrations, procedimentos administrativos) não é afetado pela RLS, mas é pelo gatilho: também não grava `mfa_bootstrap_revoked` diretamente. O consumo segue o mesmo modelo: a migration `audit-mfa-bootstrap-consumption` (validada só em banco descartável, não aplicada em banco persistente) grava `mfa_bootstrap_consumed` por gatilho, recusa a gravação direta com 23514, inclusive para o dono, e acrescenta a política `auth_events_runtime_bootstrap_consumed`, sem privilégio novo |
| `iam.auth_attempts` | `SELECT`, `INSERT`; `UPDATE (attempt_count, last_attempt_at)` | limite de tentativas (`ON CONFLICT DO UPDATE`) |
| `iam.mfa_totp_factors` | `SELECT`; `INSERT (id, account_id, secret_ciphertext, secret_nonce, key_version)`; `UPDATE (status, last_used_step)` | cadastro, confirmação e uso do TOTP. O `id` (migration `grant-runtime-mfa-factor-id`, P1.5.2.3) é gerado pela API porque o AAD do segredo cifrado inclui o fator. `confirmed_at`, `last_used_at` e `disabled_at` são carimbados pelo gatilho; o UPDATE delas foi revogado (`revoke-runtime-mfa-stamped-columns`). Recifragem e desativação de fator ativo são administrativas |
| `iam.mfa_recovery_codes` | `SELECT`; `INSERT (account_id, factor_id, code_hash, key_version)`; `UPDATE (used_at)` | lote de códigos e uso único. O UPDATE de `revoked_at` foi revogado (`revoke-runtime-mfa-stamped-columns`): a API não revoga códigos |
| `iam.mfa_challenges` | `SELECT` (sem `ip_hash`, `user_agent_hash`); `INSERT (account_id, purpose, token_hash, bootstrap_id, expires_at, ip_hash, user_agent_hash)`; `UPDATE (attempt_count, consumed_at, closed_at)` | desafio de login e de cadastro, separado da sessão; `closed_at` encerra desafio expirado |
| `iam.mfa_bootstrap_authorizations` | `SELECT` (sem `issued_by_account_id`); `UPDATE (consumed_at)` | consumo da autorização no primeiro cadastro de MFA de administrador ou `SUPER_ADMIN` (`docs/backend-mfa.md`, "Primeiro acesso com autorização de bootstrap"). **Sem `INSERT`**: a emissão é administrativa. Migration `require-proof-for-bootstrap-revocation` (P1.5.2.5.5, validada só em bancos temporários, **não aplicada** em banco persistente) acrescenta `UPDATE (revoked_at, revoked_by_account_id)`, e `SELECT (revocation_proof_id)`: sem a prova N5 desta transação, a revogação é recusada pelo gatilho (23514), não por privilégio; em `iam.mfa_operation_proofs`, `SELECT (account_id, session_id, operation, target_id, transaction_id)`; em `iam.mfa_totp_factors`, `SELECT (last_used_transaction_id)`. Os identificadores de transação e o vínculo são gravados só por gatilho (sem escrita da API). Em `iam.auth_events` nada é concedido: o evento `mfa_bootstrap_revoked` é gravado pelo gatilho da revogação, e a gravação direta é recusada (23514), inclusive para o dono |
| `iam.session_mfa_elevations` | `SELECT`; `INSERT (session_id, account_id, source, expires_at, factor_id, totp_step, recovery_code_id, login_challenge_id)`; `UPDATE (revoked_at)` | elevação MFA recente da sessão e a prova que a originou (P1.5.2.5.2). `id`, `created_at` e a data de revogação vêm do banco; sem `DELETE`. As chaves únicas `(account_id, id)` acrescentadas em `iam.mfa_recovery_codes` e `iam.mfa_challenges` (alvos das FKs da prova) não concedem nada |
| `iam.mfa_operation_proofs` | `SELECT (id, factor_id, totp_step)`; `INSERT (account_id, session_id, factor_id, totp_step, operation, target_id)` | prova MFA de operação crítica (N5), só acréscimo. `factor_id` e `totp_step` são lidas pelos gatilhos de sessão e elevação (passo de uso único). A migration da linha de `iam.mfa_bootstrap_authorizations` acrescenta a coluna `transaction_id`, sem escrita da API, e as demais leituras; `created_at` continua sem leitura. Migration `create-mfa-operation-proofs` (P1.5.2.5.4) validada só em bancos temporários, **não aplicada** em banco persistente; usada pela revogação de bootstrap da API (P1.5.2.5.6) |
| `vistoria.inspection_types` | `SELECT`; `INSERT (tenant_id, name, price)` e `UPDATE (name, price)` (P1.7.5, migration `grant-runtime-inspection-type-writes`) | catálogo; cadastro e edição só por `SUPER_ADMIN` (rota) |
| `vistoria.inspection_counters` | `SELECT`, `INSERT`; `UPDATE (last_number, updated_at)` | numeração |
| `vistoria.inspections` | `SELECT`, `INSERT`, `UPDATE` | rascunho, edição, arquivamento, exclusão **lógica** |
| `vistoria.inspection_events` | `INSERT` | trilha só de acréscimo |
| `vistoria.inspection_laudo_emissions` | `SELECT`, `INSERT` e `UPDATE` por coluna (migration `create-vistoria-laudo-emissions`) | registro da emissão antes do PDF e seu encerramento; um gatilho recusa estado que contradiga o laudo |

Fica de fora, de propósito:
- `DELETE` e `TRUNCATE` em qualquer tabela. A limpeza dos cadastros TOTP abandonados (P1.5.2.3, M7) é
  administrativa, com o papel de migrations, e um gatilho só aceita excluir cadastro abandonado (ver
  `docs/backend-mfa.md`, "Retenção");
- `REFERENCES`, `TRIGGER`, `CREATE` em esquemas e no banco;
- propriedade de objetos e `GRANT OPTION`;
- `iam.one_time_tokens`, que nenhum código usa;
- `iam.admin_operations`, a trilha das operações administrativas: nenhum papel além do dono lê ou grava;
- a desativação de um fator TOTP **ativo**: `UPDATE (status)` continua servindo ao cadastro, mas um gatilho recusa (42501)
  passar de ativo a desativado por quem não é o dono (`docs/backend-mfa.md`, "Recuperação administrativa do MFA");
- `public.pgmigrations`;
- `ALTER DEFAULT PRIVILEGES`.

O `UPDATE` de `vistoria.inspections` é por tabela porque o gatilho `inspections_before_update` já
recusa mudar identidade, empresa, número, criador e responsável, e controla status, versão e exclusão.
As funções da aplicação mantêm o `EXECUTE` padrão (`PUBLIC`), com uma exceção: `vistoria.verify_laudo_code(text)`
(P1.7.4), a única função `SECURITY DEFINER` que a API chama, com `EXECUTE` só para `torres_runtime` (seção
"Validação pública do laudo: `torres_laudo_verifier`"). As outras duas `SECURITY DEFINER` são funções de gatilho
(`iam.auth_attempts_expired_purge` e `iam.mfa_challenges_expired_purge`): eliminam registros vencidos há mais de 7 dias sem
dar `DELETE` à API. Não têm parâmetro nem `EXECUTE` para outro papel, e nenhum papel consegue chamá-las diretamente.

Os gatilhos do MFA rodam com o papel de quem executa. O que eles leem, travam (`FOR SHARE` exige
`UPDATE` em alguma coluna da tabela travada) e gravam (o encerramento de desafio expirado, `closed_at`)
está coberto pelos privilégios acima. `torres_app` recebe tudo isso só por herança de `torres_runtime`.

**Regra para migrations futuras:** toda tabela nova em `iam`, `tenancy` ou `vistoria` precisa de uma
decisão explícita na própria migration. Ou ela recebe `GRANT ... TO torres_runtime` só com o que a API
usar, ou entra na lista de exceções justificadas de `tests/server/runtime-grants-architecture.test.ts`.
O teste falha enquanto não houver decisão. Também recusa `GRANT ALL`, `DELETE`, `TRUNCATE`,
`REFERENCES`, `TRIGGER`, `GRANT OPTION`, `ALTER DEFAULT PRIVILEGES`, `OWNER TO`, `SECURITY DEFINER` (salvo as três funções
acima, conferidas uma a uma),
`GRANT` para `PUBLIC` e criação ou alteração de papéis em migrations.

## Verificação na inicialização da API

`server/src/startup.ts` (`prepareApi`), chamado por `main.ts` **antes** de `listen`, executa **uma vez**
a consulta de `server/src/infra/database/runtime-role-guard.ts`. A consulta lê só o catálogo. A API
**recusa subir** (código de saída 1, log `DATABASE_ROLE_REJECTED` só com as categorias) se:

| Categoria | Condição |
|---|---|
| `role_switched` | `session_user` ≠ `current_user` (troca de papel por `SET ROLE`, `options=-c role=...` ou `PGOPTIONS`). Com troca, a sessão continua sendo do papel de login, que volta a si mesmo com `SET ROLE NONE` (ou `SET ROLE <papel de login>`) e recupera tudo o que tem. `RESET ROLE` não serve de prova: volta ao **padrão da sessão**, que, com `options=-c role=...`, é o próprio papel restrito |
| `superuser` / `bypass_rls` | atributos do papel efetivo |
| `admin_attributes` | `CREATEROLE`, `CREATEDB` ou `REPLICATION` |
| `admin_membership` | membro (direto ou indireto, inclusive por `SET ROLE`) de papel com esses atributos ou de papel predefinido `pg_*` (`pg_read_all_data`, `pg_database_owner`...) |
| `object_owner` | dono (ou membro do dono) do banco, dos esquemas da aplicação e `public`, das tabelas ou das funções |
| `admin_privileges` | `CREATE` no banco ou nesses esquemas; `TRUNCATE`, `TRIGGER` ou `REFERENCES` nas tabelas |
| `schema_not_ready` | esquemas da aplicação ausentes ou nenhuma tabela protegida (migrations não aplicadas) |
| `rls_not_enforced` | alguma tabela de `vistoria` sem `ENABLE` + `FORCE ROW LEVEL SECURITY` |
| `verification_failed` | não foi possível concluir (banco fora do ar, erro, resultado inesperado) |

**Mudança de comportamento:** antes, a API subia com o banco fora do ar e só `/health/ready`
acusava o problema. Agora, com `DATABASE_URL` configurada, banco indisponível na subida impede a
subida, porque a segurança não pôde ser comprovada; o orquestrador reinicia o processo. Sem
`DATABASE_URL` (só em development/test) não há conexão a proteger, e a API sobe sem banco, como antes.

Não existe variável nem opção para desligar a verificação.

## Variáveis de conexão

| Variável | Quem usa | Papel |
|---|---|---|
| `DATABASE_URL` (+ `DATABASE_TLS`, `DATABASE_TLS_CA_FILE`, `DATABASE_POOL_MAX`...) | **somente a API** | execução (`torres_app`) |
| `MIGRATION_DATABASE_URL` (+ `MIGRATION_DATABASE_TLS`, `MIGRATION_DATABASE_TLS_CA_FILE`, `MIGRATION_DATABASE_CONNECT_TIMEOUT_MS`) | **somente** `npm run api:migrate*` e o seed de desenvolvimento | migrations (dono) |
| `MIGRATION_EXPECTED_HOST`, `MIGRATION_EXPECTED_PORT`, `MIGRATION_EXPECTED_DATABASE`, `MIGRATION_LOCK_TIMEOUT_MS` | **somente** `npm run api:migrate:remote` | — |
| `MAINTENANCE_DATABASE_URL` (+ `MAINTENANCE_DATABASE_TLS`, `MAINTENANCE_DATABASE_TLS_CA_FILE`...) | **somente** a manutenção das fotos | manutenção (`torres_photo_maintenance`) |

Regras validadas em `server/src/config/env.ts`:
- **sem fallback:** migrations e seed sem `MIGRATION_DATABASE_URL` falham, mesmo com `DATABASE_URL`
  definida. A API nunca usa `MIGRATION_DATABASE_URL`;
- nenhuma das três conexões pode apontar para a mesma conta de outra, inclusive por `_FILE`. A comparação é por usuário, host, porta e banco, então
  mudar só a senha, a caixa do host ou a porta implícita não engana;
- em **production**, cada processo recusa a credencial dos outros, por variável ou por `_FILE`. Matriz completa em
  `docs/backend-production-config.md`.

Valores reais ficam em `server/.env` (ignorado pelo Git) ou no gerenciador de segredos. Nunca em
código, documentação ou migrations.

## Provisionamento local (`infra/postgres`)

Uma única vez, conectado como o usuário administrativo do container. A senha é digitada no prompt
oculto do `psql` (`\password`) e nunca vai para o comando, o histórico ou um arquivo:

```bash
# na raiz do repositório (abre o psql dentro do container; o usuário é o POSTGRES_USER de infra/postgres/.env)
docker compose -f infra/postgres/compose.yaml exec postgres psql -U "<POSTGRES_USER>" -d torres_dev
```

```sql
-- 1) Grupo com os privilégios de execução (sem login, sem atributos).
CREATE ROLE torres_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

-- 2) Login da API, membro do grupo (herda os privilégios; sem SET ROLE para o grupo).
CREATE ROLE torres_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT;
\password torres_app
GRANT torres_runtime TO torres_app WITH INHERIT TRUE, SET FALSE;

-- 3) Conexão ao banco de desenvolvimento: só quem recebe CONNECT explícito entra no torres_dev.
--    Sem o REVOKE, PUBLIC (todos os papéis, inclusive o de teste) poderia conectar.
REVOKE CONNECT ON DATABASE torres_dev FROM PUBLIC;
GRANT CONNECT ON DATABASE torres_dev TO torres_app;
```

`torres_app` e `torres_runtime` **não** podem ter `CREATEDB` (nem `SUPERUSER`, `BYPASSRLS`,
`CREATEROLE` ou `REPLICATION`): a API recusa subir com qualquer um desses atributos (`admin_attributes`).

Depois, em `server/.env`:
- `MIGRATION_DATABASE_URL` com o usuário administrativo do container (o mesmo que antes ficava em
  `DATABASE_URL`);
- `DATABASE_URL` com `torres_app`.

Em seguida:

```bash
npm run api:migrate          # aplica grant-runtime-role-privileges (e qualquer pendente)
npm run api:migrate:status   # nenhuma pendente
npm run api:dev              # a API verifica o papel antes de escutar
```

**Atenção:** sem esses passos, `npm run api:dev` com a `DATABASE_URL` antiga (usuário do container,
superusuário) passa a **recusar subir** (`superuser`, `bypass_rls`, `object_owner`...). É o
comportamento esperado da P1.5.1.

Conferência manual, só leitura, conectado como `torres_app`:

```sql
SELECT current_user, session_user, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
  FROM pg_roles WHERE rolname = current_user;
```

## Testes de integração (runner e credencial de sempre)

Os testes continuam usando só `TORRES_TEST_DATABASE_URL` (papel de teste), com o runner e os bancos
temporários já existentes. Duas preparações manuais, uma única vez no servidor local:

```sql
-- 1) O grupo precisa existir: a migration grant-runtime-role-privileges falha sem ele, e TODA suíte
--    que aplica todas as migrations num banco temporário depende disso.
CREATE ROLE torres_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

-- 2) Só para tests/server/runtime-role.integration.test.ts: o papel de teste entra com
--    options=-c role=torres_runtime (current_user = torres_runtime) para exercitar a API com
--    EXATAMENTE os privilégios concedidos, sem uma segunda credencial.
GRANT torres_runtime TO torres_test WITH INHERIT FALSE, SET TRUE;
```

- **`SET TRUE`, `INHERIT FALSE`:** a suíte precisa que `torres_test` possa **assumir** `torres_runtime`
  (`SET`). Ele **não** deve herdar automaticamente os privilégios do grupo: no PostgreSQL 16+, sem
  `INHERIT FALSE` a herança segue o atributo `INHERIT` do membro (ligado por padrão), e o papel de teste
  passaria a ter os privilégios de dados da API em qualquer banco onde eles existam. Com `INHERIT FALSE`,
  ele só os usa depois de `SET ROLE` explícito, como a suíte faz.
- **`CREATEDB` no papel de teste:** necessário no cluster **local**, porque é `torres_test` que cria
  (e remove) os bancos temporários `torres_<prefixo>test_*`. Ele continua sem `SUPERUSER`, `BYPASSRLS` e
  `CREATEROLE`. `torres_app` e `torres_runtime` nunca recebem `CREATEDB`.
- **`torres_dev` fechado:** com `REVOKE CONNECT ON DATABASE torres_dev FROM PUBLIC` (seção anterior), o
  papel de teste não conecta ao `torres_dev`, e por isso não consegue usar `torres_runtime` sobre os dados
  de desenvolvimento. Ele só precisa do banco administrativo `postgres` e dos temporários.

O papel de teste **não** ganha privilégio de dados com isso: ele já é dono dos bancos temporários. Só
passa a poder assumir o papel restrito. A suíte **falha**, sem pular, se as preparações faltarem. O
runner confere antes dos testes, somente leitura, os atributos de `torres_test` e `torres_runtime` e a
permissão de `SET`; `INHERIT FALSE` e o `CONNECT` do `torres_dev` são conferidos manualmente:

```sql
SELECT m.rolname AS membro, am.inherit_option, am.set_option, am.admin_option
  FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
 WHERE r.rolname = 'torres_runtime';                       -- torres_test: f, t, f
SELECT datacl FROM pg_database WHERE datname = 'torres_dev'; -- entrada de PUBLIC ("=...") sem a letra c
```

A suíte `runtime-role.integration.test.ts` prova, em banco temporário `torres_rroletest_*`:
- o papel dono é recusado (`object_owner`);
- com `torres_runtime` efetivo, a única recusa é a troca de papel. Os privilégios concedidos passam em
  todas as outras regras;
- o papel de execução **não** consegue: `DELETE`/`TRUNCATE`, desligar RLS ou gatilho, criar objetos,
  ler tokens de uso único (`iam.one_time_tokens`, nenhum acesso), ler a trilha de vistorias, ler o
  **conteúdo** da trilha de autenticação, alterar e-mail, status ou papel, criar empresa, conceder
  privilégios;
- em `iam.auth_events` o papel de execução só **insere** eventos e lê **somente a coluna `id`**
  (exigida pelo `RETURNING id` do login, do logout e da troca de empresa); qualquer outra coluna
  (`event`, `account_id`, `ip_hash`, `session_id`, `tenant_id`, `created_at`...) é negada. Desde a
  P1.5.2.4 só os eventos da API passam pela política de RLS; os demais dão 42501, menos
  `mfa_bootstrap_revoked` e `mfa_bootstrap_consumed`, que dão 23514 por gatilho, também para o dono
  (`mfa-login.integration.test.ts`, "M5");
- a RLS continua isolando as empresas, e o gatilho continua protegendo a identidade;
- a API inteira (login, sessão, criar, listar, editar, arquivar, desarquivar, excluir, logout) funciona
  só com os privilégios concedidos, com 404 entre empresas.

Se o runner verificar prefixos de bancos temporários, ele precisa conhecer o novo prefixo `rrole`.

## Homologação do MFA com duas identidades (P1.5.3.7)

`tests/server/torres-mfa-homologation.integration.test.ts` sobe a API pelo mesmo caminho do `main.ts`
(`prepareApi`) e exige que a verificação do papel de execução **aprove sem nenhuma recusa**. Para isso usa dois
papéis **temporários**, separados como em produção, e nunca o `torres_test`:

| Papel | Variável | Uso | Atributos |
|---|---|---|---|
| `torres_homolog_mfa` | `TORRES_TEST_DATABASE_URL` | Cria e remove o banco temporário, aplica as migrations (dono) e só lê estado nas conferências | `LOGIN`, `CREATEDB`; sem `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `REPLICATION`; `VALID UNTIL` |
| `torres_homolog_api` | `TORRES_TEST_API_DATABASE_URL` | Única identidade da API, sem troca de papel | `LOGIN`, membro de `torres_runtime` com `INHERIT TRUE, SET FALSE`; sem `CREATEDB` nem atributos administrativos; não é dono de nada; `VALID UNTIL`; **`CONNECTION LIMIT 5`** (seção seguinte) |

- O banco temporário é fechado para PUBLIC (`REVOKE CONNECT, TEMPORARY`) e aberto só ao papel da API (`CONNECT`).
- A suíte aborta se `has_database_privilege('torres_homolog_api', 'torres_dev', 'CONNECT')` não for falso.
- As duas senhas são digitadas só em prompts ocultos; as URLs existem só no processo e são mascaradas no log.
- **Limitação anterior:** com uma única credencial e `options=-c role=torres_runtime`, a verificação recusa
  corretamente a conexão (`role_switched`), e a API precisava subir sem ela. O papel próprio da API elimina essa
  exceção. A suíte do papel de execução (`runtime-role.integration.test.ts`) continua com uma credencial só e
  documenta a mesma limitação.
- Ao final, os dois papéis são removidos (`DROP ROLE`), depois de conferir que nenhum banco ou objeto pertence a
  eles. Nenhuma senha fica registrada no repositório.

### Limite de conexões do papel da API nas homologações (P1.7.4d)

`torres_homolog_api` tem `CONNECTION LIMIT 5` (conferido em 2026-12-23, somente leitura: `rolconnlimit = 5`;
`torres_homolog_mfa` sem limite, `-1`; servidor com `max_connections = 100`). O limite é do **papel**, no servidor
inteiro: vale para a soma de todas as conexões abertas com ele ao mesmo tempo. Acima dele o PostgreSQL recusa a
conexão (`FATAL: too many connections for role "torres_homolog_api"`, SQLSTATE 53300), a API responde 503
`SERVICE_UNAVAILABLE` e o teste falha sem defeito do produto. Foi a causa das falhas intermitentes do Dashboard na
homologação da P1.7.4: as duas suítes do Chrome usavam o pool padrão (10), e o Dashboard chega a 8 requisições
simultâneas (StrictMode).

O limite **não** é aumentado. A estratégia garante no máximo 5 conexões do papel ao mesmo tempo:

1. **Execução serial.** O runner aprovado chama o vitest com `--no-file-parallelism` (`maxWorkers = 1`): uma suíte
   por vez. Toda suíte que usa `TORRES_TEST_API_DATABASE_URL` chama `assertSerialHomologation()`
   (`tests/server/support/homologation-api.ts`) como primeira instrução do `beforeAll`, antes de criar banco ou
   conexão: se o vitest puder rodar outra suíte junto (`maxWorkers` diferente de 1, ou desconhecido), a suíte falha
   na hora, sem criar nada.
2. **Orçamento por suíte.** Pool da API com `DATABASE_POOL_MAX = HOMOLOG_API_POOL_MAX` (4) e, no máximo, um cliente
   direto com o papel da API: 4 + 1 ≤ 5. Requisições além do pool esperam uma conexão livre (prazo de aquisição de
   sempre), em vez de serem recusadas pelo banco.
3. **Cobrança.** `tests/server/homologation-api-architecture.test.ts` (sem banco) descobre toda suíte que usa o papel
   da API e exige: guarda serial como primeira instrução do `beforeAll`; exatamente um `DATABASE_POOL_MAX`, igual
   a `HOMOLOG_API_POOL_MAX`, na configuração da API; pool + clientes diretos ≤ 5; nenhum teste concorrente; e que a
   configuração do vitest do repositório não force paralelismo.

Rodar uma suíte de homologação fora do runner exige o mesmo modo serial:
`npx vitest run <suíte> --no-file-parallelism` (com as duas variáveis da homologação).

Limitação: entre uma suíte e a seguinte, o backend de uma conexão encerrada sai do PostgreSQL de forma assíncrona. A
preparação da suíte seguinte (banco temporário e migrations) leva segundos antes de a API conectar, o que basta na
prática; não há folga extra no orçamento de uma suíte que use as 5 conexões.

## Manutenção das fotos: `torres_maintenance` (P1.6.8)

A limpeza do armazenamento de fotos (`server/src/photo-maintenance.ts`) é um processo **separado da API**,
com conexão própria (`MAINTENANCE_DATABASE_URL`). O grupo `torres_maintenance` recebe, na migration
`add-vistoria-photo-maintenance`, só:

- `USAGE` nos esquemas `tenancy` e `vistoria`;
- `SELECT (id)` em `tenancy.tenants` (para visitar empresa por empresa);
- `SELECT` das colunas de identificação e controle de `vistoria.inspection_photos` (sem `sha256`, categoria,
  tipo, tamanho ou autor) e `UPDATE` só de `deleted_at`, `purged_at`, `purge_attempts`, `purge_next_at` e
  `purge_failure`.

A migration `create-vistoria-laudo-emissions` acrescenta a conciliação dos laudos (`docs/laudo-oficial.md`): `SELECT` e `UPDATE` das
colunas de estado de `vistoria.inspection_laudo_emissions` e `SELECT` só de `id`, `tenant_id`, `object_key`, `size_bytes` e `sha256`
de `vistoria.inspection_laudos`. O código de validação e o autor continuam fora do alcance.

Sem `INSERT`, `DELETE`, `TRUNCATE`, sem vistorias, contas ou sessões. A RLS (`ENABLE` + `FORCE`) continua
valendo: a rotina só vê e altera fotos da empresa do contexto da transação. Os gatilhos também.

Provisionamento (uma vez por servidor, **antes** das migrations; a migration falha sem o grupo, e toda suíte
que aplica todas as migrations num banco temporário depende dele):

```sql
CREATE ROLE torres_maintenance NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

-- Testes de integração (tests/server/photo-maintenance.integration.test.ts): o papel de teste dos bancos
-- temporários assume o grupo com options=-c role=torres_maintenance, sem herdar seus privilégios.
GRANT torres_maintenance TO torres_homolog_mfa WITH INHERIT FALSE, SET TRUE;  -- runner de homologação
-- GRANT torres_maintenance TO torres_test WITH INHERIT FALSE, SET TRUE;      -- se usar o papel torres_test

-- Produção (quando houver): um login próprio, membro só deste grupo, com senha definida no próprio servidor.
-- CREATE ROLE torres_photo_maintenance LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT;
-- \password torres_photo_maintenance
-- GRANT torres_maintenance TO torres_photo_maintenance WITH INHERIT TRUE, SET FALSE;
-- GRANT CONNECT ON DATABASE <banco> TO torres_photo_maintenance;
```

A rotina verifica o papel antes de trabalhar (`server/src/infra/database/maintenance-role-guard.ts`): as
mesmas exigências do papel da API (sem troca de papel, sem atributo ou pertencimento administrativo, sem
ser dono de nada, RLS forçada) e mais: membro de `torres_maintenance` e **não** membro de `torres_runtime`.
Com `options=-c role=...` (como nos testes) a verificação recusa (`role_switched`): em produção, o login
precisa ser membro do grupo.

## Limpeza da autenticação: `torres_auth_maintenance`

A limpeza agendada (`docs/backend-production-config.md`, "Limpeza da autenticação") tem papel próprio porque os
existentes não servem: a API não tem `DELETE`, de propósito; `torres_maintenance` cuida só das fotos; e `torres_owner`
não deve ficar disponível para um agendador. A migration `grant-auth-maintenance-cleanup` concede, por coluna:

| Tabela | Privilégio |
|---|---|
| `iam.auth_attempts`, `iam.mfa_challenges`, `iam.mfa_totp_factors` | `DELETE` e `SELECT` só das colunas usadas na seleção |
| `iam.mfa_totp_factors` | `UPDATE (status)`, para encerrar o cadastro pendente antigo |
| `iam.mfa_challenges` | `UPDATE (id)`, exigido pelo `FOR UPDATE SKIP LOCKED` |
| `iam.sessions`, `iam.session_mfa_elevations` | `SELECT` só da referência ao desafio, para preservar os que são prova |

Nada de e-mail, hash, segredo ou auditoria. Gatilhos recusam (42501), mesmo com SQL direto, apagar ou alterar o que está
abaixo da retenção mínima: para esse papel, janela de login ainda não vencida e cadastros com menos de 7 dias; para
**qualquer** papel, janelas `mfa_*`/`reset_*` e desafios vencidos há menos de 48 horas.

O grupo precisa existir **antes** das migrations, em todo servidor, inclusive o local:

```sql
CREATE ROLE torres_auth_maintenance NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

-- Testes de integração (tests/server/auth-cleanup.integration.test.ts):
GRANT torres_auth_maintenance TO torres_test WITH INHERIT FALSE, SET TRUE;
```

A rotina recusa trabalhar se o login não for membro só desse grupo (`auth-cleanup-role-guard.ts`).

## Validação pública do laudo: `torres_laudo_verifier` (P1.7.4)

A rota pública `GET /api/v1/vistoria/public/laudos/:code` não tem empresa, e a RLS não deixa a API ver laudo sem o
contexto dela. A busca pelo código é a função `vistoria.verify_laudo_code(text)`, `SECURITY DEFINER`, cujo dono é o
grupo `torres_laudo_verifier` (decisão aprovada: em vez de afrouxar a RLS ou os privilégios de `torres_runtime`). Na
migration `create-vistoria-laudo-verification`, o grupo recebe só:

- `USAGE` nos esquemas `tenancy` e `vistoria`;
- `SELECT` por coluna: em `vistoria.inspection_laudos` (`tenant_id`, `inspection_id`, `laudo_number`,
  `verification_code`, `object_key`, `size_bytes`, `sha256`, `issued_at`), em `vistoria.inspections` (`tenant_id`,
  `id`, `inspection_date`, `deleted_at`) e em `tenancy.tenants` (`id`, `display_name`);
- duas políticas de leitura exclusivas dele (`TO torres_laudo_verifier`); na vistoria, só as que têm laudo;
- `CREATE` em `vistoria` **só** durante a transferência da função (`ALTER FUNCTION ... OWNER TO`), revogado em
  seguida na mesma transação (exigência do PostgreSQL para quem não é superusuário).

`EXECUTE` da função: revogado de `PUBLIC`, concedido só a `torres_runtime`. Nada de cliente, placa, chassi,
responsável, contas, sessões, fotos, checklist ou eventos. Ninguém entra com esse papel (`NOLOGIN`).

**Por que o papel de migrations precisa de `SET`:** quem não é superusuário só transfere um objeto a outro dono se
puder assumir esse papel, e só remove um objeto que pertence a ele assumindo-o (o Down faz `SET LOCAL ROLE` para o
`DROP FUNCTION`, dentro da transação da migration). `INHERIT FALSE`: o papel de migrations não herda nada do grupo.

Provisionamento (uma vez por servidor, **antes** das migrations; a migration falha sem o grupo ou sem o `SET`, e toda
suíte que aplica todas as migrations num banco temporário depende dele). Conectado como administrador do cluster:

```sql
CREATE ROLE torres_laudo_verifier NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

-- Papel que executa as migrations: pode ASSUMIR o grupo, sem herdar.
GRANT torres_laudo_verifier TO torres_homolog_mfa WITH INHERIT FALSE, SET TRUE;  -- runner de homologação
-- GRANT torres_laudo_verifier TO torres_test WITH INHERIT FALSE, SET TRUE;      -- se usar o papel torres_test
-- Local (torres_dev): o usuário do container é superusuário; não precisa do GRANT.
-- Produção (quando houver): GRANT torres_laudo_verifier TO torres_owner WITH INHERIT FALSE, SET TRUE;

-- Conferência (somente leitura):
SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
  FROM pg_roles WHERE rolname = 'torres_laudo_verifier';
SELECT m.rolname AS membro, a.inherit_option, a.set_option
  FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.roleid
 WHERE g.rolname = 'torres_laudo_verifier';               -- só o papel de migrations: f, t
```

Remoção (só depois de reverter a migration em **todos** os bancos do servidor; com a função ainda existente em algum
banco, `DROP ROLE` falha):

```sql
REVOKE torres_laudo_verifier FROM torres_homolog_mfa;
DROP ROLE torres_laudo_verifier;
```

A verificação de inicialização da API continua valendo: `torres_app` não pode ser dono nem membro do dono de nenhuma
função (`object_owner`), então o papel da API nunca é `torres_laudo_verifier`.

## Produção (automatizado em `infra/production`; nenhum servidor real provisionado)

PostgreSQL **autogerenciado em Docker**, num servidor próprio (não é o PostgreSQL gerenciado do provedor). O
superusuário da imagem existe e é responsabilidade nossa: não há um administrador do provedor no lugar dele.

### Papéis e responsabilidades

| Papel | Tipo | Responsabilidade | Não faz |
|---|---|---|---|
| `postgres` | superusuário do container | Criar papéis e o banco; backup e restauração; emergência. Só pelo próprio servidor, sem acesso pela rede | Nunca é usado pela API, pela manutenção ou pelas migrations |
| `torres_owner` | login | **Só** `migrate:remote` e `admin:remote`. Dono do banco, dos esquemas, das tabelas e das funções (menos a do laudo) | Não atende a API, não roda o seed, não faz backup |
| `torres_runtime` | grupo (`NOLOGIN`) | Privilégios de dados da API | Não é dono de nada |
| `torres_app` | login | API (`DATABASE_URL`); membro só de `torres_runtime` | Não altera estrutura |
| `torres_maintenance` | grupo (`NOLOGIN`) | Privilégios da limpeza das fotos | Nunca é membro de `torres_runtime` |
| `torres_photo_maintenance` | login | Rotina de limpeza das fotos (`MAINTENANCE_DATABASE_URL`); membro só de `torres_maintenance` | Não lê vistorias, contas ou sessões |
| `torres_auth_maintenance` | grupo (`NOLOGIN`) | Privilégios da limpeza da autenticação | Nunca é membro de outro grupo |
| `torres_auth_cleanup` | login | Limpeza da autenticação (`AUTH_CLEANUP_DATABASE_URL`); membro só de `torres_auth_maintenance` | Não lê e-mails, hashes, segredos ou auditoria |
| `torres_laudo_verifier` | grupo (`NOLOGIN`) | Dono de `vistoria.verify_laudo_code` | Nenhum login é membro, exceto `torres_owner`, só com `SET` |

Só `postgres` pode ter `SUPERUSER`, `BYPASSRLS`, `CREATEDB`, `CREATEROLE` ou `REPLICATION`. Os demais são recusados
pelas verificações da API, da manutenção e de `migrate:remote` se os tiverem.

### Uso de `torres_owner`

A senha existe só no ambiente do processo que executa `migrate:remote` ou `admin:remote`, e só durante a execução. O comando confere o
papel antes de escrever e recusa se ele não for o dono do banco, tiver atributo administrativo ou não puder assumir
`torres_laudo_verifier`.

**Não serve para `pg_dump`.** As tabelas de `vistoria` têm `FORCE ROW LEVEL SECURITY`, que vale também para o dono. O
`pg_dump` desliga a RLS da sessão (`row_security = off`) e, por isso, falha com erro nessas tabelas. Usar
`--enable-row-security` é pior: o comando termina com sucesso e o backup sai **sem** as linhas que a política esconde.
O backup precisa de um papel que ignore a RLS (o superusuário, pelo próprio servidor). O procedimento é definido em
etapa própria.

### Provisionamento

Feito por `infra/production/postgres/provision-roles.sh` (`docs/backend-production-infra.md`, "Primeira subida"), que é
idempotente, tira a senha de cada login do segredo com a URL do processo e recusa pertencimento de papel fora do previsto. O
equivalente manual, como `postgres`, no próprio servidor, com as senhas no prompt oculto (`\password`):

```sql
CREATE ROLE torres_runtime        NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE torres_maintenance    NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE torres_auth_maintenance NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE torres_laudo_verifier NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

CREATE ROLE torres_owner             LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE torres_app               LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT;
CREATE ROLE torres_photo_maintenance LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT;
CREATE ROLE torres_auth_cleanup      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT;
\password torres_owner
\password torres_app
\password torres_photo_maintenance
\password torres_auth_cleanup

GRANT torres_runtime        TO torres_app               WITH INHERIT TRUE,  SET FALSE;
GRANT torres_maintenance    TO torres_photo_maintenance WITH INHERIT TRUE,  SET FALSE;
GRANT torres_auth_maintenance TO torres_auth_cleanup    WITH INHERIT TRUE,  SET FALSE;
GRANT torres_laudo_verifier TO torres_owner             WITH INHERIT FALSE, SET TRUE;

CREATE DATABASE <banco> OWNER torres_owner;
REVOKE CONNECT, TEMPORARY ON DATABASE <banco> FROM PUBLIC;
GRANT CONNECT ON DATABASE <banco> TO torres_app, torres_photo_maintenance, torres_auth_cleanup;
```

`CREATE` em `public` já é negado a `PUBLIC` desde o PostgreSQL 15; a verificação da API acusa `admin_privileges` se não
estiver assim. `torres_owner` cria a tabela de histórico em `public` por ser o dono do banco.

### Conexões

- **TLS obrigatório.** Com `NODE_ENV=production`, a API recusa iniciar sem `DATABASE_TLS=verify`, a manutenção sem
  `MAINTENANCE_DATABASE_TLS=verify`, a limpeza da autenticação sem `AUTH_CLEANUP_DATABASE_TLS=verify`, e
  `migrate:remote` e `admin:remote` sem `MIGRATION_DATABASE_TLS=verify` e a CA. Cada processo
  valida a própria variável. `verify` confere a cadeia do certificado e o nome do host, então o certificado do servidor
  precisa conter o nome DNS usado na URL.
- **Uma credencial por processo:** a API recebe só `DATABASE_URL`; a manutenção, só `MAINTENANCE_DATABASE_URL`; a
  limpeza da autenticação, só `AUTH_CLEANUP_DATABASE_URL`; migrations e administração inicial, só `MIGRATION_DATABASE_URL`.
- **Migrations:** só por `migrate:remote`, com confirmação do plano e sem `down` (`docs/backend-migrations.md`,
  "Migrations remotas"). Os comandos locais continuam aceitando apenas destinos locais.
