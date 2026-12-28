# Infraestrutura de produção: imagens, Compose, banco, proxy e rotinas

Como a Torres Vistoria roda em produção, num único servidor com Docker. Os arquivos ficam em `infra/production/`.
Variáveis e segredos por processo: `docs/backend-production-config.md`. Papéis do banco: `docs/backend-database-roles.md`.

**Situação:** implementado e homologado só localmente, com certificados temporários, R2 e destino de backup simulados. Nenhum servidor
real, domínio, certificado público ou bucket foi usado. Ver "O que ainda falta".

## Visão geral

```
internet ── 80/443 ── proxy (Caddy + frontend) ── rede web ── api ── rede data ── postgres
                                                               └── rede egress ── R2
                                             postgres, cópias ──── rede backup ── destinos do backup
sob demanda: db-provision, migrations, admin, db-restore, recovery
periódicos: auth-cleanup, photo-maintenance, db-backup, file-backup, file-backup-verify, db-restore-test
```

| Rede | Quem | Saída para a internet |
|---|---|---|
| `edge` | proxy | sim (portas publicadas) |
| `web` | proxy, api | não |
| `data` | api, postgres, operações, periódicos | não |
| `backup` | postgres, processos do backup | sim, para os destinos (`docs/backup-recovery.md`). O PostgreSQL continua sem porta publicada |
| `egress` | api, photo-maintenance, file-backup, recovery | sim, para o R2. O Docker não limita o destino: isso é do firewall do servidor |

Só o proxy publica portas. Todos os containers rodam sem root, com sistema de arquivos somente leitura, sem capabilities,
com `no-new-privileges`, limites de CPU, memória e processos, e logs com rotação (5 arquivos de 10 MB por container).

A API tem **uma instância**: parte dos limites de requisição fica na memória do processo.

## Imagens

| Imagem | Conteúdo | Usuário |
|---|---|---|
| `torres/api` | API e processos periódicos. Sem migrations nem comandos administrativos | 10001 |
| `torres/operations` | `migrate-remote`, `admin-remote`, `recovery`, SQL e manifesto | 10001 |
| `torres/proxy` | Caddy, configuração e o frontend do build Torres | 10002 |
| `torres/postgres` | PostgreSQL 17, configuração, `pg_hba`, provisionamento dos papéis e pgBackRest | 999 |

```bash
bash infra/production/scripts/build-images.sh <versão>            # gera as quatro; não publica
node infra/production/scripts/inspect-images.mjs <versão>    # usuário, conteúdo e segredos
bash infra/production/scripts/scan-images.sh <versão>             # vulnerabilidades (Grype)
```

- **Identificação:** use uma versão nova a cada build, por exemplo `2026.12.28-8c93a07`. A imagem leva a versão e o commit nos
  rótulos `org.opencontainers.image.*`; `-dirty` no commit indica alteração não registrada. A API informa a versão em
  `/health`. Para saber exatamente o que está no ar, compare o ID da imagem (`docker image inspect`).
- **Bases fixas:** Node, Caddy e PostgreSQL são fixados por digest nos Dockerfiles. Para atualizar, troque versão e digest
  juntos e repita a homologação. A imagem do proxy também aplica as correções do Alpine disponíveis no dia do build, então
  dois builds do mesmo commit podem diferir.
- **Contexto do build:** `.dockerignore` é uma lista de permissão. Nenhum `.env` entra.
- **Voltar uma versão:** troque `TORRES_RELEASE` e suba de novo. Vale só se nenhuma migration incompatível foi aplicada
  entre as duas: em produção não há `down`. **Versão anterior às emissões de laudo:** depois das migrations
  `create-vistoria-laudo-emissions` e `require-vistoria-laudo-emission`, ela sobe e funciona, menos a conclusão de vistorias: o
  banco recusa o laudo, a API responde 500 e nada é gravado. Use só como emergência e volte à versão nova.

## Arquivos do servidor

| Caminho | Conteúdo |
|---|---|
| `/opt/torres` | o repositório, ou só `infra/production` |
| `/etc/torres/production.env` | variáveis, sem segredos. Modelo: `infra/production/production.env.sample` |
| `/etc/torres/secrets/` | um arquivo por segredo |

Preparação dos segredos:

