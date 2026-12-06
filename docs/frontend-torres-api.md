# Cliente da API própria no frontend (P1.4.2)

Cliente HTTP e serviço de autenticação para a API própria (`server/`).
**Ainda não é usado pelas telas**: o login atual continua no Supabase até a
P1.4.3. Não há fallback entre os dois.

Código em `src/infra/torres-api/` e `src/config/torres-api.ts`.

## Configuração

| Variável | Obrigatória | Uso |
|---|---|---|
| `VITE_TORRES_API_BASE_URL` | Não | Origem da API (`https://api.exemplo.com`). Ausente = mesma origem. Em produção, só `https`. |

Não confundir com `VITE_API_URL`, que é o Supabase.

- **Mesma origem (recomendado, topologia A1).** O frontend chama
  `/api/v1/...`. Em desenvolvimento, o Vite repassa `/api` para
  `http://127.0.0.1:3333`.
- **Do lado do backend** (fora do frontend), a origem do frontend precisa
  estar em `AUTH_VISTORIA_ORIGINS`, por exemplo `http://localhost:3000` em
  desenvolvimento. O navegador envia `Origin` em todo `POST`, e o CSRF recusa
  origem fora da lista.
- **API em outra origem.** O CORS do backend libera as mesmas origens do
  CSRF, com credenciais. Os cookies passam a depender da política de
  `SameSite` (hoje `Lax`, pensada para a mesma origem).

## Uso

```ts
import { createTorresAuthApi, isTorresApiError } from "@/infra/torres-api";

const auth = createTorresAuthApi();

const session = await auth.getSession(); // { authenticated: false } não é erro
try {
  await auth.login({ email, password });
} catch (error) {
  if (isTorresApiError(error) && error.kind === "rate_limited") {
    // error.retryAfterSeconds
  }
}
await auth.logout(); // resolve só com 204 do backend
```

## Garantias do cliente

- **Cookies.** Usa `credentials: "include"`. O token nunca é lido, guardado
  nem enviado pelo JavaScript; o cookie é `HttpOnly`. Nada vai para
  `localStorage` ou `sessionStorage`.
- **CSRF**, conforme `server/src/modules/auth/http/csrf-guard.ts`. Em toda
  escrita o cliente envia `X-Torres-Request: 1` e `Content-Type:
  application/json`, com corpo JSON (`{}` quando não há corpo). `Origin` e
  `Sec-Fetch-Site` são do navegador; o cliente não os define.
- **Cache.** As requisições usam `cache: "no-store"` e `redirect: "error"`.
- **Erros.** Todo erro é um `TorresApiError` (subclasse de `AppError`), com
  `kind`, `status`, `code` do backend, `message`, `requestId` e
  `retryAfterSeconds` (do `Retry-After` ou de `details.retryAfterSeconds`).

| `kind` | Origem |
|---|---|
| `validation` | 400 |
| `unauthorized` | 401 |
| `forbidden` | 403 |
| `not_found` | 404 |
| `rate_limited` | 429 |
| `unavailable` | 503 |
| `server` | outros 5xx |
| `http` | outros status de erro |
| `network` | sem resposta do servidor |
| `aborted` | cancelada pelo chamador |
| `invalid_response` | resposta fora do contrato |

- **`network` não é logout.** Falha de rede nunca equivale a sessão encerrada
  nem a logout confirmado: `logout()` só resolve com 204.
- **Sem logs.** O cliente não escreve no console. O erro não carrega o corpo
  da requisição, cookies, cabeçalhos nem o corpo bruto da resposta.
- **Respostas validadas.** As respostas passam por schemas Zod iguais aos do
  backend. Campos desconhecidos são descartados, e uma resposta fora do
  contrato vira `invalid_response`.

## Contratos (P1.4.1)

| Método e caminho | Corpo | Sucesso |
|---|---|---|
| `POST /api/v1/vistoria/auth/login` | `{ email, password }` | 200 com o estado da sessão e o cookie |
| `POST /api/v1/vistoria/auth/logout` | `{}` | 204 (idempotente) |
| `GET /api/v1/vistoria/session` | — | 200 `{ authenticated: false }` ou o estado da sessão |

Campos do estado da sessão:
- `authenticated`;
- `principalType`;
- `activeTenantId`;
- `role`;
- `tenantSelectionRequired`;
- `mfaVerified`;
- `idleExpiresAt`;
- `absoluteExpiresAt`.

Não há refresh no frontend: o backend renova a sessão por inatividade a cada
requisição.

A compatibilidade com o backend real é verificada em
`tests/integration/torres-api-contract.test.ts`. Esse teste usa o cliente
contra `buildApp` real via `inject`, sem rede.
