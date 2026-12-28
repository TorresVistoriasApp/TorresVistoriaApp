import { closeSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Segredos da configuração: lista única, separação por processo e leitura por arquivo.
 *
 * Cada segredo vem da própria variável (`NOME`) OU de um arquivo (`NOME_FILE`, caminho absoluto; ex.: segredos do
 * Docker em /run/secrets). As duas juntas são recusadas: não há precedência nem alternativa silenciosa.
 * É o ÚNICO lugar que lê esses arquivos; env.ts recebe os valores já resolvidos e os valida como sempre.
 *
 * Mensagens trazem só o nome da variável e a regra: nunca o conteúdo, o caminho ou o erro do sistema (que cita o caminho).
 */

/** Tamanho máximo do arquivo. Folgado para o maior segredo real (8 chaves de MFA têm menos de 1 KiB). */
export const SECRET_FILE_MAX_BYTES = 16 * 1024;

const DATABASE_SECRETS = ["DATABASE_URL", "MAINTENANCE_DATABASE_URL", "MIGRATION_DATABASE_URL", "AUTH_CLEANUP_DATABASE_URL"] as const;
const R2_SECRETS = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
/** Destino da cópia dos arquivos e as chaves que os cifram (docs/backup-recovery.md). */
const FILE_BACKUP_SECRETS = ["FILE_BACKUP_ACCESS_KEY_ID", "FILE_BACKUP_SECRET_ACCESS_KEY", "FILE_BACKUP_KEYS"] as const;
const API_SECRETS = ["AUTH_RATE_LIMIT_HMAC_KEY", "MFA_ENCRYPTION_KEYS", "MFA_RECOVERY_HMAC_KEYS"] as const;

/** Todos os segredos da aplicação. Um segredo novo entra aqui e em `PROCESS_SECRETS`. */
export const SECRET_NAMES = [...DATABASE_SECRETS, ...R2_SECRETS, ...API_SECRETS, ...FILE_BACKUP_SECRETS] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

/** O que cada processo usa. O resto pertence a outro processo. */
export const PROCESS_SECRETS = Object.freeze({
  api: ["DATABASE_URL", ...R2_SECRETS, ...API_SECRETS],
  maintenance: ["MAINTENANCE_DATABASE_URL", ...R2_SECRETS],
  migrations: ["MIGRATION_DATABASE_URL"],
  // As duas chaves servem só para conferir o MFA de quem autoriza; os comandos sem emissor funcionam sem elas.
  adminRemote: ["MIGRATION_DATABASE_URL", "MFA_ENCRYPTION_KEYS", "AUTH_RATE_LIMIT_HMAC_KEY"],
  authCleanup: ["AUTH_CLEANUP_DATABASE_URL"],
  // R2_* aqui é uma credencial só de leitura do bucket principal.
  fileBackup: [...R2_SECRETS, ...FILE_BACKUP_SECRETS],
  recovery: ["MIGRATION_DATABASE_URL", ...R2_SECRETS, ...FILE_BACKUP_SECRETS],
}) satisfies Readonly<Record<string, readonly SecretName[]>>;
export type SecretProcess = keyof typeof PROCESS_SECRETS;

const PROCESS_LABEL: Record<SecretProcess, string> = {
  api: "da API em production",
  maintenance: "da manutenção de fotos em production",
  migrations: "das migrations remotas",
  adminRemote: "da administração remota",
  authCleanup: "da limpeza de autenticação em production",
  fileBackup: "da cópia dos arquivos em production",
  recovery: "da recuperação",
};

/**
 * - `shared` (development e test): segredos de outros processos podem estar no ambiente (um só `server/.env`). As
 *   conexões deles são lidas apenas para recusar credenciais iguais;
 * - `isolated` (production): segredo de outro processo é recusado, sem ser lido;
 * - `strict` (migrations e administração remotas): idem, e a variável definida como vazia também é recusada.
 */
export type SecretIsolation = "shared" | "isolated" | "strict";

export interface ResolvedSecrets {
  /** Ambiente com os valores dos arquivos no lugar das variáveis `_FILE`. Não altera `process.env`. */
  values: Record<string, string | undefined>;
  issues: string[];
  /** Algum arquivo ou combinação foi recusado: `values` está incompleto e não deve ser validado. */
  unreadable: boolean;
}

export function resolveSecrets(source: Readonly<Record<string, string | undefined>>, process: SecretProcess, isolation: SecretIsolation): ResolvedSecrets {
  const own: readonly SecretName[] = PROCESS_SECRETS[process];
  const values = { ...source };
  const issues: string[] = [];
  let unreadable = false;

  for (const name of SECRET_NAMES) {
    const fileVar = `${name}_FILE`;
    const file = source[fileVar];
    const direct = source[name];
    // `NOME=` equivale a não definida, como em toda a configuração. `NOME_FILE=` não: é um arquivo que faltou apontar.
    const hasDirect = direct !== undefined && direct.trim() !== "";
    const isForeign = !own.includes(name);

    if (isForeign && isolation !== "shared") {
      for (const variable of [...(hasDirect || (isolation === "strict" && direct !== undefined) ? [name] : []), ...(file !== undefined ? [fileVar] : [])]) {
        issues.push(`${variable} não pode estar no ambiente ${PROCESS_LABEL[process]}: cada processo recebe só a própria credencial.`);
      }
      continue;
    }
    if (file === undefined || (isForeign && !(DATABASE_SECRETS as readonly string[]).includes(name))) continue;

    delete values[fileVar];
    const result = hasDirect ? { problem: `${name} e ${fileVar} não podem ser definidas juntas; use só uma.` } : readSecretFile(fileVar, file);
    if ("problem" in result) {
      issues.push(result.problem);
      unreadable = true;
    } else {
      values[name] = result.value;
    }
  }
  return { values, issues, unreadable };
}

function readSecretFile(fileVar: string, file: string): { value: string } | { problem: string } {
  if (file.trim() === "") return { problem: `${fileVar} está vazia: informe o caminho do arquivo ou remova a variável.` };
  if (!path.isAbsolute(file)) return { problem: `${fileVar} deve ser um caminho absoluto.` };

  const buffer = Buffer.alloc(SECRET_FILE_MAX_BYTES + 1);
  let size = 0;
  try {
    // Antes de abrir: um FIFO ou dispositivo bloquearia a inicialização.
    if (!statSync(file).isFile()) return { problem: `O caminho de ${fileVar} não é um arquivo comum.` };
    const descriptor = openSync(file, "r");
    try {
      let read: number;
      while (size < buffer.length && (read = readSync(descriptor, buffer, size, buffer.length - size, null)) > 0) size += read;
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    const missing = (error as { code?: unknown } | null)?.code === "ENOENT";
    return { problem: `O arquivo de ${fileVar} ${missing ? "não existe" : "não pôde ser lido"}.` };
  }
  if (size > SECRET_FILE_MAX_BYTES) return { problem: `O arquivo de ${fileVar} passa do limite de ${SECRET_FILE_MAX_BYTES} bytes.` };

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
  } catch {
    return { problem: `O arquivo de ${fileVar} não é texto UTF-8 válido.` };
  }
  // Só UMA quebra de linha final (a que os editores e o `echo` acrescentam); o resto é parte do segredo.
  const value = text.replace(/\r?\n$/, "");
  return value.trim() === "" ? { problem: `O arquivo de ${fileVar} está vazio.` } : { value };
}