```bash
bash infra/production/scripts/init-db-certs.sh <pasta da CA, fora do servidor> <pasta dos segredos>
bash infra/production/scripts/init-secrets.sh <pasta dos segredos>
# acrescente: proxy_tls_cert, proxy_tls_key, r2_api_*, r2_maintenance_* e r2_backup_* (um token do R2 por processo; o do
# backup, só de leitura), backup_db_s3_*, backup_files_s3_* e alert_* (docs/backup-recovery.md)
sudo bash infra/production/scripts/secure-secrets.sh /etc/torres/secrets
```

`secure-secrets.sh` acusa segredo que falta e dá cada arquivo ao usuário do container que o lê. Os scripts não imprimem
valores nem sobrescrevem segredos existentes. **Guarde fora do servidor uma cópia das chaves do backup, das de MFA e da
CA:** sem as primeiras, nenhum backup abre (`docs/backup-recovery.md`, "Chaves").

## Primeira subida

Abreviação usada abaixo:

```bash
dc() { docker compose --env-file /etc/torres/production.env -f infra/production/compose.yaml "$@"; }
```

1. `dc config --quiet`
2. `dc up -d --wait postgres`
3. `dc run --rm db-provision`: papéis, senhas e banco. Pode repetir.
4. `dc run --rm migrations`: mostra as pendentes e o plano. Confira.
5. `dc run --rm migrations node dist/migrate-remote.js up --plan <identificador>`
6. `dc up -d --wait api proxy`
7. `dc run --rm admin node dist/admin-remote.js <comando>`: administrador, empresa e autorizações de MFA, na ordem de
   `docs/backend-production-config.md`, "Ordem do primeiro acesso". Exige terminal interativo.

A API recusa subir antes dos passos 3 a 5, e também se faltar uma migration que a versão exige (`DATABASE_SCHEMA_REJECTED` no log).

**Atualização:** gere as imagens, troque `TORRES_RELEASE`, faça backup (`run-job.sh db-backup`), passos 4 e 5 se houver migration, e
`dc up -d --wait`. A API é trocada com alguns segundos de interrupção: há uma instância só. As migrations vêm **sempre antes** da
API nova. Se houver laudos no banco, rode antes a conferência de `docs/laudo-oficial.md`, "Migrations das emissões em banco com
laudos". Entre as migrations e a troca, a versão antiga não conclui vistorias: faça a atualização fora do horário de uso.

## PostgreSQL

- Dados no volume `pg_data`, com checksums. **Nunca** use `down --volumes`.
- Pela rede, só os quatro logins da aplicação, só no banco `torres`, com TLS e SCRAM. O resto é recusado.
- O superusuário entra só pelo socket local: `dc exec postgres psql -U postgres -d torres`. A senha dele é aleatória, criada
  com o volume e não guardada: não serve para nada.
- Os clientes conferem a CA e o nome `db.torres.internal` (`TORRES_DB_HOST`), que é o apelido do container na rede `data` e
  o nome do certificado.
- O log não traz o texto dos comandos. Só conexões recusadas são registradas.

**Trocar a senha de um login:** grave a URL nova no arquivo do segredo, rode `dc run --rm db-provision` e recrie quem o usa
(`dc up -d --force-recreate api`). Entre os dois passos a API perde conexões novas.

**Renovar o certificado** (vale 397 dias; anote a data que o script mostra):

1. Fora do servidor: `init-db-certs.sh <mesma pasta da CA> <pasta temporária>`.
2. Copie `db_server_cert` e `db_server_key` para os segredos e rode `secure-secrets.sh`.
3. `dc restart postgres`. A API reconecta sozinha.

**Trocar a CA** (10 anos, ou se `ca.key` vazar): emita com uma pasta de CA nova, troque os três arquivos `db_*` e recrie
`postgres` e `api` juntos.

## Proxy

- `TORRES_TLS_MODE=files` usa `proxy_tls_cert` e `proxy_tls_key`; `acme` deixa o Caddy emitir e renovar (exige DNS apontado e
  as portas 80 e 443 abertas; os dois arquivos precisam existir, vazios). O modo `acme` ainda não foi testado.
