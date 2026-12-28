#!/bin/bash
# Backup físico do banco (docs/backup-recovery.md). Copia os arquivos do PostgreSQL pelo superusuário local: a RLS não se
# aplica e nenhuma linha fica de fora, ao contrário de um pg_dump feito pelo dono das tabelas.
#
#   db-backup.sh [auto|full|diff|verify]
#
# auto: completo se o último tem mais de 6 dias, senão diferencial. `verify` só confere o que já está no destino.
# Termina com uma linha JSON. Saída: 0 concluído · 1 falhou · 2 há cópia, mas a integridade não foi confirmada.
set -uo pipefail
mode=${1:-auto}
[[ "$mode" =~ ^(auto|full|diff|verify)$ ]] || { echo "use: db-backup.sh [auto|full|diff|verify]" >&2; exit 1; }
started=$(date -u +%FT%TZ)
label="" type="" size=0 stored=0 verified=false
finish() { # estado, motivo, código
  printf '{"code":"DB_BACKUP_FINISHED","status":"%s","reason":%s,"label":"%s","type":"%s","startedAt":"%s","finishedAt":"%s","databaseBytes":%s,"storedBytes":%s,"verified":%s}\n' \
    "$1" "$([ "$2" = null ] && echo null || echo "\"$2\"")" "$label" "$type" "$started" "$(date -u +%FT%TZ)" "$size" "$stored" "$verified"
  exit "$3"
}
backup-config.sh || finish failed config_invalid 1
br() { pgbackrest --config=/run/torres-backup/pgbackrest.conf --stanza=torres "$@"; }
sql() { psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
# Última cópia (JSON do pgBackRest lido pelo próprio PostgreSQL).
info() { local json; json=$(br info --output=json) && sql -F ' ' -v info="$json" <<<"$1"; }
verify() {
  local report
  report=$(br verify --output=text --verbose) || { echo "$report" >&2; return 1; }
  # O comando termina com 0 mesmo quando encontra arquivos inválidos: vale o relatório.
  if ! grep -q '^status: ok' <<<"$report"; then echo "$report" >&2; return 1; fi
  verified=true
}

if [ "$mode" = verify ]; then verify || finish incomplete verify_failed 2; finish completed null 0; fi

# A trava do pgBackRest fica no /tmp de cada container: esta vale entre containers, no volume que todos compartilham.
exec 9>/var/run/postgresql/.torres-backup.lock
flock --nonblock 9 || finish failed already_running 1
[ "$(sql -c 'SELECT pg_is_in_recovery()')" = f ] || finish failed database_unavailable 1
br stanza-create || finish failed destination_unavailable 1
br check || finish failed wal_archiving_failed 1
if [ "$mode" = auto ]; then
  age=$(info "SELECT coalesce(min(extract(epoch FROM now()) - (b #>> '{timestamp,stop}')::bigint)::bigint, 999999999) FROM jsonb_array_elements(:'info'::jsonb) s, jsonb_array_elements(s -> 'backup') b WHERE b ->> 'type' = 'full' AND (b ->> 'error') IS DISTINCT FROM 'true'") || finish failed info_failed 1
  if [ "$age" -gt $((6 * 86400 + 43200)) ]; then mode="full"; else mode="diff"; fi
fi
began=$(date +%s)
br backup --type="$mode" || finish failed backup_failed 1
row=$(info "SELECT b ->> 'label', b ->> 'type', b #>> '{info,size}', b #>> '{info,repository,delta}', b #>> '{timestamp,stop}', coalesce(b ->> 'error', 'false') FROM jsonb_array_elements(:'info'::jsonb) s, jsonb_array_elements(s -> 'backup') b ORDER BY (b #>> '{timestamp,stop}')::bigint DESC LIMIT 1") || finish failed info_failed 1
read -r label type size stored stop error <<<"$row"
{ [ -n "$label" ] && [ "${stop:-0}" -ge "$began" ]; } || finish failed backup_not_found 1
[ "$error" = false ] || finish incomplete page_checksum_failed 2
if [ "$type" = full ]; then verify || finish incomplete verify_failed 2; fi
finish completed null 0
