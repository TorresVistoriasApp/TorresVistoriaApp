import type { IncomingHttpHeaders } from "node:http";
import type { FastifyRequest } from "fastify";
import { HttpError } from "../../../shared/errors/http-error.ts";
import type { SessionPrincipal } from "./session-service.ts";

/**
 * Sessão ESPERADA pelo cliente (isolamento entre abas, P1.5.3).
 *
 * O cookie é do navegador, não da aba: outra aba pode entrar com outra conta ou
 * trocar a empresa, e a requisição de uma tela antiga sairia com a sessão nova. O
 * cliente envia o id público da sessão que a tela mostra (o de
 * `GET /session/identity`) e o servidor recusa se não for a do cookie.
 *
 * Regras:
 * - Só RESTRINGE. A identidade vem sempre do cookie; o cabeçalho não autentica, não
 *   escolhe conta nem empresa, e nunca chega a uma consulta ao banco. Sabê-lo não dá
 *   acesso a nada.
 * - Comparar a sessão basta para conta e empresa: as duas são fixas em cada linha de
 *   `iam.sessions` (trocar de empresa cria outra sessão).
 * - Obrigatório em toda escrita de negócio de uma empresa (`expectedSessionRequired`, route-auth-policy.ts):
 *   ausência → 400 `EXPECTED_SESSION_REQUIRED`. Nas demais rotas é opcional, e conferido se vier.
 * - Roda depois do CSRF, que não muda. Como não é um cabeçalho "simples", outra
 *   origem só o envia com preflight aprovado (cors-policy.ts).
 * - Malformado ou repetido → 400; nunca é ignorado.
 */

export const EXPECTED_SESSION_HEADER = "x-torres-session";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Id esperado (minúsculas) ou `null` se o cliente não enviou. Lança 400 se malformado. */
export function readExpectedSession(headers: IncomingHttpHeaders): string | null {
  const value = headers[EXPECTED_SESSION_HEADER];
  if (value === undefined) return null;
  // Repetição chega como lista ou com ", " (Node): não passa no formato.
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.");
  return value.toLowerCase();
}

const expectedSessionRequired = () =>
  new HttpError(400, "EXPECTED_SESSION_REQUIRED", "Informe a sessão em uso (X-Torres-Session). Nada foi alterado.");

/** Lança 409 `SESSION_MISMATCH` se a sessão do cookie não é a esperada. O cookie não é alterado: ele é da outra aba. */
export function assertExpectedSession(
  request: FastifyRequest,
  session: Pick<SessionPrincipal, "sessionId" | "product">,
  { required = false }: { required?: boolean } = {},
): void {
  const expected = readExpectedSession(request.headers);
  if (expected === null) {
    if (!required) return;
    request.log.info({ code: "EXPECTED_SESSION_REQUIRED", method: request.method, route: request.routeOptions.url, product: session.product }, "expected session header missing");
    throw expectedSessionRequired();
  }
  if (expected === session.sessionId.toLowerCase()) return;
  request.log.info({ code: "SESSION_MISMATCH", method: request.method, route: request.routeOptions.url, product: session.product }, "expected session differs from cookie session");
  throw new HttpError(409, "SESSION_MISMATCH", "A sessão mudou em outra aba. Nada foi alterado.");
}
