# Cliente da API própria no frontend (P1.4.2)

Cliente HTTP e serviço de autenticação para a API própria (`server/`).
**Ainda não é usado pelas telas**: o login atual continua no Supabase até a
P1.4.3. Não há fallback entre os dois.

Código em `src/infra/torres-api/` e `src/config/torres-api.ts`.

## Configuração

| Variável | Obrigatória | Uso |
|---|---|---|
| `VITE_TORRES_API_BASE_URL` | Não | Origem da API (`https://api.exemplo.com`). Ausente = mesma origem. Em produção, só `https`. |
| `VITE_AUTH_PROVIDER` | Não | Provedor de autenticação (P1.4.3.4a). Ausente = `supabase` (padrão). `torres` = modo experimental e isolado, aceito só no servidor de desenvolvimento do Vite; todo build o recusa. |

Não confundir com `VITE_API_URL`, que é o Supabase.

### Modo de autenticação (`VITE_AUTH_PROVIDER`, P1.4.3.4a)

`src/config/auth-mode.ts` resolve o provedor com uma função pura, sem acesso
ao navegador: `resolveAuthProvider(raw, { prod })`. `getAuthProvider()` aplica
a mesma função às variáveis do build.

| Valor | Servidor de desenvolvimento (`vite`) | Qualquer build (`npm run build`, `vite build`, qualquer `--mode`) |
|---|---|---|
| ausente | `supabase` | `supabase`; o build funciona normalmente |
| `supabase` | `supabase` | `supabase`; o build funciona normalmente |
| exatamente `torres` | `torres` | **build recusado** (`AuthModeConfigError`) |
| qualquer outro (`Torres`, ` torres`, `torres `, `1`, `""`…) | `supabase` | `supabase`; não ativa o Torres nem bloqueia o build |

- **Supabase é o padrão** e continua sendo a autenticação do produto atual.
- **Torres** é experimental e isolado (regra B1): não pode usar dados do
  Supabase nem montar a árvore de autenticação do Supabase. As duas
  autenticações nunca convivem; o modo escolhe uma só.
- **Estado atual:** nada da aplicação usa o modo ainda. A escolha da árvore de
  providers vem nas etapas seguintes da P1.4.3.4.
- **Recusa no build:** está ativa em `vite.config.ts`. Em todo comando
  `build` (`npm run build` ou `vite build` direto), a configuração do Vite:
  1. carrega `VITE_AUTH_PROVIDER` pelo `loadEnv` nativo, no mesmo `envDir` da
     configuração (inclusive o de staging); as variáveis do processo têm
     precedência sobre os arquivos `.env`;
  2. aplica `resolveAuthProvider(valor, { prod: true })`.

  Com exatamente `torres`, o build falha com `AuthModeConfigError` **antes do
  empacotamento**. Isso vale para qualquer `--mode`, inclusive `staging` e
  `development`. A mensagem cita só o nome da variável e o valor recusado;
  nenhum outro valor de ambiente é impresso.
- **Onde o modo Torres funciona:** só no servidor de desenvolvimento do Vite
  (`vite`/`npm run dev`), que não é bloqueado.
- **Build padrão:** sem a variável, ou com qualquer valor diferente de
  `torres`, o build continua exatamente como antes.
- **Testes:** `tests/unit/config/auth-mode.test.ts` (função) e
  `tests/unit/config/vite-auth-mode-build.test.ts` (configuração real do Vite
  e `vite build` pela CLI).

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
| `GET /api/v1/vistoria/session/tenants` (P1.4.3.2) | — | 200 `{ tenants: [...] }` |
| `PUT /api/v1/vistoria/session/active-tenant` (P1.4.3.3) | `{ tenantId }` | 200 `{ session: { activeTenantId, idleExpiresAt, absoluteExpiresAt } }` e o novo cookie |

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

### Empresas da sessão (`listTenants`, P1.4.3.2)

```ts
const tenants = await auth.listTenants(); // TorresSelectableTenant[]
```

Resposta do backend:

```json
{ "tenants": [{ "tenantId": "<uuid>", "role": "INSPECTOR | SUPER_ADMIN", "displayName": "<texto> | null" }] }
```

- **Requisição:** `GET /api/v1/vistoria/session/tenants`, sem corpo, sem
  query e sem nenhum identificador de empresa. O cliente envia só o cookie da
  sessão.
- **Quem decide a lista:** **só a sessão autenticada**, no backend. Entram os
  vínculos ativos da conta da sessão, em empresas `trial`/`active`. Em
  produção, empresas `SUPER_ADMIN` sem MFA verificado ficam fora da lista.
  Empresas de outras contas nunca aparecem.
- **Ordem:** a do backend, preservada.
- **`displayName`:**
  - campo **obrigatório**, de `string` (1 a 200 caracteres) ou `null`;
  - `null` significa que a empresa ainda não tem nome;
  - o serviço não inventa texto alternativo, isso é decisão da interface;
  - exibir sempre como texto, nunca como HTML.
