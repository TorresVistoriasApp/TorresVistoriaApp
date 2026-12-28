#!/usr/bin/env bash
# Gera as quatro imagens de produção a partir do código atual. Não publica nada.
#
#   build-images.sh <versão>     ex.: 2026.12.28-8c93a07
set -euo pipefail
release=${1:?informe a versão}
[[ "$release" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || { echo "Versão inválida." >&2; exit 1; }
cd "$(dirname "$0")/../../.."
revision=$(GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD 2>/dev/null || echo unknown)
if [ "$revision" != unknown ] && [ -n "$(GIT_OPTIONAL_LOCKS=0 git status --porcelain 2>/dev/null)" ]; then revision="$revision-dirty"; fi
args=(--build-arg "RELEASE=$release" --build-arg "REVISION=$revision")
for target in api operations proxy; do
  docker build "${args[@]}" -f infra/production/images/Dockerfile --target "$target" -t "torres/$target:$release" .
done
docker build "${args[@]}" -f infra/production/images/postgres.Dockerfile -t "torres/postgres:$release" .
docker image inspect --format '{{index .RepoTags 0}} {{.Id}}' torres/{api,operations,proxy,postgres}:"$release"
