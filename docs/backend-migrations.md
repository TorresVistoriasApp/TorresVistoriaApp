# Migrations do backend (PostgreSQL independente)

Migrations SQL versionadas do banco do backend próprio (`server/`), executadas com
`node-pg-migrate` 9.0.0. **Não têm relação com `supabase/migrations/`**, que continua
sendo o histórico do Supabase (ambiente de referência durante a transição).

> **Migrations nunca rodam automaticamente.** A API não aplica nada no startup.
> Toda execução é explícita, pelos comandos abaixo.

## Onde ficam

| Item | Local |
|---|---|
| Arquivos | `server/migrations/<YYYYMMDDHHmmssSSS>_<nome>.sql` (prefixo UTC de 17 dígitos) |
| Runner e proteções | `server/src/infra/database/migrations.ts` |
| CLI | `server/src/migrate.ts` |
| Histórico no banco | `public.pgmigrations` (`id`, `name`, `run_on`) |

Cada arquivo tem exatamente dois blocos, separados pelos marcadores:

```sql
-- Up Migration
CREATE ...;

-- Down Migration
DROP ...;
```

## Comandos (na raiz do repositório)

| Comando | O que faz |
|---|---|
| `npm run api:migrate` | Aplica todas as migrations pendentes |
| `npm run api:migrate:status` | Lista arquivos × histórico (somente leitura, não usa lock) |
| `npm run api:migrate:down` | Reverte **uma** migration (a mais recente) |
| `npm run api:migrate:down -- --count 2` | Reverte as N mais recentes |
| `npm run api:migrate:create -- <nome>` | Cria um arquivo vazio com os marcadores (não acessa banco) |

**P1.5.1:** as migrations usam uma conexão **própria**, com o papel dono da estrutura:
`MIGRATION_DATABASE_URL` (com `MIGRATION_DATABASE_TLS`, `MIGRATION_DATABASE_TLS_CA_FILE` e
`MIGRATION_DATABASE_CONNECT_TIMEOUT_MS`), lida de `server/.env` (ignorado pelo Git) ou do ambiente
por `loadMigrationConfig`. A `DATABASE_URL` é da API (papel de execução restrito) e **nunca** é
usada aqui, nem como alternativa: sem `MIGRATION_DATABASE_URL` o comando falha. As duas não podem
apontar para a mesma conta. O comando sempre informa o destino verificado (`host:porta`), nunca a
URL nem credenciais. Papéis, privilégios e provisionamento: `docs/backend-database-roles.md`.

A migration `grant-runtime-role-privileges` exige que o papel de grupo `torres_runtime` já exista
(provisionamento manual). Sem ele, ela falha sem alterar nada.

### Pré-requisito: PostgreSQL local

```bash
npm run api:db:up        # sobe infra/postgres/compose.yaml (só 127.0.0.1:55432)
npm run api:db:status
```

Em `server/.env`:

```
NODE_ENV=development
# Migrations e seed: papel dono da estrutura (usuário do container local).
MIGRATION_DATABASE_URL=postgresql://torres_local:SUA_SENHA_LOCAL@127.0.0.1:55432/torres_dev
MIGRATION_DATABASE_TLS=disable
# API: papel de execução restrito (ver docs/backend-database-roles.md).
DATABASE_URL=postgresql://torres_app:SENHA_DO_PAPEL_DA_API@127.0.0.1:55432/torres_dev
DATABASE_TLS=disable
```

## Garantias do runner

| Garantia | Como |
|---|---|
| Só banco local | Host precisa ser exatamente `localhost`, `127.0.0.1` ou `::1` (ver abaixo) |
| Sem execução simultânea | Advisory lock do PostgreSQL (`pg_try_advisory_lock`); se outro processo estiver migrando, falha na hora |
| Ordem | Recusa uma migration nova cujo prefixo seja anterior a uma já aplicada |
| Atomicidade | Uma transação por migration: se falhar, nada daquela migration fica aplicado |
| Rollback seguro | `down` reverte 1 por padrão, nunca "todas" sem `--count` |
| Sem segredos na saída | Mensagens do runner passam por máscara de credenciais |

Essas opções são fixas no código (`buildRunnerOptions`) e não podem ser relaxadas por
variável de ambiente ou argumento.

## Proteção contra bancos remotos

Nesta fase, **o único destino aceito é um PostgreSQL local**. Antes de abrir qualquer
conexão, `assertLocalDatabaseTarget`:

1. exige `MIGRATION_DATABASE_URL` válida, com esquema `postgres://` ou `postgresql://` e nome de banco;
2. aceita **somente** os hosts `localhost`, `127.0.0.1` e `::1` — qualquer outro (Supabase,
   pooler, IP privado, outro endereço de loopback, subdomínio parecido) é recusado;
3. recusa os parâmetros `host`, `hostaddr` e `service` na URL, que o driver `pg` usaria para
   trocar o destino real (ex.: `...@localhost/db?host=remoto`).

