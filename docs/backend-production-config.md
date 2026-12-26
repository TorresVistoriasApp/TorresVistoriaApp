# Configuração e segredos por processo (production)

Cada processo recebe só o que usa. A validação está em `server/src/config/env.ts`; a leitura dos segredos, por
variável ou por arquivo, em `server/src/config/secrets.ts`. Este documento não contém valores reais.

## Segredos

| Segredo | Processo | Validação do conteúdo |
|---|---|---|
| `DATABASE_URL` | API | URL `postgres://`, sem parâmetros de TLS |
| `MAINTENANCE_DATABASE_URL` | manutenção de fotos | idem |
| `MIGRATION_DATABASE_URL` | migrations | idem; no comando remoto, também destino, papel e nenhum parâmetro |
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
| Proibidas (a presença recusa a inicialização) | `MAINTENANCE_DATABASE_URL`, `MIGRATION_DATABASE_URL` e as variantes `_FILE` | `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `AUTH_RATE_LIMIT_HMAC_KEY`, `MFA_ENCRYPTION_KEYS`, `MFA_RECOVERY_HMAC_KEYS` e as variantes `_FILE` | todos os outros segredos da tabela acima e as variantes `_FILE`, mesmo vazias; `PG*`; `NODE_PG_FORCE_NATIVE` |
| Também confere antes de trabalhar | papel do banco (`runtime-role-guard`) | papel do banco (`maintenance-role-guard`) | manifesto, destino, papel e plano (`docs/backend-migrations.md`) |

`DATABASE_TLS_CA_FILE`, `MAINTENANCE_DATABASE_TLS_CA_FILE` e `MIGRATION_DATABASE_TLS_CA_FILE` são caminhos de
certificado público, não variantes `_FILE` de um segredo.

### Comandos administrativos

Nenhum deles é usado em production.

| Comando | Obrigatórias | Aceita `_FILE` | Restrições |
|---|---|---|---|
| `api:migrate`, `api:migrate:status`, `api:migrate:down` | `MIGRATION_DATABASE_URL` | sim | só PostgreSQL local; recusa a mesma conta de `DATABASE_URL` ou `MAINTENANCE_DATABASE_URL` |
| `api:migrate:create`, `api:migrate:manifest` | nenhuma | — | não acessam banco |
| Seed de desenvolvimento | `NODE_ENV=development`, `MIGRATION_DATABASE_URL` | sim | só `torres_dev` local (`docs/backend-dev-seed.md`) |

## Credenciais que nunca são compartilhadas

- **Banco:** API, manutenção e migrations usam contas diferentes. Quando duas conexões aparecem no mesmo ambiente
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

- as variantes `_FILE` dos oito segredos;
- `MIGRATION_EXPECTED_HOST`, `MIGRATION_EXPECTED_PORT`, `MIGRATION_EXPECTED_DATABASE` e `MIGRATION_LOCK_TIMEOUT_MS`;
- a indicação de que `R2_*` e `MFA_*` são obrigatórias em production, e `AUTH_CONSULTA_ORIGINS`, opcional.

Deixe as variantes `_FILE` comentadas: `NOME_FILE=` vazia é recusada.
