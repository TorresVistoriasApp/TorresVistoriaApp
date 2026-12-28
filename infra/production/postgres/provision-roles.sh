#!/bin/bash
# Cria ou corrige os papéis e o banco (docs/backend-database-roles.md, "Produção"). Idempotente: pode repetir, inclusive
# para trocar uma senha. Roda num container à parte, sem rede, como `postgres`, pelo socket local.
#
# A senha de cada login sai da própria URL que o processo usa: uma fonte só, sem risco de divergir. Ela entra no psql por
# variável lida de arquivo: nunca em argumento, saída, histórico ou log do servidor.
set -euo pipefail

run_psql() { psql -X -q -v ON_ERROR_STOP=1 -U postgres "$@"; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
umask 077

password_from() { # arquivo da URL, login esperado, destino
  local url pattern="^postgres(ql)?://$2:([A-Za-z0-9_-]{32,})@[^/@]+/torres[[:space:]]*$"
  url=$(cat "/run/secrets/$1")
  if [[ ! "$url" =~ $pattern ]]; then
    echo "Segredo $1 recusado: esperado postgres://$2:<senha>@<host>:<porta>/torres, senha com 32 ou mais letras, dígitos, _ ou -." >&2
    exit 1
  fi
  printf '%s' "${BASH_REMATCH[2]}" > "$work/$3"
}
password_from migration_database_url torres_owner owner
password_from database_url torres_app app
password_from maintenance_database_url torres_photo_maintenance photo
password_from auth_cleanup_database_url torres_auth_cleanup cleanup
if [ "$(cat "$work/owner" <(echo) "$work/app" <(echo) "$work/photo" <(echo) "$work/cleanup" <(echo) | sort -u | wc -l)" != 4 ]; then
  echo "Cada login precisa de uma senha diferente." >&2
  exit 1
fi

run_psql -d postgres -v work="$work" <<'SQL'
SET log_min_messages = 'panic';
SET log_min_error_statement = 'panic';
\set owner_pw `cat :work/owner`
\set app_pw `cat :work/app`
\set photo_pw `cat :work/photo`
\set cleanup_pw `cat :work/cleanup`
BEGIN;
SELECT format('CREATE ROLE %I NOLOGIN', name)
  FROM unnest(ARRAY['torres_runtime','torres_maintenance','torres_auth_maintenance','torres_laudo_verifier']) AS name
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) \gexec
SELECT format('CREATE ROLE %I LOGIN', name)
  FROM unnest(ARRAY['torres_owner','torres_app','torres_photo_maintenance','torres_auth_cleanup']) AS name
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) \gexec
SELECT format('ALTER ROLE %I NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT', rolname)
  FROM pg_roles WHERE rolname LIKE 'torres\_%' \gexec

ALTER ROLE torres_owner PASSWORD :'owner_pw' CONNECTION LIMIT 5;
ALTER ROLE torres_app PASSWORD :'app_pw' CONNECTION LIMIT 30;
ALTER ROLE torres_photo_maintenance PASSWORD :'photo_pw' CONNECTION LIMIT 4;
ALTER ROLE torres_auth_cleanup PASSWORD :'cleanup_pw' CONNECTION LIMIT 4;

GRANT torres_runtime TO torres_app WITH INHERIT TRUE, SET FALSE;
GRANT torres_maintenance TO torres_photo_maintenance WITH INHERIT TRUE, SET FALSE;
GRANT torres_auth_maintenance TO torres_auth_cleanup WITH INHERIT TRUE, SET FALSE;
GRANT torres_laudo_verifier TO torres_owner WITH INHERIT FALSE, SET TRUE;

ALTER DATABASE torres OWNER TO torres_owner;
REVOKE CONNECT, TEMPORARY ON DATABASE torres FROM PUBLIC;
GRANT CONNECT ON DATABASE torres TO torres_app, torres_photo_maintenance, torres_auth_cleanup;
REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC;
COMMIT;
SQL

# Um pertencimento a mais daria a um login privilégio de outro: recusa em vez de remover em silêncio.
extra=$(run_psql -d postgres -At <<'SQL'
SELECT count(*) FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
 WHERE (g.rolname LIKE 'torres\_%' OR m.rolname LIKE 'torres\_%')
   AND (g.rolname, m.rolname, a.inherit_option, a.set_option, a.admin_option) NOT IN (
     ('torres_runtime','torres_app',true,false,false), ('torres_maintenance','torres_photo_maintenance',true,false,false),
     ('torres_auth_maintenance','torres_auth_cleanup',true,false,false), ('torres_laudo_verifier','torres_owner',false,true,false));
SQL
)
if [ "$extra" != 0 ]; then
  echo "Há $extra pertencimento(s) de papel fora do previsto. Revise pg_auth_members antes de continuar." >&2
  exit 1
fi
echo "Papéis e banco provisionados."
