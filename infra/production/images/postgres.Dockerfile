# syntax=docker/dockerfile:1
# PostgreSQL 17 de produção: imagem oficial + configuração, regras de acesso e provisionamento dos papéis.
ARG POSTGRES_IMAGE=postgres:17.12-bookworm@sha256:b05ed042e6779f57c6a9b67eb475035c254a7ac8b6dfb1280491aa5bd83da3b8
FROM ${POSTGRES_IMAGE}
# gosu só serve para trocar de root para postgres; aqui o container já inicia sem root.
RUN rm -f /usr/local/bin/gosu
COPY infra/production/postgres/postgresql.conf infra/production/postgres/pg_hba.conf /etc/torres/
COPY --chmod=0755 infra/production/postgres/start.sh infra/production/postgres/provision-roles.sh /usr/local/bin/
ARG RELEASE
ARG REVISION=unknown
LABEL org.opencontainers.image.version=${RELEASE} org.opencontainers.image.revision=${REVISION} br.com.torres.component=postgres
USER 999:999
ENTRYPOINT ["start.sh"]
CMD ["postgres"]
