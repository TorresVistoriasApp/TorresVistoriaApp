#!/bin/bash
# Restaura o banco num volume VAZIO (docs/backup-recovery.md). Não toca num banco existente. O PostgreSQL aplica o WAL ao
# subir, logo depois.
#
#   db-restore.sh latest                              até o último WAL arquivado
#   db-restore.sh time '2026-12-28 14:30:00+00'       até um instante (volta no tempo)
#   ... --repo-at '2026-12-28 12:00:00+00'            lê o destino como era nesse instante (repositório apagado ou alterado;
#                                                     exige versionamento no bucket)
set -euo pipefail
usage() { echo "use: db-restore.sh latest | time '<data hora+fuso>' [--repo-at '<data hora+fuso>']" >&2; exit 1; }
stamp='^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}[+-][0-9]{2}$'
args=()
case "${1:-}" in
  latest) shift ;;
  time) [[ "${2:-}" =~ $stamp ]] || usage; args+=(--type=time "--target=$2" --target-action=promote); shift 2 ;;
  *) usage ;;
esac
if [ $# -gt 0 ]; then
  { [ "$1" = --repo-at ] && [[ "${2:-}" =~ $stamp ]] && [ $# = 2 ]; } || usage
  args+=(--repo=1 "--repo-target-time=$2")
fi
if [ -n "$(ls -A "$PGDATA")" ]; then
  echo "O volume do banco não está vazio: nada foi alterado." >&2
  exit 1
fi
backup-config.sh
SECONDS=0
pgbackrest --config=/run/torres-backup/pgbackrest.conf --stanza=torres --log-level-console=info ${args[@]+"${args[@]}"} restore
printf '{"code":"DB_RESTORE_FINISHED","status":"completed","seconds":%s}\n' "$SECONDS"
