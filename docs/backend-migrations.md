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
| CLI local | `server/src/migrate.ts` |
| CLI e proteções de production | `server/src/migrate-remote.ts`, `server/src/infra/database/remote-migrations.ts` |
| Manifesto SHA-256 | `server/migrations.manifest.json` |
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
| `npm run api:migrate:manifest` | Registra as migrations novas no manifesto SHA-256 (não acessa banco) |
| `npm run api:migrate:remote -- status` / `up --plan <id>` | Production; ver "Migrations remotas" |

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

## Proteção dos comandos locais

`npm run api:migrate*` aceita **somente um PostgreSQL local**. Antes de abrir qualquer
conexão, `assertLocalDatabaseTarget`:

1. exige `MIGRATION_DATABASE_URL` válida, com esquema `postgres://` ou `postgresql://` e nome de banco;
2. aceita **somente** os hosts `localhost`, `127.0.0.1` e `::1` — qualquer outro (Supabase,
   pooler, IP privado, outro endereço de loopback, subdomínio parecido) é recusado;
3. recusa os parâmetros `host`, `hostaddr` e `service` na URL, que o driver `pg` usaria para
   trocar o destino real (ex.: `...@localhost/db?host=remoto`).

**Não existe opção para desligar essa proteção** (flags como `--force` ou `--allow-remote`
são ignoradas e o destino continua sendo verificado). Production usa outro comando, com proteções
próprias ("Migrations remotas").

As mensagens de recusa nunca contêm URL, usuário ou senha. O processo termina com código 1.

## Criar uma nova migration

```bash
npm run api:migrate:create -- add-sessions-product
```

Nomes: 3 a 61 caracteres, minúsculos, dígitos, `-` ou `_`. O prefixo é o horário UTC atual ou, se a última
migration tiver um prefixo no futuro, 1 ms depois dela: a nova sempre fica por último. Depois:

- escreva o bloco `-- Up Migration` e o `-- Down Migration` correspondente;
- o `down` deve remover **somente** o que o `up` criou, sem `CASCADE`;
- registre-a no manifesto quando terminar: `npm run api:migrate:manifest`;
- nunca edite uma migration já aplicada em outro ambiente: crie uma nova;
- não inclua dados de demonstração nem dados reais.

## Verificar o histórico

```bash
npm run api:migrate:status
```

Saída: `[aplicada]` (com data), `[pendente]` ou `[sem arquivo]` (registrada no banco, mas o
arquivo não existe — investigue antes de prosseguir).

## Reverter (só no banco local)

```bash
npm run api:migrate:down               # a mais recente
npm run api:migrate:down -- --count 2  # as duas mais recentes
```

`npm run api:db:reset` **não** é a forma de reverter migrations: ele apaga o volume do banco
local inteiro.

## Manifesto SHA-256

O histórico do banco guarda só nomes: ele não percebe uma migration editada depois de aplicada.
`server/migrations.manifest.json` registra o SHA-256 de cada arquivo, em ordem.

- O hash é do texto com fim de linha LF: um checkout com CRLF no Windows não o altera. O manifesto fica fora de
  `server/migrations/` porque o runner tenta carregar todo arquivo daquele diretório.
- Depois de terminar uma migration nova: `npm run api:migrate:manifest`. O comando não acessa banco e só
  **acrescenta** entradas no fim; se uma migration registrada foi alterada ou removida, ele recusa.
- Enquanto a migration nova ainda não saiu da sua máquina, você pode corrigi-la: remova a entrada dela (a última) do
  manifesto e registre de novo. Depois de aplicada em outro ambiente, nunca: crie outra.
- `tests/server/migration-manifest.test.ts` falha se uma migration existente for alterada ou removida, ou se faltar
  registro. As 30 originais também têm um digest fixo no teste, para que regenerar o manifesto não esconda a edição.
- `migrate:remote` recusa executar, antes de conectar, se arquivos e manifesto não corresponderem exatamente.

## Migrations remotas (production)

Comando próprio, `server/src/migrate-remote.ts`; os comandos locais continuam recusando destino remoto. Nunca roda
sozinho: nem a API nem o deploy o chamam.

| Comando | O que faz |
|---|---|
| `npm run api:migrate:remote -- status` | Confere destino e papel, lista as pendentes e mostra o identificador do plano. Somente leitura (transação `READ ONLY`) |
| `npm run api:migrate:remote -- up --plan <identificador>` | Aplica exatamente o plano mostrado por `status` |

### Ambiente

Todas são obrigatórias, exceto as duas últimas. Nenhuma tem alternativa. O comando não lê `.env`: as variáveis vêm do
ambiente do processo. Não digite a URL na linha de comando (fica no histórico do shell); prefira
`MIGRATION_DATABASE_URL_FILE` (`docs/backend-production-config.md`).

