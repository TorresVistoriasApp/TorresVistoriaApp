#!/bin/bash
# Gera a configuração do pgBackRest em memória (tmpfs), a partir das variáveis e dos segredos. Chamado por start.sh e pelos
# comandos db-*. Nenhum segredo aparece em argumento, variável de ambiente ou saída.
set -euo pipefail
secret() {
  local value
  value=$(cat "/run/secrets/$1")
  [[ "$value" =~ ^[^[:space:]]+$ ]] || { echo "Segredo $1 vazio ou com espaços." >&2; exit 1; }
  printf '%s' "$value"
}
pattern='^https://([a-z0-9.-]+)(:([0-9]{1,5}))?/?$'
[[ "${BACKUP_DB_ENDPOINT:-}" =~ $pattern ]] || { echo "TORRES_BACKUP_DB_ENDPOINT inválido: use https://host[:porta]." >&2; exit 1; }
host=${BASH_REMATCH[1]} port=${BASH_REMATCH[3]:-443}
pass=$(secret backup_db_cipher_pass) key=$(secret backup_db_s3_key_id) key_secret=$(secret backup_db_s3_secret)
[ ${#pass} -ge 32 ] || { echo "backup_db_cipher_pass precisa de 32 ou mais caracteres." >&2; exit 1; }
umask 077
conf=/run/torres-backup/pgbackrest.conf
cat > "$conf.new" <<CONF
[global]
repo1-type=s3
repo1-path=/db
repo1-s3-endpoint=$host
repo1-storage-port=$port
repo1-s3-uri-style=path
repo1-s3-bucket=${BACKUP_DB_BUCKET:?}
repo1-s3-region=${BACKUP_DB_REGION:?}
repo1-s3-key=$key
repo1-s3-key-secret=$key_secret
repo1-cipher-type=aes-256-cbc
repo1-cipher-pass=$pass
repo1-bundle=y
repo1-block=y
repo1-retention-full-type=time
repo1-retention-full=${BACKUP_DB_RETENTION_DAYS:-30}
compress-type=zst
process-max=2
start-fast=y
archive-timeout=120
lock-path=/tmp/pgbackrest-lock
log-level-file=off
log-level-console=warn
log-level-stderr=off
${BACKUP_DB_CA_FILE:+repo1-storage-ca-file=$BACKUP_DB_CA_FILE}

[torres]
pg1-path=/var/lib/postgresql/data
pg1-socket-path=/var/run/postgresql
pg1-user=postgres
CONF
mv "$conf.new" "$conf"
