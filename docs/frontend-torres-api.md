# Cliente da API própria no frontend (P1.4.2)

Cliente HTTP e serviço de autenticação para a API própria (`server/`).
É usado pelas telas do modo Torres **somente no servidor de desenvolvimento**
(`VITE_AUTH_PROVIDER=torres`); o fluxo Supabase original continua intacto e é o
único do build de produção. Não há fallback entre os dois.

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
- **Estado atual:** no servidor de desenvolvimento, `torres` carrega a entrada
  isolada `src/main-torres.tsx` (P1.4.3.4c.2, ver "Entrada isolada do modo
  Torres"), que monta `TorresAuthProvider` (P1.4.3.4c.3), os guards
  (P1.4.3.4c.4) e as telas mínimas (P1.4.3.4c.5).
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
armazenamento local. O provider React e a ligação ao modo `torres` já estão
implementados (P1.4.3.4c.3 a P1.4.3.4c.5), com uso restrito ao servidor de
desenvolvimento.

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

## Composição do modo Torres (P1.4.3.4c.1)

`src/app/torres/` monta a instância usada pela árvore React do modo Torres. É
criada uma vez pela entrada isolada `src/main-torres.tsx` (P1.4.3.4c.2).

```ts
import { createTorresAuthRuntime } from "@/app/torres";

const runtime = createTorresAuthRuntime(); // cliente HTTP real; { api } substitui a porta em testes
runtime.controller; // TorresAuthController
runtime.queryClient; // React Query exclusivo do modo Torres
runtime.dispose(); // descarte definitivo (fim da página/testes)
```

- **Uma instância por carregamento da página, fora do React.** O ponto de
  entrada cria a instância e a árvore React a recebe pronta. Montagens e
  remontagens (inclusive as duplas do `StrictMode`) reutilizam o mesmo
  controlador. Por isso o provider **não** pode chamar `dispose()` ao
  desmontar: o descarte é definitivo.
- **Sem singleton escondido:** a fábrica não guarda instância em variável de
  módulo; cada chamada cria controlador e cache independentes.
- **React Query próprio:** um `QueryClient` novo, nunca o
  `src/infra/query/query-client.ts` compartilhado com a aplicação Supabase.
- **Fronteira (`onBoundary`, os quatro motivos):** cancela as consultas em
  andamento e limpa consultas e mutações do cache Torres, antes de o
  controlador publicar o estado novo. Falha da limpeza →
  `error`/`cleanup_failed`, e a próxima transição tenta de novo.
- **`runSessionCleanup()` não é chamado** (auditoria da P1.4.3.4c.1):
  - o registro de `src/core/auth/session-cleanup.ts` é global do módulo e
    executa **todas** as tarefas registradas, de qualquer árvore;
  - hoje a única tarefa é a da árvore Supabase
    (`draft-system-provider.tsx`), que apaga **todos** os rascunhos offline
    (IndexedDB e `localStorage`) sem saber a que identidade ou empresa
    pertencem;
  - as falhas são registradas e engolidas, então uma falha nunca chegaria ao
    controlador como `cleanup_failed`.

  Uma limpeza de dados persistentes do modo Torres precisa de registro
  próprio e de falha propagada; fica para quando houver dados persistentes no
  modo Torres.
- **Isolamento verificado em teste**
  (`tests/unit/app/torres/torres-auth-runtime.test.ts`): o fecho de imports
  executáveis de `src/app/torres/` não chega ao Supabase, aos providers
  atuais, ao `queryClient` compartilhado nem ao `session-cleanup`.

## Entrada isolada do modo Torres (P1.4.3.4c.2)

Com `VITE_AUTH_PROVIDER=torres` no servidor de desenvolvimento, o HTML carrega
`src/main-torres.tsx` em vez de `src/main.tsx`. A troca acontece **no HTML**,
antes de o navegador pedir qualquer módulo: nada da entrada Supabase
(`main.tsx`, `bootstrap`, roteador, cliente Supabase) é carregado.

- **Plugin `torres:auth-entry` (`vite.config.ts`):**
  - ativo só em `serve` de desenvolvimento; nunca em `build` (qualquer
    `--mode`) nem em `preview`;
  - usa o valor efetivo resolvido pelo Vite (`config.env`: arquivos do
    `envDir` mais variáveis do processo, que têm precedência), o mesmo que o
    cliente recebe em `import.meta.env`;
  - aplica `resolveAuthProvider`: só o valor exato `torres` troca a entrada;
  - `transformIndexHtml` com `order: "pre"`, antes do processamento interno
    de HTML do Vite;
  - troca só o `src` da tag `<script type="module" src="/src/main.tsx">`;
    outros scripts e referências ficam intactos. Se essa tag não existir
    exatamente uma vez, a página falha em vez de cair na entrada Supabase.
- **`src/main-torres.tsx`:**
  - recusa carregar se o modo não for `torres`;
  - cria `createTorresAuthRuntime()` uma vez, no nível do módulo, fora do
    React, e entrega a instância à árvore (`StrictMode`);
  - não chama `dispose()` e não desmonta;
  - monta `TorresAuthProvider` com a instância (P1.4.3.4c.3) e, dentro dele,
    `TorresApp` (guards e destinos, P1.4.3.4c.4).
- **Build de produção:** inalterado. O plugin não participa; a recusa de
  `torres` continua; nada do modo Torres entra no pacote.
- **Testes:** `tests/unit/config/vite-torres-entry.test.ts` (servidor real do
  Vite em processo filho, com diretório e `.env` temporários) e
  `tests/unit/config/main-torres-entry.test.ts` (carregamento da entrada e
  grafo de imports).

## Provider React do modo Torres (P1.4.3.4c.3)

`TorresAuthProvider` (`src/app/torres/torres-auth-provider.tsx`) liga o
runtime ao React. A lógica fica em `createTorresAuthBindings`
(`torres-auth-session.ts`, sem React).

```tsx
<TorresAuthProvider runtime={runtime}>{children}</TorresAuthProvider>

const { state, pendingOperation, login, logout, switchTenant, revalidate, listTenants } = useTorresAuth();
```

- **Contexto (`useTorresAuth`):**
  - `state`: o `TorresAuthState` do controlador;
  - `pendingOperation`: `login`, `switch_tenant`, `logout` ou `null`;
  - `login`, `logout`, `switchTenant`, `revalidate`: repassados ao
    controlador, com as mesmas opções (`{ signal }`); resultados e erros são
    os dele;
  - `listTenants({ signal })`: cliente HTTP real (`createTorresAuthApi()`,
    criado no provider sem fazer requisição), com a validação Zod do contrato.
    Sem cache e sem guardar a lista.

  Nada de senha, token, cookie ou cabeçalhos. Fora do provider,
  `useTorresAuth` lança erro.
- **Estado:** `useSyncExternalStore` sobre `controller.subscribe` e
  `controller.getState`/`getPendingOperation`. O snapshot mantém a mesma
  referência enquanto nada muda. As escritas avisam os assinantes no início e
  no fim, porque a operação pendente muda sem publicação de estado.
- **Início e StrictMode:** o efeito chama `controller.start()` só enquanto o
  estado é `initializing`:
  - na montagem dupla do StrictMode, a segunda chamada reaproveita a requisição
    em andamento (deduplicação do controlador): uma requisição só;
  - uma remontagem depois da carga não reinicia;
  - `start()` não recebe sinal de cancelamento: a limpeza do StrictMode
    abortaria a requisição compartilhada com a segunda montagem;
  - o provider nunca chama `dispose()`; também não cria outro runtime nem
    outro `QueryClient`.
- **Revalidação:** `focus` e `online` na janela e `visibilitychange` no
  documento chamam `controller.revalidate()`, exceto com o documento oculto.
  - Eventos simultâneos (foco e visibilidade ao voltar à aba) compartilham a
    requisição.
  - Os ouvintes são instalados no efeito e removidos na limpeza.
  - Sem timers ou polling.
  - Falha de rede não desloga (regra do controlador: `stale` ou `error`).
  - Sem redirecionamento.
- **React Query:** `QueryClientProvider` com exatamente `runtime.queryClient`.
  A limpeza de fronteira continua na fábrica e no controlador; o provider não
  repete limpeza de cache.
- **`TorresAuthDevStatus`:** indicador de desenvolvimento, exibido por
  `TorresApp` abaixo da tela: mostra o estado e a operação pendente. Não é tela de login nem área
  autenticada.
- **Testes** (`tests/unit/app/torres/torres-auth-provider.test.ts`):
  - a ligação, com o controlador real, uma porta falsa e `EventTarget` do Node
    no lugar de `window`/`document`;
  - `listTenants` com o cliente real e um `fetch` falso;
  - o provider renderizado com `react-dom/server`.
- **Limitação:** o projeto não tem renderizador com efeitos (jsdom ou Testing
  Library). O StrictMode é reproduzido pela sequência montar → limpar →
  montar sobre `connect`. A linha `useEffect(() => bindings.connect(...))` em
  si só é coberta por leitura do código e typecheck.

## Guards e destinos do modo Torres (P1.4.3.4c.4)

`TorresApp` (`src/app/torres/torres-app.tsx`) aplica os guards sem roteador
externo: nada de React Router e nada do roteador atual. A lógica é pura, em
`src/app/torres/torres-routes.ts`.

**Princípio:** a tela é decidida **só pelo estado do controlador**
(`resolveTorresAccess`). O endereço é apenas sincronizado com o destino
permitido, por `history.replaceState` num efeito. Digitar um endereço,
recarregar ou voltar no histórico nunca mostra outro conteúdo, porque cada
estado tem um único destino.

| Estado do controlador | Tela | Endereço |
|---|---|---|
| `initializing` | carregamento | mantido (validado quando o estado chegar) |
| `transitioning` (`tenant_switch`/`sign_in`) | carregamento neutro, sem sessão | mantido |
| `unauthenticated` | login (mostra `lastError`) | `/login` |
| `error` (exceto `cleanup_failed`) | erro recuperável, com "Tentar novamente" (`revalidate`); nunca vai para o login | mantido |
| `error` `cleanup_failed` | bloqueio total, com "Tentar novamente" (o controlador repete a limpeza) | mantido |
| `authenticated`, membro com `tenantSelectionRequired` | seleção de empresa | `/selecionar-empresa` |
| `authenticated` `PLATFORM_ADMIN` | área da plataforma (sem empresa) | `/plataforma` |
| `authenticated`, membro com empresa e papel conhecido | área da empresa | `/empresa` |
| `authenticated` com `stale` | mesmo destino, com aviso de sessão desatualizada; não desloga | idem |
| `authenticated` fora das três formas do backend | erro `inconsistent_session` (falha fechada) | mantido |

As três formas aceitas são as que `GET /session` produz: `PLATFORM_ADMIN` sem
empresa, sem papel e sem seleção; membro com empresa e papel com permissões;
membro com seleção exigida, sem empresa e sem papel.

- **Endereço:**
  - só aceita exatamente o caminho do destino. Raiz, caminho desconhecido,
    barra final, maiúsculas, destino de outro estado, query string e
    fragmento são trocados pelo caminho do destino;
  - não há `pushState` e nada de sessão vai para o endereço;
  - voltar ou avançar no histórico (`popstate`) é reavaliado.
- **Troca de empresa:**
  - `transitioning` não carrega sessão, então nada da empresa anterior aparece;
  - a área protegida usa `key` = identidade + empresa (`torresAreaKey`), e
    outra empresa monta uma árvore nova; `stale` não muda a chave;
  - a limpeza de cache continua só na fábrica e no controlador; não há
    `runSessionCleanup()`.
- **Destinos:** login, seleção de empresa, área da empresa e área da plataforma
  ganharam telas mínimas na P1.4.3.4c.5 (seção seguinte).
- **Defesa de interface:** os guards não substituem a autorização do backend.
- **Testes** (`tests/unit/app/torres/torres-routes.test.ts`):
  - a matriz e a navegação com estados do **controlador real** (porta HTTP
    falsa), incluindo troca de empresa, novo login, sessão encerrada, logout,
    acesso direto, rota desconhecida e sessões fora do contrato;
  - o armazenamento de endereço com uma janela falsa;
  - `TorresApp` renderizado com `react-dom/server`.
- **Limitação:** sem renderizador com efeitos, a chamada a `replaceState` feita
  pelo efeito de `TorresApp` só é coberta por leitura de código e typecheck.
  O que `replace` faz está testado no armazenamento de endereço.

## Telas mínimas do modo Torres (P1.4.3.4c.5)

Telas em `src/app/torres/torres-screens.tsx`, montadas por `TorresApp` só no
destino que a matriz da P1.4.3.4c.4 permite. A lógica fica em
`src/app/torres/torres-forms.ts`, sem React.

| Tela | Contrato usado | Conteúdo |
|---|---|---|
| Login | `login({ email, password })` do provider | e-mail e senha, botão Entrar, envio único, erros por campo e do formulário |
| Seleção de empresa | `listTenants({ signal })` e `switchTenant(tenantId)` | carregamento, lista vazia, erro com nova tentativa, uma troca por vez |
| Área da empresa | sessão do controlador | papel na empresa, troca de empresa, sair, aviso `stale` |
| Área da plataforma | sessão do controlador | `PLATFORM_ADMIN` sem empresa, sair, aviso `stale`; nenhuma ferramenta administrativa |

- **Dados exibidos:** só os do contrato.
  - A lista de empresas tem `tenantId`, `role` e `displayName` (que pode ser
    nulo). Sem nome, aparece "Empresa sem nome (id)".
  - A sessão **não traz o nome da empresa nem dados do usuário** (nome,
    e-mail). A área da empresa mostra só o papel, com os rótulos de
    `src/core/rbac/roles.ts`.
  - `PLATFORM_ADMIN` não tem papel de empresa e não é `SUPER_ADMIN`.
- **Login:**
  - validação local mínima, com os limites do backend: e-mail obrigatório com
    3 a 320 caracteres e "@"; senha obrigatória e nunca aparada;
  - envia só `{ email, password }` pelo provider;
  - a senha sai do estado local depois de cada envio ao servidor;
  - nada em log, endereço, contexto ou cache;
  - erros pelo `kind` real: credenciais inválidas (`unauthorized`), limite de
    tentativas (`rate_limited`, com `Retry-After` quando houver),
    indisponibilidade, validação, recusa de segurança (`forbidden`/CSRF),
    rede, sessão não confirmada (cookies), operação em andamento e erro
    inesperado. Nenhuma mensagem técnica ou código interno aparece na tela.
- **Empresas:**
  - a lista fica no React Query do modo Torres (`["torres", "session",
    "tenants"]`, sem nova tentativa automática e `gcTime` 0); as fronteiras
    já limpam esse cache;
  - a lista só é pedida quando a seleção aparece;
  - `unauthorized` na lista → "Tentar novamente" chama `revalidate()`, e o
    controlador leva ao login;
  - na troca, o controlador passa por `transitioning` (carregamento neutro) e
    a área nova monta outra árvore.
- **Logout:** sai só com a confirmação do servidor. Em falha, a sessão continua e
  a tela informa.
- **Acessibilidade:** rótulos associados, `aria-invalid`/`aria-describedby`
  nos campos, mensagens com `role="alert"` ou `role="status"`, foco no campo
  com erro e botões desabilitados durante operações.
- **Fora desta etapa:** recuperação de senha, cadastro e Turnstile. O backend
  Torres não verifica Turnstile no login hoje: é requisito pendente, que exige
  contrato no backend antes do frontend.
- **Testes** (`tests/unit/app/torres/torres-screens.test.ts`): a lógica com o
  controlador real e `TorresApiError` reais, mais as telas renderizadas com
  `react-dom/server`.
- **Limitação:** sem jsdom ou Testing Library, nenhum clique, digitação ou envio
  real de formulário é executado. `onSubmit`/`onClick` e o carregamento da
  lista no navegador ficam cobertos por leitura de código e typecheck.

## Catálogo de tipos de vistoria (P1.4.4.2)

Primeiro dado de negócio no modo Torres. Backend, isolamento por empresa e
RLS estão em `docs/backend-business-data.md`.

- **Cliente:** `createTorresVistoriaApi().listInspectionTypes({ limit, offset, sort, signal })`
  (`src/infra/torres-api/vistoria-api.ts`).
  - `GET /api/v1/vistoria/inspection-types`, com paginação na query;
  - resposta validada por Zod (`price` em texto com 2 casas, ids únicos,
    página não maior que o limite);
  - opções fora dos limites → `RangeError`, sem requisição;
  - nenhuma empresa é enviada: ela vem da sessão.
- **Opção `query` do cliente HTTP:** nomes simples, valores texto ou número
  finito, `undefined` omitido. Nome que identifique empresa (`tenantId`,
  `tenant_id`...) → `TypeError`. O caminho continua sem `?`.
- **Tela:** `TorresInspectionTypesCatalog`, na área da empresa.
  - mostra carregamento, catálogo vazio, erro com "Tentar novamente" (sessão
    inválida chama `revalidate()`) e paginação de 20 em 20;
  - a lista fica no React Query do modo Torres
    (`["torres", "vistoria", "inspection-types", { limit, offset }]`); as
    fronteiras de sessão e empresa limpam esse cache, e a área remonta por
    empresa.
  - Não há cadastro nem edição nesta etapa.
- **Testes:** `tests/unit/infra/torres-api-vistoria.test.ts` e
  `tests/unit/app/torres/torres-inspection-types.test.ts`.
