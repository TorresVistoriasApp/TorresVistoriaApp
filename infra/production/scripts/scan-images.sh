#!/usr/bin/env bash
# Vulnerabilidades conhecidas nas imagens de produção (Grype, versão fixada). A imagem é lida de um arquivo: o scanner não
# recebe acesso ao Docker. Baixa só a base pública de vulnerabilidades. Sai com erro se houver falha crítica COM correção.
#
#   scan-images.sh <versão>
set -euo pipefail
export MSYS_NO_PATHCONV=1
release=${1:?informe a versão}
grype=anchore/grype:v0.124.0@sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77
volume="torres-scan-$$"
trap 'docker volume rm "$volume" >/dev/null 2>&1 || true' EXIT
docker volume create "$volume" >/dev/null
failed=0
for name in api operations proxy postgres; do
  echo "== torres/$name:$release"
  docker save "torres/$name:$release" \
    | docker run --rm -i --network none --user 0 -v "$volume:/work" --entrypoint sh "torres/postgres:$release" -c 'cat > /work/image.tar'
  docker run --rm -v "$volume:/work" -e GRYPE_DB_CACHE_DIR=/work/db -e TMPDIR=/work "$grype" docker-archive:/work/image.tar \
    --only-fixed --fail-on critical || failed=1
done
exit "$failed"
