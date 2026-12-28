# Backup, recuperação e monitoramento

O que protege os dados da Torres Vistoria em produção, como recuperar tudo e como saber que algo parou. Infraestrutura geral:
`docs/backend-production-infra.md`.

**Situação:** implementado e homologado só localmente, com um S3 descartável no lugar dos destinos. Nenhum destino real foi
criado. Ver "O que depende de configuração externa".

## Perda total: o que fazer

Precisa de: um servidor com Docker, o repositório na versão que estava em produção, os destinos do backup e os **segredos
guardados fora do servidor** (ver "Chaves"). Se o servidor antigo ainda existir, desligue-o antes: dois bancos não podem
arquivar no mesmo destino. `dc` é a abreviação de `docs/backend-production-infra.md`, "Primeira subida".

```bash
# 1. /etc/torres/production.env e /etc/torres/secrets restaurados. Imagens da MESMA versão.
bash infra/production/scripts/build-images.sh <versão>
sudo bash infra/production/scripts/secure-secrets.sh /etc/torres/secrets
# 2. Os agendadores ficam parados até o fim.
sudo systemctl stop 'torres-*.timer'
# 3. Banco: restaura, aplica o WAL e alinha as senhas com os segredos.
sudo bash infra/production/scripts/recover.sh db latest
# 4. Se houver migrations pendentes, aplique pelo plano. Depois, os arquivos e a comparação com o banco.
sudo bash infra/production/scripts/recover.sh files
# 5. Aplicação e agendadores.
dc up -d --wait api proxy
sudo systemctl start torres-{auth-cleanup,photo-maintenance,db-backup,file-backup,file-backup-verify,db-restore-test,monitor}.timer
```

Confira: entrar com MFA, abrir um laudo antigo, baixar o PDF, abrir a validação pública dele e emitir um laudo de teste. Depois
rode `run-job.sh db-backup`.

- **`recover.sh files` saiu com 2:** banco e arquivos divergem em algum item. O relatório está acima, em `RECOVERY_PROBLEM`.
  A API pode subir; trate os itens pela tabela "Reconciliação".
- **O passo 3 foi interrompido:** o volume ficou pela metade e a repetição é recusada. Num servidor novo, remova-o
  (`docker volume rm torres-production_pg_data`) e repita.
- **Segredos do banco novos:** se só as quatro URLs do banco se perderam, gere outras. O passo 3 troca as senhas. Já as chaves de
  MFA e do backup **não têm substituto**.
- **Só os arquivos se perderam** (bucket do R2): crie o bucket, ajuste `R2_BUCKET` e rode só `recover.sh files`.

### Voltar no tempo

Para desfazer uma exclusão ou alteração errada no banco. Descarta tudo o que foi gravado depois do instante.

1. `sudo systemctl stop 'torres-*.timer'` e `dc stop api proxy`.
2. `sudo bash infra/production/scripts/run-job.sh db-backup`, para poder desistir.
3. `dc rm --stop postgres`. Preserve o volume atual em vez de apagar: copie `torres-production_pg_data` para outro volume,
   confira a cópia e só então remova o original.
4. `recover.sh db time '2026-12-28 14:30:00+00'` e siga do passo 4 acima.

Sessões e códigos encerrados depois do instante voltam a valer. Se o motivo foi um acesso indevido, revogue as sessões antes
de subir a API.

### Repositório do backup apagado ou adulterado

Com versionamento no destino, `--repo-at` lê o repositório como era num instante:

```bash
recover.sh db time '2026-12-28 14:30:00+00' --repo-at '2026-12-28 15:00:00+00'
```

Depois disso o destino continua sem os arquivos: restaure as versões no provedor, ou aponte para um bucket novo e faça um
backup completo. Até lá o WAL não é arquivado, e o monitoramento avisa.

## Arquitetura