**Não existe opção para desligar essa proteção** (flags como `--force` ou `--allow-remote`
são ignoradas e o destino continua sendo verificado). Liberar staging/produção exigirá uma
decisão própria, com um mecanismo novo e revisado — não uma variável de "bypass".

As mensagens de recusa nunca contêm URL, usuário ou senha. O processo termina com código 1.

## Criar uma nova migration

```bash
npm run api:migrate:create -- add-sessions-product
```

Nomes: 3 a 61 caracteres, minúsculos, dígitos, `-` ou `_`. Depois:

- escreva o bloco `-- Up Migration` e o `-- Down Migration` correspondente;
- o `down` deve remover **somente** o que o `up` criou, sem `CASCADE`;
- nunca edite uma migration já aplicada em outro ambiente: crie uma nova;
- não inclua dados de demonstração nem dados reais.

## Verificar o histórico

```bash
npm run api:migrate:status
```

Saída: `[aplicada]` (com data), `[pendente]` ou `[sem arquivo]` (registrada no banco, mas o
arquivo não existe — investigue antes de prosseguir).

## Reverter

```bash
npm run api:migrate:down               # a mais recente
npm run api:migrate:down -- --count 2  # as duas mais recentes
```

`npm run api:db:reset` **não** é a forma de reverter migrations: ele apaga o volume do banco
local inteiro.

## Testes

| Arquivo | O que cobre | Banco |
|---|---|---|
| `tests/server/migrations.test.ts` | Proteção de destino, opções do runner, CLI (inclusive: só `MIGRATION_DATABASE_URL`, sem fallback para `DATABASE_URL`, e recusa da mesma conta nas duas), formato dos arquivos | Nenhum |
| `tests/server/runtime-grants-architecture.test.ts` | Privilégios de `torres_runtime` pelo texto das migrations: toda tabela nova precisa de decisão de GRANT; nada de `GRANT ALL`, `DELETE`, `TRUNCATE`, `OWNER TO`, `PUBLIC` ou criação de papel | Nenhum |
| `tests/server/database-roles.test.ts` | Separação das conexões (API × migrations), verificação do papel de execução na inicialização (falha fechada) | Nenhum |
| `tests/server/migrations.integration.test.ts` | Aplicar, estrutura, restrições, concorrência, lock, ordem, rollback e reaplicação | PostgreSQL local real |
| `tests/server/runtime-role.integration.test.ts` | Papel de execução restrito no banco real: privilégios mínimos, RLS, troca de papel e a API inteira só com os privilégios concedidos | PostgreSQL local real |

Os testes de integração só rodam com `TORRES_TEST_DATABASE_URL` apontando para o PostgreSQL local,
com o papel de **teste** `torres_test` (sem `SUPERUSER`, `BYPASSRLS` e `CREATEROLE`; com `CREATEDB`
para criar os bancos temporários). Eles **não alteram o `torres_dev`**: cada suíte cria um banco
temporário `torres_<prefixo>test_<aleatório>` no mesmo servidor e o remove ao final. Sem a variável,
são ignorados (como no CI).

**Não** monte essa variável com o usuário administrativo do container (`POSTGRES_USER` de
`infra/postgres/.env`): ele é superusuário, e as pré-condições dos testes o recusam. O fluxo oficial
é o wrapper de validação, que:

- pede a senha de `torres_test` só por prompt oculto (`Read-Host -AsSecureString`), sem gravá-la;
- fixa o destino (`127.0.0.1:55432`, banco administrativo `postgres`, usuário `torres_test`) e
  recusa qualquer outro;
- executa as suítes por um runner com trava (advisory lock), conferência dos papéis antes dos testes,
  comparação dos bancos antes/depois (o `torres_dev` precisa manter OID e contadores de escrita) e log
  mascarado;
- remove a variável e as cópias da senha ao final, com sucesso, falha ou interrupção.

Os papéis de teste e de execução precisam estar provisionados antes (`docs/backend-database-roles.md`,
seção "Testes de integração"). Nenhuma senha é documentada aqui.

## Esquema `iam` (primeira migration)

`20261201183951375_create-iam-schema.sql` cria, vazias:

| Tabela | Papel | Exclusão da conta |
|---|---|---|
| `iam.accounts` | Identidade central (e-mail normalizado e único, hash de senha opcional, status, bloqueio temporário). `id` sem default: preservará o `auth.users.id` na migração | — |
| `iam.sessions` | Sessões opacas: só `token_hash` (SHA-256, 32 bytes) | `CASCADE` |
| `iam.one_time_tokens` | Recuperação de senha, verificação de e-mail, convite | `CASCADE` |
| `iam.auth_events` | Auditoria sem credenciais nem dados digitados | `SET NULL` (evento preservado) |
| `iam.auth_attempts` | Contadores por janela (`INSERT … ON CONFLICT`) | Sem vínculo (chave é hash) |
