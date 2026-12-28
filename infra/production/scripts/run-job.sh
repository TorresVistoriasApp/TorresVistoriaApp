#!/usr/bin/env bash
# Executa um processo sob demanda da stack e registra o resultado para o monitoramento. Chamado por torres-job@.service e,
# à mão, com o mesmo efeito:
#
#   run-job.sh <serviço do compose>     ex.: run-job.sh db-backup
#
# Em TORRES_STATE_DIR: jobs.log (uma linha JSON por execução: início, fim, código e resumo) e <serviço>.last / .ok (última
# execução e último sucesso). Devolve o código do processo; 75 se ele já estava em execução, o que não é registrado.
set -uo pipefail
job=${1:?informe o serviço}
[[ "$job" =~ ^[a-z-]+$ ]] || { echo "Serviço inválido." >&2; exit 1; }
cd "$(dirname "$0")/../../.." || exit 1
export COMPOSE_FILE=${COMPOSE_FILE:-infra/production/compose.yaml} COMPOSE_ENV_FILES=${COMPOSE_ENV_FILES:-/etc/torres/production.env}
state=${TORRES_STATE_DIR:-/var/lib/torres}
name=${TORRES_JOB_PREFIX:-torres-job}-$job
umask 077
mkdir -p "$state"
busy() { echo "$job já está em execução." >&2; exit 75; }

case "$(docker container inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" in
  true) busy ;;
  false) docker rm "$name" >/dev/null 2>&1 ;; # sobra de uma execução interrompida à força
esac
output=$(mktemp)
trap 'rm -f "$output"' EXIT
began=$(date +%s) started=$(date -u +%FT%TZ)
docker compose run --rm --no-deps -T --name "$name" "$job" 2>&1 | tee "$output"
code=${PIPESTATUS[0]}
# Outra chamada criou o container entre a verificação e agora.
if [ "$code" != 0 ] && grep -q "is already in use by container" "$output"; then busy; fi

ended=$(date +%s)
summary=$(grep -E '^\{.*"code":"[A-Z_]+_FINISHED".*\}[[:space:]]*$' "$output" | tr -d '\r' | paste -sd, -)
printf '{"job":"%s","startedAt":"%s","finishedAt":"%s","seconds":%s,"exitCode":%s,"summary":[%s]}\n' \
  "$job" "$started" "$(date -u +%FT%TZ)" $((ended - began)) "$code" "$summary" >> "$state/jobs.log"
reason=$(grep -oE '"(reason|abortReason)":"[a-z_]+"' "$output" | tail -n 1 | cut -d'"' -f4)
printf '%s %s %s\n' "$ended" "$code" "${reason:--}" > "$state/$job.last"
[ "$code" != 0 ] || printf '%s\n' "$ended" > "$state/$job.ok"
if [ "$(wc -l < "$state/jobs.log")" -gt 20000 ]; then tail -n 15000 "$state/jobs.log" > "$state/jobs.log.new" && mv "$state/jobs.log.new" "$state/jobs.log"; fi
exit "$code"