```
postgres ── WAL, a cada 5 min ou 16 MB ──┐
db-backup ── cópia física, todo dia ─────┼── cifrado ──► destino do banco (outro provedor)
R2 principal ── file-backup, 5 min ──────┴── cifrado ──► destino dos arquivos (outro provedor)
servidor: run-job.sh registra cada execução ─► monitor.sh, 5 min ─► webhook e sinal externo
```

| Processo | Quando | O que faz |
|---|---|---|
| arquivamento do WAL | contínuo, no próprio PostgreSQL | envia cada segmento. Se falhar, guarda e tenta de novo |
| `db-backup` | 03:15 | completo a cada 7 dias, diferencial nos outros. Depois do completo, relê e confere todo o repositório |
| `file-backup` | a cada 5 min | copia fotos e PDFs que ainda não estão no destino e registra no manifesto |
| `file-backup-verify` | 05:15 | baixa, abre e confere 1/30 das cópias. Todas, em 30 dias. Ausentes são procurados todo dia |
| `db-restore-test` | dia 2, 06:00 | restaura o banco num volume descartável e compara com o que está em uso |

**Por que não `pg_dump`:** as tabelas têm RLS forçada, inclusive para o dono. Com ele, `pg_dump` falha; com
`--enable-row-security`, termina sem erro e **sem as linhas**. O pgBackRest copia os arquivos físicos pelo superusuário local: a
RLS não participa. O teste mensal conta as linhas de cada tabela como superusuário nos dois bancos.

**Banco e arquivos são independentes.** Restaurar um não traz o outro. Por isso existe a reconciliação.

### Destinos

| | Banco | Arquivos |
|---|---|---|
| Cifra | AES-256-CBC, do pgBackRest, com senha própria | AES-256-GCM por arquivo, com o nome autenticado |
| Conferência | checksum de cada arquivo e página | SHA-256 no manifesto e autenticação da cifra |
| Exclusão pela aplicação | só o que passou da retenção | nunca: não existe código para excluir |
| Sobrescrita | só os arquivos de controle | recusada (`If-None-Match`) |
| Credencial | ler, gravar, listar, excluir | ler, gravar, listar |

A cópia dos arquivos lê o R2 principal com um token **só de leitura**, próprio. O conteúdo é cifrado no servidor: o provedor
nunca o vê. Os nomes dos objetos (identificadores aleatórios) e os tamanhos ficam visíveis.

O manifesto (chave, tamanho, SHA-256 e data) também é cifrado. Se um arquivo registrado some do destino, a execução seguinte repõe
e sai com 2. Se o R2 principal muda um arquivo já copiado, a cópia boa fica e a execução sai com 2.

### Chaves

| Segredo | Sem ele |
|---|---|
| `backup_db_cipher_pass` | nenhum backup do banco abre |
| `backup_files_keys` | nenhuma foto ou PDF da cópia abre |
| `mfa_encryption_keys`, `mfa_recovery_hmac_keys` | ninguém entra com MFA no banco restaurado |

`init-secrets.sh` gera os quatro. **Guarde uma cópia fora do servidor, longe dos destinos** (cofre de senhas e uma cópia off-line),
junto com a CA, `production.env` e as credenciais dos destinos. Confira a cópia a cada teste de recuperação.

- **Trocar a chave dos arquivos:** acrescente a nova ao arquivo (`1:<antiga>,2:<nova>`) e mude `TORRES_BACKUP_FILES_KEY_VERSION`.
  Nunca remova a antiga: ela abre o que já foi copiado.
- **Trocar a senha do banco:** o pgBackRest não recifra. Use um bucket novo, faça um completo e guarde a senha antiga por 30 dias.

## Retenção

- **Banco:** `TORRES_BACKUP_RETENTION_DAYS` (30). O completo mais antigo só sai quando há outro com mais de 30 dias, então
  guardam-se de 30 a 37 dias, com o WAL para voltar a qualquer instante.
- **Arquivos:** nada é apagado, **nem as fotos que a limpeza removeu do R2 principal**. Ver "Limitações".

## Reconciliação

