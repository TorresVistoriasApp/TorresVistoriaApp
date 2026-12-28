#!/usr/bin/env bash
# Verificação essencial da produção, a cada 5 minutos (docs/backup-recovery.md, "Monitoramento"). Só leitura, fora a marca
# de atividade no WAL. Avisa quando um problema aparece, uma vez por dia enquanto durar e quando ele acaba.
#
# Destino dos avisos, em arquivos na pasta dos segredos (opcionais, lidos só aqui):
#   alert_webhook_url     recebe POST com {"text": "...", "content": "..."} (Slack, Discord, Mattermost e semelhantes)
#   alert_heartbeat_url   recebe um GET por execução. É o que avisa se o servidor INTEIRO parar: configure num serviço externo.
#
# Saída: 0 sem problemas · 2 há problemas · 1 problemas não puderam ser avisados.
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 1
export COMPOSE_FILE=${COMPOSE_FILE:-infra/production/compose.yaml} COMPOSE_ENV_FILES=${COMPOSE_ENV_FILES:-/etc/torres/production.env}
state=${TORRES_STATE_DIR:-/var/lib/torres}
secrets=${TORRES_SECRETS_DIR:-/etc/torres/secrets}
disk_limit=${TORRES_DISK_ALERT_PERCENT:-80}
cert_days=${TORRES_CERT_ALERT_DAYS:-14}
umask 077
mkdir -p "$state"
now=$(date +%s)
declare -A alerts=()
alert() { alerts[$1]=$2; }
id() { docker compose ps -aq "$1" 2>/dev/null | head -n 1; }
quick() { timeout 20 "$@" 2>/dev/null; }

# --- Serviços ---
for service in proxy api postgres; do
  health=$(quick docker inspect -f '{{if .State.Running}}{{if .State.Health}}{{.State.Health.Status}}{{else}}running{{end}}{{else}}parado{{end}}' "$(id "$service")") || health=ausente
  [[ "$health" = healthy || "$health" = starting ]] || alert "service-$service" "Serviço $service indisponível ($health)."
done

# --- Processos: último resultado e prazo desde o último sucesso ---
job() { # serviço, prazo em segundos, descrição
  local code=0 reason=- ok=0
  [ -f "$state/$1.last" ] && read -r _ code reason < "$state/$1.last"
  [ -f "$state/$1.ok" ] && ok=$(<"$state/$1.ok")
  if [ "$code" = 2 ]; then alert "job-$1" "$3: terminou com pendências (código 2, motivo: $reason)."
  elif [ "$code" != 0 ]; then alert "job-$1" "$3: falhou (código $code, motivo: $reason)."
  elif [ "$ok" = 0 ]; then alert "job-$1" "$3: nenhum sucesso registrado."
  elif [ $((now - ok)) -gt "$2" ]; then alert "job-$1" "$3: último sucesso há $(((now - ok) / 60)) min."; fi
}
job db-backup $((26 * 3600)) "Backup do banco"
job file-backup 1200 "Cópia dos arquivos do R2"
job file-backup-verify $((26 * 3600)) "Verificação de integridade da cópia dos arquivos"
job db-restore-test $((35 * 86400)) "Teste de restauração"
job photo-maintenance 4200 "Limpeza de fotos e conciliação dos laudos"
job auth-cleanup $((26 * 3600)) "Limpeza da autenticação"
# Só existe depois de uma recuperação: fica em aviso até a conferência passar.
[ ! -f "$state/recovery.last" ] || job recovery $((10 * 365 * 86400)) "Conferência entre banco e arquivos após restauração"

# --- Banco: WAL, laudos e certificado ---
postgres=$(id postgres)
# A mensagem é a marca de atividade: sem escrita, o PostgreSQL não fecha segmento, e a idade do WAL não diria nada.
row=$(quick docker exec -i "$postgres" psql -XAtq -F ' ' -v ON_ERROR_STOP=1 -U postgres -d torres <<'SQL'
SELECT extract(epoch FROM now() - coalesce(last_archived_time, pg_postmaster_start_time()))::bigint, coalesce(last_failed_time > coalesce(last_archived_time, '-infinity'), false),
       (SELECT count(*) FROM vistoria.inspection_laudo_emissions WHERE state = 'pending' AND created_at < now() - interval '2 hours'),
       (SELECT count(*) FROM vistoria.inspection_laudo_emissions WHERE file_status IN ('missing', 'corrupt'))
  FROM pg_stat_archiver;
DO $$ BEGIN PERFORM pg_logical_emit_message(false, 'torres-monitor', ''); END $$;
SQL
)
if read -r wal_age wal_failed pending broken <<<"$row" && [ -n "${broken:-}" ]; then
  if [ "$wal_age" -gt 900 ]; then alert wal "WAL sem arquivar há $((wal_age / 60)) min: a perda máxima prevista (15 min) está estourada."
  elif [ "$wal_failed" = t ]; then alert wal "Falha ao arquivar o WAL: o banco está guardando os segmentos no disco."; fi
  [ "$pending" = 0 ] || alert emissions "$pending emissão(ões) de laudo sem apuração há mais de 2 h."
  [ "$broken" = 0 ] || alert laudos "$broken laudo(s) com o PDF ausente ou corrompido."