- **Lista vazia** (`[]`) é resposta válida. Acontece, por exemplo, com
  `PLATFORM_ADMIN` ou com conta sem empresa utilizável.
- **401 → `unauthorized`:** sem sessão válida, inclusive depois do logout.
  Diferente de `getSession`, que responde `{ authenticated: false }`.
  `network` não significa deslogado.
- **Validação da resposta** (`torresTenantListSchema`): é `invalid_response`
  se `displayName` faltar ou estiver fora do formato, se o papel for
  desconhecido, se `tenantId` não for UUID ou aparecer repetido, ou se
  `tenants` não for array. Campos extras são descartados.
- **Sem cache e sem persistência:** nada vai para `localStorage` ou
  `sessionStorage`. Quem guardar a lista (por exemplo, numa consulta do React
  Query) precisa descartá-la no logout e na troca de empresa.
- **Troca de empresa:** ver `switchTenant` abaixo.

### Troca de empresa (`switchTenant`, P1.4.3.3)

```ts
const result = await auth.switchTenant(tenantId); // TorresActiveTenantSwitch
// { activeTenantId, idleExpiresAt, absoluteExpiresAt }
const session = await auth.getSession(); // papel e estado da empresa nova
```

**Requisição**
- `PUT /api/v1/vistoria/session/active-tenant`, corpo exatamente
  `{ tenantId }`. Nenhum outro campo é enviado; o backend recusaria.
- Vai com `X-Torres-Request: 1`, `Content-Type: application/json` e o cookie
  da sessão, como toda escrita do cliente. O `Origin` é do navegador.

**De onde vem o `tenantId`**
- Use sempre um `tenantId` devolvido por `listTenants()`.
- Quem decide se a empresa é selecionável é o backend: vínculo ativo da conta
  da sessão, empresa `trial`/`active` e, em produção, `SUPER_ADMIN` só com MFA
  verificado.
- `tenantId` que não seja UUID → `TypeError`, **sem** requisição.

**O que a troca faz com a sessão**
- **Gira a sessão:** o backend revoga a sessão anterior, cria a sucessora
  (mesma família, mesmo estado de MFA, mesma expiração absoluta) e o navegador
  recebe o novo cookie `HttpOnly` sozinho.
- **O token anterior para de autenticar** na hora.
- O cliente não guarda token nem sessão.

**Retorno**
- Só `activeTenantId`, `idleExpiresAt` e `absoluteExpiresAt`.
- **Não traz o papel.** Campos extras da resposta são descartados.
- Se o `activeTenantId` devolvido for diferente do pedido (a comparação
  ignora maiúsculas e minúsculas), o resultado é `invalid_response`.

**Obrigações do consumidor depois de uma troca bem-sucedida**
1. Chamar `getSession()` para obter papel e estado da empresa nova.
2. Limpar todo cache associado à empresa anterior (consultas, dados offline),
   por exemplo com `queryClient.clear()` e as limpezas de sessão registradas.
3. Fazer **uma troca por vez**. Duas trocas simultâneas disputam a mesma
   sessão: uma vence e a outra recebe `not_found` (ou `unauthorized`, se já
   usar o token antigo).
4. Não tratar como logout definitivo um `unauthorized` de requisição que
   estava em andamento durante a troca (ela levava o token antigo); consultar
   `getSession()`.

**Erros**

| `kind` (status) | Quando |
|---|---|
| `not_found` (404, código `TENANT_NOT_SELECTABLE`) | Empresa inexistente, de outra conta, inativa, sem vínculo ativo, SUPER_ADMIN sem MFA em produção, ou troca concorrente perdida. A resposta é a mesma em todos os casos |
| `unauthorized` (401) | Sem sessão válida |
| `forbidden` (403) | CSRF ou origem recusados |
| `validation` (400) | Corpo recusado |
| `rate_limited` (429, `retryAfterSeconds`) | Limite geral, ou o da troca (por IP e por sessão) |
| `server` (500) | Falha interna; a troca é desfeita e o cookie não muda |
| `unavailable` (503) | Serviço indisponível |
| `invalid_response` | Resposta fora do contrato |

**Falha de rede (`network`)**
- O resultado da troca é **desconhecido**: a resposta pode ter se perdido
  **depois** que o servidor já girou a sessão.
- Antes de qualquer nova tentativa, chame `getSession()`:
  - autenticado → a sessão atual vale, e você vê qual empresa ficou ativa;
  - `{ authenticated: false }` → leve ao login.
- Uma resposta perdida depois da rotação deixa o navegador com o token antigo,
  já revogado, e pode exigir novo login. Isso é consequência do desenho de
  rotação; não há como repetir a troca de forma idempotente.

**Estado atual:** nenhuma tela ou contexto chama `switchTenant` ainda
(regra B1).

A compatibilidade com o backend real é verificada em
`tests/integration/torres-api-contract.test.ts`. Esse teste usa o cliente
contra `buildApp` real via `inject`, sem rede.

## Controlador de autenticação Torres (P1.4.3.4b)

