# syntax=docker/dockerfile:1
# Imagens de produção da Torres Vistoria (docs/backend-production-infra.md). Alvos: api, operations, proxy.
# Contexto: raiz do repositório. Gere com infra/production/scripts/build-images.sh.
#
# Bases fixadas por digest. Para atualizar: troque versão e digest juntos e repita a homologação.
ARG NODE_IMAGE=node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG CADDY_IMAGE=caddy:2.11.9@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7

# --- Compilação (nenhuma camada daqui vai para as imagens finais) ---
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM deps AS server-build
COPY server/tsconfig.json server/
COPY server/src server/src
RUN npm run build --workspace=server && find server/dist -name '*.map' -delete

FROM deps AS frontend-build
COPY tsconfig.json tsconfig.app.json tsconfig.node.json vite.config.ts index.html ./
COPY scripts scripts
COPY public public
COPY src src
RUN npm run build:torres

FROM ${NODE_IMAGE} AS server-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
RUN npm ci --ignore-scripts --omit=dev --workspace=server --include-workspace-root=false --no-audit --no-fund \
  && rm -rf node_modules/@torres node_modules/.package-lock.json && mkdir -p server/node_modules \
  && find node_modules -type f \( -name '*.test.*' -o -name '*.spec.*' -o -name '*.map' -o -name '*.pem' -o -name '*.key' \) -delete

# --- Base de execução do Node: sem npm, yarn, corepack ou Perl (nada aqui os usa, e o Perl concentra falhas sem correção) ---
FROM ${NODE_IMAGE} AS runtime
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && dpkg --purge --force-remove-essential --force-depends perl-base
ENV NODE_ENV=production
WORKDIR /app/server
COPY --from=server-deps /app/node_modules /app/node_modules
COPY --from=server-deps /app/server/node_modules /app/server/node_modules
COPY server/package.json ./
COPY --from=server-build /app/server/dist ./dist
ARG RELEASE
ARG REVISION=unknown
LABEL org.opencontainers.image.version=${RELEASE} org.opencontainers.image.revision=${REVISION} br.com.torres.component=server

# API e processos periódicos (auth-cleanup, photo-maintenance, file-backup). Sem os comandos administrativos e sem as migrations.
FROM runtime AS api
RUN rm -f dist/migrate.js dist/migrate-remote.js dist/admin-remote.js dist/recovery.js
COPY infra/production/images/api-healthcheck.mjs /app/healthcheck.mjs
ARG RELEASE
ENV API_VERSION=${RELEASE} API_HOST=0.0.0.0 API_PORT=3333
USER 10001:10001
CMD ["node", "dist/main.js"]

# Operações: migrations remotas, administração e recuperação dos arquivos. Executada sob demanda, nunca fica no ar.
FROM runtime AS operations
RUN rm -f dist/main.js dist/migrate.js dist/auth-cleanup.js dist/photo-maintenance.js dist/file-backup.js
COPY server/migrations ./migrations
COPY server/migrations.manifest.json ./
USER 10001:10001
CMD ["node", "dist/migrate-remote.js", "status"]

# Proxy + frontend. A cópia do binário tira a capability de arquivo do Caddy, incompatível com cap_drop: ALL
# (as portas do container são altas, então ela não faz falta).
FROM ${CADDY_IMAGE} AS caddy-binary
RUN cp /usr/bin/caddy /caddy

FROM ${CADDY_IMAGE} AS proxy
# Correções do Alpine publicadas depois da imagem oficial; curl e as ferramentas de capability não são usados.
RUN rm -f /usr/bin/caddy && rm -rf /usr/share/caddy && apk upgrade --no-cache && apk del --no-cache curl libcap
COPY --from=caddy-binary /caddy /usr/bin/caddy
COPY infra/production/caddy /etc/caddy
COPY --from=frontend-build /app/dist-torres /srv/app
RUN mkdir -p /data/caddy /config/caddy && chown -R 10002:10002 /data /config
ENV XDG_DATA_HOME=/data XDG_CONFIG_HOME=/config
ARG RELEASE
ARG REVISION=unknown
LABEL org.opencontainers.image.version=${RELEASE} org.opencontainers.image.revision=${REVISION} br.com.torres.component=proxy
USER 10002:10002
EXPOSE 8080 8443
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
