import { sanitizeLogObject } from "./sanitize.ts";

/** Ids que o operador precisa para agir (qual laudo restaurar). O sanitizador oculta qualquer sequência longa, UUID incluído. */
const ID_FIELDS = ["id", "laudoId"];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Log dos processos sem Fastify: uma linha JSON por evento, já higienizada. Avisos e erros vão para stderr. */
export function createJobLogger(service: string) {
  const write = (level: "info" | "warn" | "error") => (object: Record<string, unknown>, message: string) => {
    const ids = Object.fromEntries(ID_FIELDS.filter((name) => typeof object[name] === "string" && UUID.test(object[name])).map((name) => [name, object[name]]));
    const entry = { level, time: new Date().toISOString(), service, msg: message, ...(sanitizeLogObject(object) as Record<string, unknown>), ...ids };
    (level === "info" ? process.stdout : process.stderr).write(`${JSON.stringify(entry)}\n`);
  };
  return { info: write("info"), warn: write("warn"), error: write("error") };
}
