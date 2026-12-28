#!/usr/bin/env bash
# Gera os segredos que são só nossos (senhas do banco, chaves da API e do backup), um arquivo por segredo. Não imprime valores e nunca
# sobrescreve: se algum já existir, para sem mudar nada. Os do R2, dos destinos do backup e do certificado público vêm de fora.
#
#   init-secrets.sh <pasta dos segredos> [nome do banco na rede]
set -euo pipefail
out=${1:?informe a pasta dos segredos}; host=${2:-db.torres.internal}
umask 077
mkdir -p "$out"
random() { openssl rand -base64 "$1" | tr -d '\r\n=' | tr '+/' '-_'; }
names=(migration_database_url database_url maintenance_database_url auth_cleanup_database_url auth_rate_limit_hmac_key mfa_encryption_keys mfa_recovery_hmac_keys backup_db_cipher_pass backup_files_keys)
for name in "${names[@]}"; do
  [ ! -e "$out/$name" ] || { echo "$name já existe: nada foi alterado." >&2; exit 1; }
done
url() { printf 'postgres://%s:%s@%s:5432/torres' "$1" "$(random 36)" "$host"; }
url torres_owner > "$out/migration_database_url"
url torres_app > "$out/database_url"
url torres_photo_maintenance > "$out/maintenance_database_url"
url torres_auth_cleanup > "$out/auth_cleanup_database_url"
random 48 > "$out/auth_rate_limit_hmac_key"
printf '1:%s' "$(random 32)" > "$out/mfa_encryption_keys"
printf '1:%s' "$(random 32)" > "$out/mfa_recovery_hmac_keys"
random 48 > "$out/backup_db_cipher_pass"
printf '1:%s' "$(random 32)" > "$out/backup_files_keys"
echo "Criados ${#names[@]} segredos."
echo "GUARDE AGORA, fora do servidor e longe dos backups: backup_db_cipher_pass e backup_files_keys (sem eles, nenhum backup"
echo "abre) e mfa_encryption_keys e mfa_recovery_hmac_keys (sem eles, os cadastros de MFA se perdem)."