`recover.sh files` roda `restore-files` (traz do backup só o que o banco espera e falta) e `check` (baixa e confere tudo). Nada é
apagado nem sobrescrito, e o banco só é lido. Depois da recuperação, o `photo-maintenance` continua conferindo os laudos.

| Item | Significado | O que fazer |
|---|---|---|
| `laudosMissingPdf` | laudo sem PDF, nem na cópia | emitido nos minutos entre a última cópia e a perda. Tratar com o cliente; nunca apagar o laudo |
| `photosMissing` | foto sem arquivo | idem; pedir a foto de novo |
| `hashMismatch` | arquivo diferente do registrado | guarde o objeto alterado, remova-o do R2 e repita `recover.sh files` |
| `pdfsWithoutLaudo` | PDF sem laudo no banco | preservar e investigar (`docs/laudo-oficial.md`) |
| `photosOrphaned` | foto sem registro no banco | preservar; decidir à mão |
| `emissionsUnsettled` | emissão ainda não apurada | o `photo-maintenance` apura em até 2 h |
| `laudosWithoutEmission` | laudo sem registro de emissão | `docs/laudo-oficial.md` |
| `unverifiable` | não foi possível ler | o armazenamento falhou: nada foi concluído. Repita |
| `unknownObjects` | nome fora do padrão | investigar |

`run-job.sh recovery` repete só a comparação. O aviso no monitoramento some quando ela passar.

## Monitoramento

`monitor.sh` roda a cada 5 minutos no servidor. Avisa quando o problema aparece, uma vez por dia enquanto durar e quando acaba.

| Aviso | Quando |
|---|---|
| Serviços | proxy, api ou postgres fora ou sem saúde |
| Backup do banco, cópia dos arquivos, verificação, teste de restauração, conciliação, limpeza | última execução com código diferente de 0, ou último sucesso há mais de 26 h, 20 min, 26 h, 35 dias, 70 min e 26 h |
| WAL | falha ao arquivar, ou mais de 15 min sem arquivar |
| Laudos | emissão sem apuração há mais de 2 h; PDF ausente ou corrompido |
| Recuperação | última reconciliação com pendências |
| Disco | 80% (`TORRES_DISK_ALERT_PERCENT`), nos volumes do Docker e no sistema |
| Certificados | site a 14 dias (`TORRES_CERT_ALERT_DAYS`) e banco a 30 |

Destinos, um endereço por arquivo em `/etc/torres/secrets`, com dono root e modo 0400:

- `alert_webhook_url`: recebe `{"text", "content"}`. Serve para Slack, Discord e Mattermost. Sem ele, os problemas ficam só no
  journal e o monitor falha.
- `alert_heartbeat_url`: recebe um GET por execução. **É a única defesa contra o servidor inteiro parar:** use um serviço externo
  que avise quando o sinal faltar por 15 min.

Histórico: `/var/lib/torres/jobs.log`, uma linha JSON por execução com início, fim, duração, código e resumo.

| Aviso recebido | Primeiro passo |
|---|---|
| WAL | o disco está enchendo. Confira a credencial e o destino. O banco envia tudo sozinho quando voltar |
| Backup do banco, código 1 | `journalctl -u torres-job@db-backup`; o motivo está na última linha |
| Backup do banco, código 2 | cópia inválida: rode `dc run --rm db-backup db-backup.sh full` e investigue o destino |
| Cópia dos arquivos, `backup_objects_were_missing` | alguém apagou no destino: troque a credencial e veja as versões |
| Cópia dos arquivos, `source_shrunk` | mais da metade dos arquivos sumiu do R2. **Não mexa no destino** |
| Teste de restauração | trate como se não houvesse backup até corrigir |

## Instalação

1. Crie os destinos (abaixo) e preencha `TORRES_BACKUP_*` no `production.env`.
2. Acrescente aos segredos `backup_db_s3_key_id`, `backup_db_s3_secret`, `backup_files_s3_key_id`, `backup_files_s3_secret`,
   `r2_backup_access_key_id`, `r2_backup_secret_access_key` e os dois endereços de aviso. Rode `secure-secrets.sh`.
