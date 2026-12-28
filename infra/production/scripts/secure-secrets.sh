#!/usr/bin/env bash
# No servidor, como root: dá a cada segredo o dono do processo que o lê (o Docker monta o arquivo com as permissões do
# servidor) e fecha a pasta. Confere se falta algum.
#
#   secure-secrets.sh /etc/torres/secrets
set -euo pipefail
dir=${1:?informe a pasta dos segredos}
own() { # uid modo arquivos
  local uid=$1 mode=$2 name; shift 2
  for name in "$@"; do
    [ -f "$dir/$name" ] || { echo "Falta o segredo $name." >&2; exit 1; }
    chown "$uid" "$dir/$name"; chmod "$mode" "$dir/$name"
  done
}
own 10002:10002 0400 proxy_tls_cert proxy_tls_key
own 10001:10001 0400 auth_rate_limit_hmac_key mfa_encryption_keys mfa_recovery_hmac_keys \
  r2_api_access_key_id r2_api_secret_access_key r2_maintenance_access_key_id r2_maintenance_secret_access_key \
  r2_backup_access_key_id r2_backup_secret_access_key backup_files_keys backup_files_s3_key_id backup_files_s3_secret
own 999:999 0400 db_server_cert db_server_key backup_db_cipher_pass backup_db_s3_key_id backup_db_s3_secret
# Lidos também pelo provisionamento dos papéis (uid 999), pelo grupo.
own 10001:999 0440 migration_database_url database_url maintenance_database_url auth_cleanup_database_url
own 0:0 0444 db_ca_cert
chown 0:0 "$dir"; chmod 0700 "$dir"
echo "Permissões aplicadas."
