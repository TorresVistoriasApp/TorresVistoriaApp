#!/usr/bin/env bash
# CA própria e certificado do PostgreSQL. Rode numa máquina de administração, nunca em container do servidor.
#
#   init-db-certs.sh <pasta da CA> <pasta dos segredos> [nome do banco na rede]
#
# - Pasta da CA nova: cria a CA (10 anos). Pasta existente: usa a mesma CA e só emite outro certificado (renovação).
# - ca.key fica SÓ na pasta da CA: guarde fora do servidor. Os segredos recebem db_ca_cert, db_server_cert e db_server_key.
# - O nome precisa ser igual a TORRES_DB_HOST: os clientes conferem a cadeia e o nome.
set -euo pipefail
# Git Bash no Windows: não converter o assunto do certificado em caminho.
export MSYS2_ARG_CONV_EXCL="/CN="
ca_dir=${1:?informe a pasta da CA}; out=${2:?informe a pasta dos segredos}; host=${3:-db.torres.internal}
days=${TORRES_DB_CERT_DAYS:-397}
[[ "$host" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "Nome inválido: use um nome com domínio." >&2; exit 1; }
umask 077
mkdir -p "$ca_dir" "$out"
if [ ! -e "$ca_dir/ca.key" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -sha256 -days 3650 -subj "/CN=Torres Database CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$ca_dir/ca.key" -out "$ca_dir/ca.crt" 2>/dev/null
fi
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$host" > "$work/ext"
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$host" -keyout "$work/key" -out "$work/csr" 2>/dev/null
openssl x509 -req -in "$work/csr" -CA "$ca_dir/ca.crt" -CAkey "$ca_dir/ca.key" -set_serial "0x$(openssl rand -hex 16 | tr -d '\r')" \
  -days "$days" -sha256 -extfile "$work/ext" -out "$work/crt" 2>/dev/null
openssl verify -CAfile "$ca_dir/ca.crt" -verify_hostname "$host" "$work/crt" >/dev/null
cp "$ca_dir/ca.crt" "$out/db_ca_cert"; cp "$work/crt" "$out/db_server_cert"; cp "$work/key" "$out/db_server_key"
echo "Certificado de $host emitido até $(openssl x509 -in "$work/crt" -noout -enddate | cut -d= -f2)."
