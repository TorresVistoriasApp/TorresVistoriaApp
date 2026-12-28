#!/bin/bash
# Prova periódica de que o backup restaura (docs/backup-recovery.md). Marca um ponto no banco em uso, restaura a cópia do
# destino até esse ponto num volume descartável, sobe um segundo PostgreSQL sem porta e compara: linhas de cada tabela,
# papéis, RLS e estrutura dos índices. No banco em uso só há leituras e a marca.
#
# Saída: 0 aprovado · 1 não foi possível testar · 2 restaurou, mas não confere.
set -uo pipefail
data=/restore/data sock=/tmp/restore-socket
mkdir -p "$sock"
tables=0 rows=0
finish() { # estado, motivo, código
  [ -s "$data/postmaster.pid" ] && pg_ctl -D "$data" -m immediate stop >/dev/null 2>&1
  printf '{"code":"DB_RESTORE_TEST_FINISHED","status":"%s","reason":%s,"finishedAt":"%s","tables":%s,"rows":%s,"seconds":%s}\n' \
    "$1" "$([ "$2" = null ] && echo null || echo "\"$2\"")" "$(date -u +%FT%TZ)" "$tables" "$rows" "$SECONDS"
  exit "$3"
}
live() { psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d torres "$@"; }
copy() { psql -XAtq -v ON_ERROR_STOP=1 -h "$sock" -U postgres -d torres "$@"; }
# Uma linha por tabela, numa fotografia só. Superusuário: conta também o que a RLS esconde do dono.
COUNTS="BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT format('SELECT %L, count(*) FROM %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'r' AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' ORDER BY 1 \\gexec
COMMIT;"
SHAPE="SELECT 'rls', count(*) FROM pg_class WHERE relrowsecurity AND relforcerowsecurity
 UNION ALL SELECT 'policies', count(*) FROM pg_policy UNION ALL SELECT 'triggers', count(*) FROM pg_trigger WHERE NOT tgisinternal
 UNION ALL SELECT 'constraints', count(*) FROM pg_constraint UNION ALL SELECT 'roles', count(*) FROM pg_roles WHERE rolname LIKE 'torres\\_%' ORDER BY 1"

backup-config.sh || finish failed config_invalid 1
need=$(live -c "SELECT sum(pg_database_size(datname)) * 13 / 10 / 1024 FROM pg_database") || finish failed database_unavailable 1
[ "$(df -Pk /restore | awk 'NR==2 {print $4}')" -gt "${need%.*}" ] || finish failed not_enough_disk 1

before=$(live <<<"$COUNTS") && shape=$(live -c "$SHAPE") || finish failed database_unavailable 1
point="torres_test_$(date -u +%Y%m%d%H%M%S)"
live -c "SELECT pg_create_restore_point('$point')" >/dev/null || finish failed database_unavailable 1
after=$(live <<<"$COUNTS") && wal=$(live -c "SELECT pg_walfile_name(pg_switch_wal())") || finish failed database_unavailable 1
for _ in $(seq 150); do
  [ "$(live -c "SELECT coalesce(last_archived_wal >= '$wal', false) FROM pg_stat_archiver")" = t ] && archived=1 && break
  sleep 2
done
[ "${archived:-0}" = 1 ] || finish failed wal_archiving_failed 1

pgbackrest --config=/run/torres-backup/pgbackrest.conf --stanza=torres --pg1-path="$data" --type=name --target="$point" --target-action=promote restore || finish failed restore_failed 2
pg_ctl -D "$data" -l /restore/log -t 900 -w -o "-c listen_addresses='' -c unix_socket_directories=$sock -c hba_file=/etc/torres/pg_hba.conf -c archive_mode=off -c shared_buffers=64MB -c log_min_error_statement=panic" start >/dev/null || { tail -n 20 /restore/log >&2; finish failed recovery_failed 2; }
for _ in $(seq 900); do [ "$(copy -c 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ] && ready=1 && break; sleep 1; done
[ "${ready:-0}" = 1 ] || { tail -n 20 /restore/log >&2; finish failed recovery_failed 2; }

restored=$(copy <<<"$COUNTS") || finish failed read_failed 2
tables=$(wc -l <<<"$restored") rows=$(awk -F'|' '{n += $2} END {print n + 0}' <<<"$restored")
# Escritas durante o teste podem mover uma contagem: vale o intervalo entre as duas leituras em volta da marca.
bad=$(awk -F'|' 'FNR == 1 {f++} f == 1 {a[$1] = $2} f == 2 {b[$1] = $2} f == 3 {seen[$1] = 1; lo = a[$1] < b[$1] ? a[$1] : b[$1]; hi = a[$1] < b[$1] ? b[$1] : a[$1]; if (!($1 in a) || $2 + 0 < lo + 0 || $2 + 0 > hi + 0) print $1} END {for (t in a) if (!(t in seen)) print t}' <(echo "$before") <(echo "$after") <(echo "$restored"))
[ -z "$bad" ] || { echo "Tabelas divergentes: $bad" >&2; finish failed rows_mismatch 2; }
[ "$(copy -c "$SHAPE")" = "$shape" ] || finish failed schema_mismatch 2
pg_amcheck -h "$sock" -U postgres -d torres --install-missing --heapallindexed >&2 || finish failed structure_corrupt 2
finish completed null 0
