import type { ApiConfig } from "../../../server/src/config/env.ts";

/**
 * Configuração de production apontada para o banco TEMPORÁRIO local, que não tem TLS. A regra de production continua
 * valendo em `loadConfig` (que recebe `DATABASE_TLS=verify`); só o objeto já validado é ajustado, e só em testes.
 */
export function withoutDatabaseTls(config: ApiConfig): ApiConfig {
  return { ...config, database: { ...config.database!, tls: "disable" } };
}
