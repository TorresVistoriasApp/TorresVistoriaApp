# Seed de conta de desenvolvimento (P1.4.3.4c.7)

Cria uma conta para testar o login do modo Torres no **PostgreSQL local
`torres_dev`**. Não serve para teste automatizado, staging nem produção, e
recusa qualquer outro destino.

- CLI: `server/scripts/seed-dev-account.ts`
- Lógica: `server/scripts/seed-dev-account-core.ts`

`server/scripts/` fica fora de `server/tsconfig.json` (`include: src/**`), então
o seed **não entra no build `dist` da API**. O typecheck do backend o alcança
pelos testes.

## Pré-requisitos

1. PostgreSQL local de pé: `npm run api:db:status`, ou `npm run api:db:up`.
2. `server/.env` com:
   - `NODE_ENV=development`;
   - `MIGRATION_DATABASE_URL` apontando para `127.0.0.1:55432/torres_dev` com o papel
     administrativo (dono da estrutura). **P1.5.1:** o seed grava em `iam` e `tenancy`, o que o papel
     de execução da API não pode; por isso usa a conexão de migrations e **nunca** a `DATABASE_URL`
     (sem `MIGRATION_DATABASE_URL`, o seed é recusado). Ver `docs/backend-database-roles.md`;
   - `MIGRATION_DATABASE_TLS=disable`.
3. Todas as migrations aplicadas: `npm run api:migrate:status`.
4. Um terminal interativo (PowerShell ou Windows Terminal). Pipe, arquivo e
   redirecionamento são recusados.

## Uso

Na pasta `server/`. O comando lê `server/.env` como a API, e as variáveis do
processo têm precedência:

```powershell
cd server

# Membro de UMA empresa → o login abre direto na área da empresa
node --env-file-if-exists=.env scripts/seed-dev-account.ts --email dev@exemplo.test --tenant "Empresa Dev A:SUPER_ADMIN"

# Membro de DUAS empresas → o login pede a seleção de empresa (e permite testar a troca)
node --env-file-if-exists=.env scripts/seed-dev-account.ts --email dev2@exemplo.test --tenant "Empresa Dev A:SUPER_ADMIN" --tenant "Empresa Dev B:INSPECTOR"

# Administrador da plataforma (conta separada, sem empresa)
node --env-file-if-exists=.env scripts/seed-dev-account.ts --email admin@exemplo.test --platform-admin
```

O seed:

1. mostra só a classificação do destino (`PostgreSQL local (loopback), porta
   55432, banco torres_dev`) e o resumo do que vai criar;
2. pede a senha e a confirmação **sem eco**;
3. pede para digitar `sim`, e só então grava;
4. imprime o e-mail e os UUIDs criados.

Não há script no `package.json`, por decisão desta etapa.

## O que é criado (uma transação)

| Tabela | Valores |
|---|---|
| `iam.accounts` | `id` = `randomUUID()`; e-mail com `trim` e minúsculas; `password_hash` gerado pelo hasher oficial (`createPasswordHasher`, Argon2id, mesma política da API); `password_algo='argon2id'`; `status='active'`; `password_changed_at=now()` |
| `tenancy.tenants` | uma ou duas empresas, `status='active'`, `display_name` informado |
| `iam.memberships` | um vínculo por empresa, papel `SUPER_ADMIN` ou `INSPECTOR`, `status='active'` |
| `iam.platform_admins` | só com `--platform-admin`: `status='active'`, `granted_by` nulo; a conta não recebe vínculos |

Nada é gravado em `iam.sessions`, `iam.auth_attempts` nem `iam.auth_events`:
esses registros pertencem ao fluxo normal de login.

Em `development`, `SUPER_ADMIN` e `PLATFORM_ADMIN` entram sem MFA. Em
produção os dois seriam recusados, conforme a política do backend.

## Proteções

- **Ambiente:** `NODE_ENV` precisa ser exatamente `development`. A configuração
  é validada por `loadConfig()`.
- **Destino:**
  - `assertLocalDatabaseTarget()`: só `localhost`, `127.0.0.1` ou `::1`, sem
    parâmetros que troquem o host;
  - porta `55432`;
  - banco exatamente `torres_dev`. Qualquer nome com `test` é recusado como
    banco de teste.
- **Migrations:** todas aplicadas, sem pendentes nem órfãs (verificação só de
  leitura) antes de qualquer escrita.
- **Sem substituir contas:** e-mail existente é recusado antes de pedir a senha
  e de novo dentro da transação. Não há upsert.
- **Coerência:** `--platform-admin` não pode ser combinado com `--tenant`.
  Papéis aceitos: só `SUPER_ADMIN`/`INSPECTOR`. Nomes de empresa seguem a
  regra de `display_name` e precisam ser diferentes entre si.
- **Senha:**
  - só por terminal interativo oculto (modo bruto, sem eco); Ctrl+C cancela;
  - recusada por argumento (`--password`, `--senha`, `-p`…), por pipe ou sem TTY;
  - não pode ser vazia, tem no máximo 1.024 bytes UTF-8 e precisa ser igual à
    confirmação;
  - só passa a `hasher.hash()`.
- **Confirmação explícita:** é preciso digitar `sim` antes da transação.
  Qualquer outra resposta não grava nada.
- **Transação única:** qualquer erro → `ROLLBACK`.
- **Saída:**
  - só e-mail e UUIDs;
  - recusas com mensagens fixas;
  - erros inesperados só com nome e código do PostgreSQL, porque as mensagens
    do driver podem citar valores da linha, inclusive o hash.

## Testes

| Arquivo | O que cobre |
|---|---|
| `tests/server/seed-dev-account.test.ts` | sem banco: argumentos, ambiente, destino (remoto, teste, nome, porta, host trocado), migrations, TTY, leitura oculta, limites da senha, confirmação, e-mail duplicado, transação e `ROLLBACK`, saídas sem segredos, fluxo completo com dublês |
| `tests/server/seed-dev-account.integration.test.ts` | PostgreSQL real, **só em banco temporário** `torres_logintest_<aleatório>`, nunca `torres_dev`: gravação, constraints, `ROLLBACK` e login real (uma empresa, duas empresas e `PLATFORM_ADMIN`) |

O teste de integração roda só com `TORRES_TEST_DATABASE_URL` (veja
`docs/backend-migrations.md`). Sem ela, é ignorado. Ele exercita a transação
diretamente, porque os guardas de destino exigem `torres_dev` e por isso são
cobertos pelo teste sem banco.
