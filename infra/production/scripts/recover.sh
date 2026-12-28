#!/usr/bin/env bash
# Recuperação depois de uma perda (docs/backup-recovery.md, "Recuperação"). Dois passos, para conferir entre eles:
#
#   recover.sh db latest                            restaura o banco até o último WAL arquivado
#   recover.sh db time '2026-12-28 14:30:00+00'     ou até um instante (aceita --repo-at, ver db-restore.sh)
#   recover.sh files                                traz os arquivos que faltam e compara banco e arquivos
#
# `db` só trabalha com o volume do banco vazio: nunca apaga um banco existente. Nenhum passo apaga ou sobrescreve arquivos.
# Pode ser repetido. Saída: 0 concluído · 1 falhou · 2 recuperado, com divergências no relatório.
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd); cd "$root"
export COMPOSE_FILE=${COMPOSE_FILE:-infra/production/compose.yaml} COMPOSE_ENV_FILES=${COMPOSE_ENV_FILES:-/etc/torres/production.env}
job() { docker compose run --rm --no-deps -T "$@"; }
say() { echo "[$(date -u +%T)] $*"; }

case "${1:-}" in
  db)
    shift
    [ -z "$(docker compose ps -q --status running postgres)" ] || { echo "O PostgreSQL está no ar: pare a stack antes." >&2; exit 1; }
    say "Restaurando a cópia"
    job db-restore db-restore.sh "$@"
    say "Subindo o PostgreSQL e aplicando o WAL"
    docker compose up -d --no-deps postgres
    ready=
    for _ in $(seq 5400); do
      state=$(docker compose exec -T postgres psql -XAtq -U postgres -d torres -c 'SELECT pg_is_in_recovery()' 2>/dev/null | tr -d '\r' || true)
      [ "$state" != f ] || { ready=1; break; }
      [ -n "$(docker compose ps -q --status running postgres)" ] || break
      sleep 2
    done
    [ -n "$ready" ] || { docker compose logs --tail 30 postgres >&2; echo "O banco não concluiu a recuperação." >&2; exit 1; }
    say "Alinhando os papéis e as senhas com os segredos atuais"
    job db-provision
    say "Banco no ar. Migrations:"
    job migrations
    echo "Se houver migrations pendentes, aplique pelo plano. Depois: recover.sh files"
    ;;
  files)
    status=$(job migrations) || { echo "$status" >&2; exit 1; }
    grep -q 'Pendentes: 0\.' <<<"$status" || { echo "Há migrations pendentes: aplique antes." >&2; exit 1; }
    say "Trazendo os arquivos que faltam"
    code=0
    job recovery node dist/recovery.js restore-files || code=$?
    [ "$code" != 1 ] || exit 1
    say "Comparando banco e arquivos"
    check=0
    bash infra/production/scripts/run-job.sh recovery || check=$?
    [ "$check" = 0 ] || [ "$check" = 2 ] || exit 1
    [ $((code + check)) = 0 ] || { echo "Recuperado, com divergências: veja RECOVERY_PROBLEM acima." >&2; exit 2; }
    say "Banco e arquivos conferem."
    ;;
  *) echo "use: recover.sh db latest | db time '<data hora+fuso>' | files" >&2; exit 1 ;;
esac