3. Depois da primeira subida, rode cada um com `sudo bash infra/production/scripts/run-job.sh <processo>`: `db-backup`,
   `file-backup`, `file-backup-verify`, `db-restore-test`, `photo-maintenance` e `auth-cleanup`. Todos precisam sair com 0.
4. Ligue os agendadores (`docs/backend-production-infra.md`, "Processos periódicos"). A primeira cópia de um bucket grande continua de
   onde parou a cada execução e avisa código 2 até terminar.

## Teste periódico

- **Todo mês, automático:** `db-restore-test`.
- **A cada 3 meses e antes do lançamento, por uma pessoa:** o roteiro "Perda total" num servidor temporário, usando só o que
  está guardado fora da produção. **No teste, use credenciais só de leitura nos destinos** e um bucket vazio como R2 principal. O
  banco do teste não arquiva (falha, de propósito) e a produção não é afetada. Anote o tempo.

Homologação local, sem nenhum serviço real:

```bash
node infra/production/homologation/homologate-recovery.mjs <versão>          # mede RPO e RTO; cerca de 10 min
node infra/production/homologation/homologate-recovery.mjs <versão> --quick  # o que o CI executa; não mede o RPO real
```

## Metas e medidas

Medido em 28/12/2026 na homologação local (Windows, Docker Desktop, destino na mesma máquina):

| | Meta | Medido |
|---|---|---|
| Perda de dados do banco (RPO) | até 15 min | 287 s, no pior momento: servidor destruído logo antes de o WAL ser arquivado (prazo de 5 min) |
| Perda de arquivos (RPO) | até 15 min | não cronometrada: o intervalo da cópia é de 5 min, mais a duração dela |
| Recuperação (RTO) | até 4 h | 23 s, dos quais 11 s do banco, **com 35 MB de banco e 8 arquivos** |
| Retenção | 30 dias | configurada; a expiração depois de 30 dias não foi observada |
| Teste de restauração | mensal | aprovado; o agendador não rodou num servidor real |

O RTO medido prova o procedimento, não o prazo com dados de verdade: ele cresce com o banco, a quantidade de fotos e a rede até o
provedor, e não inclui criar o servidor, o DNS e o certificado. Meça de novo no teste com o servidor real e a cada 3 meses. O RPO
também depende de o destino estar no ar: acima de 15 min sem arquivar, o monitoramento avisa.

## O que depende de configuração externa

Nada disto foi criado ou testado.

- **Destinos:** dois buckets S3 num provedor diferente da DigitalOcean (servidor) e da Cloudflare (R2 principal), em conta própria
  com MFA. Um para o banco e outro para os arquivos, cada um com sua credencial.
- **Versionamento** nos dois, com expiração das versões antigas depois de 35 dias. É o que protege de exclusão e sobrescrita por
  quem tomar o servidor. Bloqueio de objetos (Object Lock) seria mais forte; não foi testado.
- **Provedor dos arquivos:** confirme o suporte a `If-None-Match: *` na gravação.
- **Cloudflare:** token do R2 só de leitura, restrito ao bucket principal, para a cópia.
- **DigitalOcean:** firewall com saída 443 liberada para os destinos; disco com folga para a restauração mensal (1,3 vez o banco) e
  para acumular WAL se o destino cair.
- **Avisos:** webhook e serviço de sinal externo.

## Limitações

- **Arquivos até 5 minutos antes da perda** podem não estar na cópia, mesmo com o laudo no banco. A reconciliação os aponta.
- **Fotos apagadas continuam no destino** sem prazo. Defina o prazo com quem responde pela privacidade e, até lá, remova pelo
  console do provedor quando houver pedido de exclusão.
- **Quem controla o servidor lê as chaves e pode excluir o repositório do banco.** As versões do destino são a proteção.
- O `file-backup` lista os dois buckets a cada 5 min: com centenas de milhares de arquivos, aumente o intervalo.
- Um servidor só: recuperar é reconstruir. Não há réplica.
