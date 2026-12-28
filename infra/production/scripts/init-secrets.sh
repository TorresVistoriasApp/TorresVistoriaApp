#!/usr/bin/env bash
# Gera os segredos que são só nossos (senhas do banco e chaves da API), um arquivo por segredo. Não imprime valores e nunca
# sobrescreve: se algum já existir, para sem mudar nada. Os do R2 e do certificado público vêm de fora.
#
#   init-secrets.sh <pasta dos segredos> [nome do banco na rede]
set -euo pipefail
out=${1:?informe a pasta dos segredos}; host=${2:-db.torres.internal}
umask 077
mkdir -p "$out"
random() { openssl rand -base64 "$1" | tr -d '\r\n=' | tr '+/' '-_'; }
names=(migration_database_url database_url maintenance_database_url auth_cleanup_database_url auth_rate_limit_hmac_key mfa_encryption_keys mfa_recovery_hmac_keys)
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
echo "Criados ${#names[@]} segredos. Faça agora uma cópia segura das chaves de MFA: sem elas, os cadastros de MFA se perdem."