else
  alert database "O banco não respondeu ao monitoramento."
fi
if [ -n "$postgres" ] && ! quick docker exec "$postgres" openssl x509 -in /run/torres-tls/server.crt -noout -checkend $(((cert_days + 16) * 86400)) >/dev/null; then
  alert cert-db "Certificado do banco vence em menos de $((cert_days + 16)) dias, ou não pôde ser lido."
fi

# --- Certificado público ---
proxy=$(id proxy)
site=$(quick docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$proxy" | sed -n 's/^TORRES_SITE_ADDRESS=\([^ ,]*\).*/\1/p')
port=$(quick docker port "$proxy" 8443/tcp | head -n 1 | sed 's/.*://')
if ! timeout 20 openssl s_client -connect "127.0.0.1:${port:-443}" -servername "$site" </dev/null 2>/dev/null | openssl x509 -noout -checkend $((cert_days * 86400)) >/dev/null 2>&1; then
  alert cert-site "Certificado do site vence em menos de $cert_days dias, ou não pôde ser lido."
fi

# --- Disco: o dos volumes do Docker e o do sistema ---
disk() { # nome, linha do df
  local used; used=$(awk 'NR == 2 {sub("%", "", $5); print $5}' <<<"$2")
  if [[ ! "$used" =~ ^[0-9]+$ ]]; then alert "disk-$1" "Espaço em disco ($1) não pôde ser lido."
  elif [ "$used" -ge "$disk_limit" ]; then alert "disk-$1" "Disco ($1) com $used% de uso."; fi
}
[ -z "$postgres" ] || disk dados "$(quick docker exec "$postgres" df -P /var/lib/postgresql/data)"
disk sistema "$(quick df -P /)"

# --- Avisos: alerts guarda "id instante-do-último-aviso" do que já foi avisado ---
post() { # URL em arquivo, corpo; a URL não aparece em argumento
  local url; url=$(tr -d '[:space:]' < "$1")
  if [ -n "${2:-}" ]; then
    printf '%s' "$2" > "$state/message.json"
    printf 'url = "%s"\n' "$url" | curl -fsS --max-time 15 --retry 2 -o /dev/null -H 'content-type: application/json; charset=utf-8' --data-binary "@$state/message.json" --config - 2>/dev/null
  else printf 'url = "%s"\n' "$url" | curl -fsS --max-time 15 --retry 2 -o /dev/null --config - 2>/dev/null; fi
}
webhook=$secrets/alert_webhook_url
declare -A told=()
[ ! -f "$state/alerts" ] || while read -r key at; do told[$key]=$at; done < "$state/alerts"
text="" next=()
for key in "${!alerts[@]}"; do
  echo "PROBLEMA $key: ${alerts[$key]}"
  if [ $((now - ${told[$key]:-0})) -ge 86400 ]; then text+="⚠ ${alerts[$key]}\\n"; next+=("$key $now"); else next+=("$key ${told[$key]}"); fi
done
for key in "${!told[@]}"; do [ -n "${alerts[$key]:-}" ] || { echo "RESOLVIDO $key"; text+="✔ Resolvido: $key\\n"; }; done
if [ -n "$text" ]; then
  text="Torres Vistoria (${site:-produção})\\n$text"
  if [ ! -s "$webhook" ]; then echo "Avisos sem destino: crie alert_webhook_url na pasta dos segredos." >&2; exit 1; fi
  post "$webhook" "{\"text\":\"$text\",\"content\":\"$text\"}" || { echo "Aviso não entregue: nova tentativa na próxima execução." >&2; exit 1; }
fi
if [ ${#next[@]} -gt 0 ]; then printf '%s\n' "${next[@]}" > "$state/alerts"; else : > "$state/alerts"; fi
if [ -s "$secrets/alert_heartbeat_url" ]; then post "$secrets/alert_heartbeat_url" || echo "Sinal externo não entregue." >&2; fi
[ ${#alerts[@]} -eq 0 ] && { echo "Sem problemas."; exit 0; }
exit 2