| Variável | Valor |
|---|---|
| `NODE_ENV` | `production` |
| `MIGRATION_DATABASE_URL` | URL com o papel `torres_owner`, senha e nome DNS do servidor, **sem** parâmetros (`?...`) |
| `MIGRATION_DATABASE_TLS` | `verify` |
| `MIGRATION_DATABASE_TLS_CA_FILE` | caminho absoluto do PEM da CA que assina o certificado do servidor |
| `MIGRATION_EXPECTED_HOST`, `MIGRATION_EXPECTED_PORT`, `MIGRATION_EXPECTED_DATABASE` | o destino pretendido, declarado à parte e comparado com a URL |
| `MIGRATION_LOCK_TIMEOUT_MS` | espera máxima por uma trava de tabela: 1000 a 60000 (padrão 10000) |
| `MIGRATION_DATABASE_CONNECT_TIMEOUT_MS` | prazo de conexão |

São recusados, antes de conectar: loopback, IP e nome sem domínio; destino diferente do declarado; `DATABASE_URL` ou
`MAINTENANCE_DATABASE_URL` no ambiente, mesmo vazias ou por `_FILE`, e qualquer outro segredo da aplicação; variáveis `PG*` e `NODE_PG_FORCE_NATIVE`, que o driver usaria
para completar ou trocar a conexão.

### Procedimento

1. Faça e confira um backup. Em production não há `down`.
2. Rode `status`. Confira a lista de pendentes e o SHA-256 de cada uma com o que foi revisado.
3. Rode `up --plan <identificador>` com o identificador mostrado.
4. Rode `status` de novo: nenhuma pendente.

O identificador é um SHA-256 do destino (host, porta e banco) e das pendentes (nome, ordem e conteúdo). Se algo mudar
entre os dois comandos, `up` recusa e é preciso rodar `status` outra vez.

### O que `up` garante

| Garantia | Como |
|---|---|
| Destino e papel certos | Antes de qualquer escrita, confere o banco, `session_user = current_user = torres_owner`, a propriedade do banco, a ausência de privilégios administrativos, os quatro grupos e a permissão de `SET` para `torres_laudo_verifier` |
| Executa o que foi confirmado | Os arquivos são lidos uma vez, conferidos com o manifesto e executados dessa cópia em memória; trocar um arquivo durante a execução não tem efeito |
| Sem execução simultânea | A trava consultiva do runner é obtida **antes** da conferência e mantida até o fim; vale também contra o comando local |
| Atomicidade | Uma transação por migration, em ordem; o histórico é relido antes de cada uma |
| Não enfileira a API | `lock_timeout`: se a tabela estiver em uso, a migration falha em vez de esperar indefinidamente |
| Sem segredos na saída | Só nomes de migration, categorias e códigos de erro; nunca URL, usuário, senha ou mensagem do driver |

### Se falhar no meio

As migrations anteriores à que falhou **ficam aplicadas**; a mensagem diz quais. Rode `status`: ele mostra o estado
real (inclusive se a conexão caiu durante a confirmação) e um plano novo. Corrija a causa (por exemplo, `55P03` é o
`lock_timeout`) e confirme o plano novo.

### Sem `down`

`migrate:remote down` é recusado sempre. O `down` apaga estrutura e, com ela, dados. Em production, corrija com uma
migration nova ou restaure um backup.

### Migrations que alteram dados

`torres_owner` está sujeito à RLS (`FORCE`) nas tabelas de `vistoria`: um `UPDATE` sem o contexto da empresa afeta
**zero linhas, sem erro**. Uma migration desse tipo precisa definir o contexto ou conferir a quantidade de linhas.

## Testes

| Arquivo | O que cobre | Banco |
|---|---|---|
| `tests/server/migrations.test.ts` | Proteção de destino, opções do runner, CLI (inclusive: só `MIGRATION_DATABASE_URL`, sem fallback para `DATABASE_URL`, e recusa da mesma conta nas duas), formato dos arquivos | Nenhum |
| `tests/server/migration-manifest.test.ts` | Manifesto × arquivos, normalização de fim de linha, prefixo das migrations novas | Nenhum |
| `tests/server/remote-migrations.test.ts` | `migrate:remote`: cada recusa sem nenhuma escrita, plano, trava, alterações durante a execução, `down`, ausência de credenciais na saída (runner real, cliente falso) | Nenhum |
| `tests/server/admin-provisioning-migrations.test.ts` | Migrations da auditoria administrativa e do papel da limpeza, pelo texto | Nenhum |
| `tests/server/admin-mfa-reset-migrations.test.ts` | Migrations da recuperação administrativa do MFA e da retenção, pelo texto | Nenhum |
| `tests/server/mfa-bootstrap-consumption-migration.test.ts` | Migration da auditoria do consumo do bootstrap, pelo texto | Nenhum |
| `tests/server/remote-admin.test.ts`, `tests/server/auth-cleanup.test.ts` | Administração inicial e limpeza da autenticação: recusas sem escrita, transação, trava, vazamentos | Nenhum |
| `tests/server/admin-mfa-reset.integration.test.ts` | Recuperação de MFA normal e emergencial, segundo administrador, Up/Down/Up das duas migrations | PostgreSQL local real |
| `tests/server/remote-admin.integration.test.ts`, `tests/server/auth-cleanup.integration.test.ts` | Os mesmos fluxos no banco real (exigem o papel `torres_auth_maintenance`) | PostgreSQL local real |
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
