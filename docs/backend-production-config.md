# Configuração e segredos por processo (production)

Cada processo recebe só o que usa. A validação está em `server/src/config/env.ts`; a leitura dos segredos, por
variável ou por arquivo, em `server/src/config/secrets.ts`. Este documento não contém valores reais.

## Segredos

| Segredo | Processo | Validação do conteúdo |
|---|---|---|
| `DATABASE_URL` | API | URL `postgres://`, sem parâmetros de TLS |
| `MAINTENANCE_DATABASE_URL` | manutenção de fotos | idem |
| `AUTH_CLEANUP_DATABASE_URL` | limpeza da autenticação | idem |
| `MIGRATION_DATABASE_URL` | migrations e administração inicial | idem; nos comandos remotos, também destino, papel e nenhum parâmetro |
| `R2_ACCESS_KEY_ID` | API e manutenção | 16 a 128 letras ou dígitos |
| `R2_SECRET_ACCESS_KEY` | API e manutenção | 16 a 256 caracteres, sem espaços |
| `AUTH_RATE_LIMIT_HMAC_KEY` | API | base64 ou base64url, ao menos 32 bytes |
| `MFA_ENCRYPTION_KEYS` | API | conjunto versionado, 32 bytes por chave (`docs/backend-mfa.md`) |
| `MFA_RECOVERY_HMAC_KEYS` | API | idem; sem chave em comum com a anterior |

### Por arquivo: `NOME_FILE`

Todos os segredos acima, e só eles, aceitam `NOME_FILE` com o caminho de um arquivo (ex.: `/run/secrets/...`).

- Use a variável **ou** o arquivo. As duas juntas são recusadas, mesmo com valores iguais: não há precedência.
- O caminho é absoluto e aponta para um arquivo comum (link simbólico é seguido), em UTF-8, com até **16 KiB**.
- Só **uma** quebra de linha final (`\n` ou `\r\n`) é removida. O resto do conteúdo não muda na leitura; depois vale a
  mesma validação da variável.
- Arquivo ausente, vazio, ilegível ou grande demais interrompe a inicialização. `NOME_FILE=` (vazia) também é erro.
  `NOME=` (vazia) continua equivalendo a não definida.
- As mensagens citam só a variável e a regra, nunca o conteúdo ou o caminho.
- O arquivo é lido uma vez, na inicialização. Para trocar um segredo, reinicie o processo.
- O processo não confere as permissões do arquivo: deixe-o legível só pelo usuário do processo.

## Matriz por processo

"Aceita `_FILE`" está marcado com **[F]**.

