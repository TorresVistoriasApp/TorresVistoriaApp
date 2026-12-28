#!/bin/bash
# Prepara os certificados e o acesso ao destino do backup, e entrega ao entrypoint oficial, que inicializa o volume só na primeira vez.
set -euo pipefail

# O PostgreSQL exige a chave com dono próprio e modo 0600; o segredo montado pode não ter isso.
install -d -m 0700 /run/torres-tls
install -m 0600 /run/secrets/db_server_key /run/torres-tls/server.key
install -m 0644 /run/secrets/db_server_cert /run/torres-tls/server.crt

backup-config.sh

# A imagem oficial exige uma senha de superusuário ao criar o volume. Ela é aleatória, não é mostrada nem guardada, e não
# serve para nada: o pg_hba só aceita o superusuário pelo socket local, sem senha.
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  (umask 077 && head -c 48 /dev/urandom | base64 -w0 > /run/torres-tls/init-password)
  export POSTGRES_PASSWORD_FILE=/run/torres-tls/init-password
  export POSTGRES_INITDB_ARGS="--data-checksums --auth-local=peer --auth-host=scram-sha-256"
fi
export POSTGRES_USER=postgres POSTGRES_DB=torres

exec docker-entrypoint.sh "$@" -c config_file=/etc/torres/postgresql.conf \
  -c shared_buffers="${TORRES_PG_SHARED_BUFFERS:-256MB}" -c effective_cache_size="${TORRES_PG_EFFECTIVE_CACHE:-768MB}" \
  -c archive_timeout="${TORRES_PG_ARCHIVE_TIMEOUT:-300}"