- `/api/*` vai para a API; o resto é o frontend, com `index.html` nas rotas do aplicativo. `/health` e `/docs` respondem 404.
- `/healthz` é a saúde pública: `ok` ou `unavailable`, sem detalhes. Falha se a API ou o banco estiverem fora.
- Corpo de até 4 MiB em `/api`; espera de até 110 s pela resposta, porque um laudo pode levar 90 s.
- O log de acesso não guarda cabeçalhos, query nem o código de validação do laudo. Guarda o IP.
- A API só aceita `X-Forwarded-For` vindo do endereço fixo do proxy (`TORRES_PROXY_IP`), e o Caddy descarta o que o cliente mandar.
- **Cloudflare com proxy ligado na frente:** hoje todos os visitantes apareceriam com o IP da Cloudflare, e os limites por IP
  atingiriam todo mundo. Antes disso é preciso configurar `trusted_proxies` com as faixas dela.

## Encerramento

A API recebe até 100 s para terminar o que começou (`API_SHUTDOWN_TIMEOUT_MS`), e o Docker espera 120 s antes de forçar. Uma
emissão interrompida à força é tratada pela conciliação (`docs/laudo-oficial.md`, "Emissão interrompida e conciliação").

## Processos periódicos

| Processo | Quando | Timer |
|---|---|---|
| `auth-cleanup` | todo dia às 04:30 (Brasília) | `torres-auth-cleanup.timer` |
| `photo-maintenance` (fotos e conciliação dos laudos) | a cada 30 min | `torres-photo-maintenance.timer` |
| `db-backup`, `file-backup`, `file-backup-verify`, `db-restore-test` | `docs/backup-recovery.md`, "Arquitetura" | `torres-<processo>.timer` |
| `monitor.sh` | a cada 5 min | `torres-monitor.timer` |

Instalação, no servidor:

```bash
sudo install -m 0644 infra/production/systemd/*.{service,timer} /etc/systemd/system/
sudo cp -r infra/production/systemd/*.service.d /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now torres-{auth-cleanup,photo-maintenance,db-backup,file-backup,file-backup-verify,db-restore-test,monitor}.timer
systemctl list-timers 'torres-*'
```

- **Sem sobreposição:** o systemd não inicia de novo uma unidade em execução, o container tem nome fixo e o processo tem uma
  trava ou tolera repetição.
- **Execução perdida:** roda quando o servidor volta (`Persistent=true`).
- **Duração:** o processo para sozinho em 15 min, terminando o item em andamento. O systemd corta em 20 (4 h
  no backup e no teste de restauração do banco, que não têm prazo próprio).
- **Repetir é seguro.** Manual: `sudo systemctl start torres-job@photo-maintenance`, ou
  `sudo bash infra/production/scripts/run-job.sh photo-maintenance`. Os dois registram o resultado para o monitoramento.

| Código | Significado | O que fazer |
|---|---|---|
| 0 | Concluído, ou outra execução em andamento | — |
| 1 | Não executou: configuração, papel ou banco | Ver `journalctl -u torres-job@<processo>` e corrigir |
| 2 | Incompleto, laudo sem o PDF íntegro ou laudo sem emissão | Se repetir, ver o log. Laudo: `docs/laudo-oficial.md` |
| 75 | Já estava em execução (`run-job.sh`) | — |

Códigos 1 e 2 marcam a unidade como falha e gravam uma linha de erro no journal (`journalctl -t torres-job`). O aviso
a uma pessoa sai do `monitor.sh`, em até 5 minutos (`docs/backup-recovery.md`, "Monitoramento").

## Homologação local

```bash
bash infra/production/scripts/build-images.sh <versão>
node infra/production/homologation/homologate.mjs <versão> --browser
node infra/production/homologation/homologate-recovery.mjs <versão>     # backup, perda total e recuperação
```

Sobe a stack com o `compose.yaml` real, num projeto próprio, com certificados temporários, R2 simulado e portas só em
`127.0.0.1`, e remove tudo o que criou. Leva de 3 a 6 minutos. Sem `--browser`, não precisa do Chrome. O CI executa o mesmo comando.

## O que ainda falta

- Servidor, firewall, DNS, certificado público e o R2 real.
- Destinos do backup, webhook e sinal externo (`docs/backup-recovery.md`, "O que depende de configuração externa"), e um teste
  de perda total com eles, antes de qualquer dado real.