`src/core/auth/torres/` contém o controlador da sessão do modo Torres. É
TypeScript puro: não usa React, Supabase, `src/infra`, APIs do navegador nem
armazenamento local. Ainda **não é usado pela aplicação**; o provider React e
a ligação ao modo `torres` vêm nas próximas etapas.

```ts
import { createTorresAuthController } from "@/core/auth/torres";

const controller = createTorresAuthController({
  api: createTorresAuthApi(), // injeção: qualquer implementação de TorresAuthPort
  onBoundary: async ({ reason }) => {
    /* limpar caches da sessão/empresa anterior */
  },
});
await controller.start();
```

**Porta (`TorresAuthPort`)**
- Usa só `login`, `getSession`, `switchTenant` e `logout`, com os campos
  reais do backend.
- O cliente real (`createTorresAuthApi()`) satisfaz a porta. Isso é verificado
  em `tests/unit/core/auth/torres/torres-auth-isolation.test.ts`, que também
  confirma que o núcleo não chega a React, Supabase nem `src/infra`.

**Estados**

| `status` | Significado |
|---|---|
| `initializing` | Antes da primeira resposta |
| `unauthenticated` | Sem sessão (`lastError`: falha da última consulta, se houver; `session_not_confirmed` se um login aceito não foi confirmado por `getSession()`) |
| `authenticated` | `session` (visão de `getSession()`, só os campos do contrato), `permissions` (`createPermissionChecker(role)`, só para membro com empresa ativa) e `stale` (última revalidação falhou sem encerrar a sessão) |
| `transitioning` | `reason: "tenant_switch"` (troca de empresa confirmada ou incerta) ou `"sign_in"` (login com sessão anterior no navegador); o principal anterior já foi descartado |
| `error` | Sem sessão conhecida e sem resposta válida (recuperável com `revalidate()`); `cleanup_failed` se a limpeza de fronteira falhou |

**Operações:** `start`, `revalidate`, `login`, `switchTenant`, `logout`, `subscribe`,
`getState`, `getPendingOperation` e `dispose`.

**Garantias**
- **Falha de rede não é logout:** com sessão conhecida, ela vira `stale`; sem
  sessão conhecida, o estado vai para `error`. `{ authenticated: false }` ou
  401 levam a `unauthenticated`.
- **Respostas antigas são descartadas** por um contador de geração.
- **Revalidações** simultâneas compartilham uma requisição. Durante uma
  troca ou um logout, a revalidação espera a escrita terminar, para não
  enviar o token anterior.
- **Uma escrita por vez:** troca ou logout. A segunda chamada recebe
  `TorresAuthBusyError`.
- **Troca de empresa:**
  - o estado só muda depois da resposta;
  - confirmada a troca, o principal anterior vira `transitioning`, o
    `onBoundary("tenant_changed")` roda e o papel novo vem de `getSession()`;
  - recusa do servidor (`not_found`, `forbidden`, `rate_limited` etc.)
    deixa o estado intacto;
  - resultado desconhecido (`network`, `aborted`, `invalid_response`)
    descarta o principal, limpa e consulta o servidor, sem supor sucesso.
- **Logout:** o estado só é limpo com o 204 do servidor.
- **Login (P1.4.3.4b.1):**
  - as credenciais (`{ email, password }`) só são repassadas à API; nunca
    ficam no estado;
  - a resposta do login é só a confirmação. O estado publicado vem de
    `getSession()`, com a mesma resolução de sessão e permissões da
    revalidação, e nada é inventado a partir das credenciais;
  - recusa do servidor (`validation`, `unauthorized` = credenciais
    inválidas, `rate_limited`, `unavailable`, `forbidden`) ou cancelamento
    (`aborted`): erro relançado com o `kind`, estado anterior intacto
    (inclusive uma sessão existente);
  - resultado desconhecido (`network`, `invalid_response`): o servidor pode
    ter criado a sessão, então o controlador consulta `getSession()` e publica
    o que o servidor confirmar;
  - login com sessão anterior no navegador é **troca de identidade**: o
    principal anterior é descartado (`transitioning`/`sign_in`) e
    `onBoundary("signed_in")` roda antes de publicar o novo;
  - login aceito sem sessão confirmada por `getSession()` →
    `TorresAuthSessionNotConfirmedError` (`reason`: `null` se o servidor disse
    que não há sessão; senão, a falha da consulta);
  - uma operação por vez também vale para o login: login, troca e logout se
    excluem (`TorresAuthBusyError`).
- **`onBoundary`:**
  - roda antes de publicar um estado de outra sessão ou empresa: troca
    confirmada ou incerta, login com sessão anterior, logout, sessão encerrada,
    ou empresa diferente
    detectada na revalidação (por exemplo, uma troca feita em outra aba);
  - se falhar, o estado vira `error`/`cleanup_failed`, e a próxima
    transição tenta limpar de novo antes de publicar.
- **O controlador não chama `runSessionCleanup()` nem apaga rascunhos
  offline:** essa decisão fica com o consumidor.