| | API | Manutenção de fotos | Migrations remotas |
|---|---|---|---|
| Comando | `node dist/main.js` | `node dist/photo-maintenance.js` | `node dist/migrate-remote.js status` ou `up --plan <id>` |
| Obrigatórias | `NODE_ENV=production`; `DATABASE_URL` **[F]**; `DATABASE_TLS=verify`; `AUTH_VISTORIA_ORIGINS`; `AUTH_RATE_LIMIT_HMAC_KEY` **[F]**; `MFA_ENCRYPTION_KEYS` **[F]** e `MFA_ENCRYPTION_KEY_VERSION`; `MFA_RECOVERY_HMAC_KEYS` **[F]** e `MFA_RECOVERY_HMAC_KEY_VERSION`; `R2_ENDPOINT`; `R2_BUCKET`; `R2_ACCESS_KEY_ID` **[F]**; `R2_SECRET_ACCESS_KEY` **[F]** | `NODE_ENV=production`; `MAINTENANCE_DATABASE_URL` **[F]**; `MAINTENANCE_DATABASE_TLS=verify`; `R2_ENDPOINT`; `R2_BUCKET`; `R2_ACCESS_KEY_ID` **[F]**; `R2_SECRET_ACCESS_KEY` **[F]** | `NODE_ENV=production`; `MIGRATION_DATABASE_URL` **[F]**; `MIGRATION_DATABASE_TLS=verify`; `MIGRATION_DATABASE_TLS_CA_FILE`; `MIGRATION_EXPECTED_HOST`; `MIGRATION_EXPECTED_PORT`; `MIGRATION_EXPECTED_DATABASE` |
| Opcionais | `AUTH_CONSULTA_ORIGINS`; `DATABASE_TLS_CA_FILE` e demais `DATABASE_*`; `API_*`; `SESSION_*`; `AUTH_LOGIN_*`; `PASSWORD_*`; `R2_REGION`; `R2_TIMEOUT_MS` | `MAINTENANCE_DATABASE_TLS_CA_FILE`; `MAINTENANCE_DATABASE_CONNECT_TIMEOUT_MS`; `MAINTENANCE_DATABASE_STATEMENT_TIMEOUT_MS`; `PHOTO_CLEANUP_*`; `R2_REGION`; `R2_TIMEOUT_MS` | `MIGRATION_LOCK_TIMEOUT_MS`; `MIGRATION_DATABASE_CONNECT_TIMEOUT_MS` |
| Proibidas (a presença recusa a inicialização) | `MAINTENANCE_DATABASE_URL`, `AUTH_CLEANUP_DATABASE_URL`, `MIGRATION_DATABASE_URL` e as variantes `_FILE` | `DATABASE_URL`, `AUTH_CLEANUP_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `AUTH_RATE_LIMIT_HMAC_KEY`, `MFA_ENCRYPTION_KEYS`, `MFA_RECOVERY_HMAC_KEYS` e as variantes `_FILE` | todos os outros segredos da tabela acima e as variantes `_FILE`, mesmo vazias; `PG*`; `NODE_PG_FORCE_NATIVE` |
| Também confere antes de trabalhar | papel do banco (`runtime-role-guard`) | papel do banco (`maintenance-role-guard`) | manifesto, destino, papel e plano (`docs/backend-migrations.md`) |

`DATABASE_TLS_CA_FILE`, `MAINTENANCE_DATABASE_TLS_CA_FILE` e `MIGRATION_DATABASE_TLS_CA_FILE` são caminhos de
certificado público, não variantes `_FILE` de um segredo.

| | Administração inicial | Limpeza da autenticação |
|---|---|---|
| Comando | `node dist/admin-remote.js <comando>` | `node dist/auth-cleanup.js` |
| Obrigatórias | as mesmas das migrations remotas | `NODE_ENV=production`; `AUTH_CLEANUP_DATABASE_URL` **[F]**; `AUTH_CLEANUP_DATABASE_TLS=verify` |
| Opcionais | as das migrations remotas; `PASSWORD_ARGON2_*` e `PASSWORD_HASH_*` (use os valores da API) | `AUTH_CLEANUP_DATABASE_TLS_CA_FILE`; `AUTH_CLEANUP_DATABASE_CONNECT_TIMEOUT_MS`; `AUTH_CLEANUP_DATABASE_STATEMENT_TIMEOUT_MS`; `AUTH_CLEANUP_BATCH_SIZE` (1 a 1000, padrão 500) |
| Proibidas | as das migrations remotas; qualquer outra variável com `PASSWORD`, `PASSWD`, `PASSPHRASE` ou `SENHA` no nome | todos os outros segredos da tabela acima e as variantes `_FILE` |
| Também confere antes de trabalhar | manifesto, destino e papel, como `migrate:remote`; nenhuma migration pendente | papel do banco (`auth-cleanup-role-guard`) |

### Comandos administrativos locais

Nenhum deles é usado em production.

| Comando | Obrigatórias | Aceita `_FILE` | Restrições |
|---|---|---|---|
| `api:migrate`, `api:migrate:status`, `api:migrate:down` | `MIGRATION_DATABASE_URL` | sim | só PostgreSQL local; recusa a mesma conta de `DATABASE_URL`, `MAINTENANCE_DATABASE_URL` ou `AUTH_CLEANUP_DATABASE_URL` |
| `api:migrate:create`, `api:migrate:manifest` | nenhuma | — | não acessam banco |
| Seed de desenvolvimento | `NODE_ENV=development`, `MIGRATION_DATABASE_URL` | sim | só `torres_dev` local (`docs/backend-dev-seed.md`) |

## Administração inicial

`admin:remote` cria o que a API não cria: o primeiro administrador da plataforma, a empresa com seu primeiro
`SUPER_ADMIN` e a autorização de cadastro de MFA. É separado do seed, que continua só local. Execute num terminal
interativo, a partir da mesma versão do código que foi migrada:

```bash
node dist/admin-remote.js status
node dist/admin-remote.js create-platform-admin --email <email>
node dist/admin-remote.js create-tenant --name "<empresa>" --status <trial|active> --admin-email <email>
node dist/admin-remote.js issue-mfa-bootstrap --email <email> [--issued-by <email>] [--ttl-minutes <5 a 1440>] [--replace]
```

Sem build, na raiz do repositório: `npm run api:admin:remote -- status`.

### Ordem do primeiro acesso

1. Provisione os papéis (`docs/backend-database-roles.md`, "Produção") e aplique as migrations com `migrate:remote`.
2. `status`: confirma o destino e mostra quantos administradores, empresas e contas sem MFA existem.
3. `create-platform-admin`: cria a conta e a concessão. Só funciona enquanto não houver nenhum administrador.
4. `issue-mfa-bootstrap --email <administrador>`: emite a autorização emergencial.
5. `create-tenant`: cria a empresa, a conta e o vínculo `SUPER_ADMIN`.
6. Emita a autorização do `SUPER_ADMIN`: `issue-mfa-bootstrap --email <super-admin>`. Se o administrador da plataforma já
   concluiu o cadastro dele, acrescente `--issued-by <administrador>`.
7. Cada pessoa cadastra o próprio MFA com a senha e o código (`docs/backend-mfa.md`, "Primeiro acesso com
   autorização de bootstrap") e depois entra normalmente.

**Em produção ainda não há tela para o passo 7.** A API tem as rotas, mas a tela `/primeiro-acesso` existe só no modo
Torres, que o build de produção recusa. O passo exige a migration `20261227090000003_audit-mfa-bootstrap-consumption`;
sem ela, a confirmação falha sem gravar nada. Emita a autorização só quando a pessoa puder usá-la: ela vence em pouco
tempo.

### Confirmação e senha

- O comando mostra o destino e a operação, e pede a frase exata `<comando> <banco>@<host>`. Qualquer outra resposta
  cancela, sem gravar. Não há opção para pular a confirmação, e `status` não a pede porque só lê.
- Sem terminal interativo, a escrita é recusada antes de conectar.
- A senha é digitada duas vezes, sem eco, com a política da aplicação: ao menos 8 caracteres, com maiúscula, minúscula,
  número e caractere especial. Nunca é aceita por argumento ou variável. Só o hash é gravado.

### O que cada comando recusa

| Comando | Recusa, sem gravar |
|---|---|
| `create-platform-admin` | já existe administrador, mesmo revogado; o e-mail já tem conta (nenhuma conta é promovida) |
| `create-tenant` | já existe empresa com esse nome, sem diferenciar maiúsculas; o e-mail já tem conta |
| `issue-mfa-bootstrap` | conta que não exige bootstrap ou já tem MFA; autorização anterior em aberto, sem `--replace`; falta de `--issued-by` quando algum administrador já tem MFA |

Nenhum comando sobrescreve dados. Repetir depois de concluído é recusado, não duplica. A empresa nasce sem nenhum acesso
para o administrador da plataforma, e vice-versa.

### Código de MFA

- Aparece uma única vez, depois de a gravação ser confirmada. O banco guarda só o SHA-256; se o código se perder, emita
  outro com `--replace`.
- Vale para uma conta, uma vez, por 60 minutos (`--ttl-minutes`, de 5 a 1440). É consumido só quando o cadastro do MFA
  é confirmado; tentativas anteriores não o gastam.
- Entregue por um canal seguro, fora do sistema, e limpe o histórico do terminal. Não redirecione a saída para arquivo.
- `--replace` revoga a autorização em aberto e emite outra na mesma transação. É necessário também quando a anterior
  venceu: ela continua ocupando a vaga. Uma autorização emitida por administrador só pode ser substituída com
  `--issued-by`.
- **Emergencial** (sem `--issued-by`): só enquanto nenhum administrador da plataforma tem MFA. Depois, informe em
  `--issued-by` um administrador com MFA. O nome é declarado por quem executa; o comando não autentica essa pessoa.

### Transação, concorrência e auditoria

- Cada operação é uma transação, que confere tudo de novo com as tabelas travadas. Falha em qualquer passo, inclusive na
  auditoria, desfaz tudo.
- As escritas usam a trava das migrations: uma segunda execução, ou um `migrate:remote`, é recusado.
- Eventos em `iam.auth_events`: `platform_admin_granted`, `tenant_provisioned` (com a empresa), `mfa_bootstrap_issued` e
  `mfa_bootstrap_revoked`. A API não consegue gravar os dois primeiros. O uso do código
  gera `mfa_bootstrap_consumed`, gravado pelo próprio banco. Senha, hash e código nunca entram na auditoria.
- O banco conhece só o papel `torres_owner`, não a pessoa: registre fora do sistema quem executou e por quê.

| Código de saída | Significado | O que fazer |
|---|---|---|
| 0 | Concluído | — |
| 1 | Recusado ou desfeito; nada foi gravado | Corrigir o que a mensagem indica |
| 2 | A conexão caiu durante o COMMIT; pode ter gravado | Executar `status` antes de repetir. Na emissão de MFA o código não foi mostrado: repita com `--replace` |

Não há comando para revogar administrador, trocar senha ou incluir usuários em empresa existente.

## Limpeza da autenticação

`auth-cleanup` faz uma execução e termina. Remove só:

| Dados | Retenção | Fonte |
|---|---|---|
| Janelas de tentativas de **login** (`login_email`, `login_ip`) | até vencerem | `docs/backend-rate-limit.md` |
| Desafios de MFA expirados que não são prova de sessão ou elevação | 7 dias | `docs/backend-mfa.md`, "Limpeza dos desafios" |
| Cadastros de MFA nunca confirmados | 30 dias | `docs/backend-mfa.md`, "Retenção dos cadastros abandonados" |

Os prazos ficam no código e não são configuráveis. Mesmo que o código falhe ou a credencial vaze, um gatilho impede esse
papel de apagar abaixo dos mínimos documentados: 1 dia para desafios, 7 para cadastros. As janelas de tentativas de MFA (`mfa_*`) e de
redefinição de senha (`reset_*`) **não** são removidas: falta definir a retenção delas.

- Cada lote é uma transação; uma falha desfaz só o lote atual, e a próxima execução continua. Repetir é seguro.
- Uma trava impede duas execuções simultâneas: a segunda termina com `skipped`.
- Saída em JSON, uma linha por evento, só com contagens. A última é `AUTH_CLEANUP_FINISHED`.

| Código de saída | Significado | Alertar |
|---|---|---|
| 0 | Concluída, ou outra execução em andamento | não |
| 1 | Não executou: configuração, papel recusado ou banco indisponível | sim |
| 2 | Incompleta: falha em um lote, trava perdida ou retenção não definida | se repetir |

**Agendamento externo.** A API não agenda nada, e nenhum agendador está configurado. Sugestão: uma vez por dia, fora do
horário de pico, num processo próprio só com as variáveis da matriz. Exemplo de linha do cron, a adaptar no servidor:

```cron
30 4 * * * <executar o container da limpeza com: node dist/auth-cleanup.js>
```

## Credenciais que nunca são compartilhadas

- **Banco:** API, manutenção de fotos, limpeza da autenticação e migrations usam contas diferentes. A administração inicial
  usa a conta das migrations, só durante a execução. Quando duas conexões aparecem no mesmo ambiente
  (development e test), a mesma conta é recusada, venha de variável ou de arquivo. Em production a credencial de outro
  processo nem pode estar presente. Por isso um processo não consegue comparar a sua com a dos outros. Se a mesma
  URL for entregue a dois deles, a conferência do papel no banco barra: a manutenção recusa a conta da API e a das
  migrations; a API recusa a das migrations; as migrations só aceitam `torres_owner`. A exceção é a API receber a conta
  da manutenção: ela inicia, mas sem privilégio para contas e sessões, e o login falha.
- **R2:** API e manutenção usam as mesmas variáveis, em processos separados. Crie **um token por processo**, os dois só
  com acesso a este bucket. O código não tem como verificar que são diferentes.
- **Chaves de MFA e de tentativas de login:** cada uma tem uma só finalidade; repetir material é recusado.
- Nenhum segredo de production é usado em outro ambiente.

## Produtos publicados

`AUTH_VISTORIA_ORIGINS` é sempre obrigatória em production. `AUTH_CONSULTA_ORIGINS` só quando o Consulta estiver
publicado. Sem ela, em production, o Consulta fica fechado por inteiro:

- toda rota sob `/api/v1/consulta` responde 404, para leitura e escrita, antes do CSRF e da sessão. Nem uma requisição
  da mesma origem é aceita;
- o CORS não libera nenhuma origem nessas rotas, nem as de `API_CORS_ORIGINS`;
- nenhum cookie de sessão do Consulta é lido ou emitido.

Se a variável for informada sem nenhuma origem válida, a API recusa iniciar: um erro de digitação não vira "não
publicado". `API_CORS_ORIGINS` vale só para rotas fora dos produtos (ex.: `/health`); não inclua nela a origem do
Consulta. Em development e test nada muda: sem origens, a mesma origem continua aceita.

## Pendente em `server/.env.example`

O arquivo não foi aberto nem alterado. Confira se ele tem, e acrescente o que faltar:

- as variantes `_FILE` dos nove segredos;
- `AUTH_CLEANUP_DATABASE_URL`, `AUTH_CLEANUP_DATABASE_TLS`, `AUTH_CLEANUP_DATABASE_TLS_CA_FILE` e `AUTH_CLEANUP_BATCH_SIZE`;
- `MIGRATION_EXPECTED_HOST`, `MIGRATION_EXPECTED_PORT`, `MIGRATION_EXPECTED_DATABASE` e `MIGRATION_LOCK_TIMEOUT_MS`;
- a indicação de que `R2_*` e `MFA_*` são obrigatórias em production, e `AUTH_CONSULTA_ORIGINS`, opcional.

Deixe as variantes `_FILE` comentadas: `NOME_FILE=` vazia é recusada.
