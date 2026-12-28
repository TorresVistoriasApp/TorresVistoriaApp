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
| `VITE_AUTH_PROVIDER` | Não | Provedor de autenticação (P1.4.3.4a). Ausente = `supabase` (padrão). `torres` = modo isolado, aceito no servidor de desenvolvimento do Vite e no build próprio (`npm run build:torres`); o build padrão o recusa. |

Não confundir com `VITE_API_URL`, que é o Supabase.

### Modo de autenticação (`VITE_AUTH_PROVIDER`, P1.4.3.4a)

`src/config/auth-mode.ts` resolve o provedor com uma função pura, sem acesso
ao navegador: `resolveAuthProvider(raw, { prod, torresBuild })`. `getAuthProvider()` aplica
a mesma função às variáveis do build.

| Valor | Servidor de desenvolvimento (`vite`) | Build padrão (`npm run build`, `vite build`, qualquer `--mode`) |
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
  Torres"), que monta o aplicativo completo (P1.5.3.3), sem alcançar o
  Supabase. Módulos ainda não integrados mostram indisponibilidade.
- **`npm run dev`:** com `torres`, a guarda de desenvolvimento aceita um
  `.env.local` que aponte para o Supabase de produção, porque ele não é usado (ver
  `docs/operational-guards.md`).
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
- **Onde o modo Torres funciona:** no servidor de desenvolvimento do Vite
  (`vite`/`npm run dev`) e no build de produção próprio (seção seguinte).
- **Build padrão:** sem a variável, ou com qualquer valor diferente de
  `torres`, o build continua exatamente como antes.
- **Testes:** `tests/unit/config/auth-mode.test.ts` (função) e
  `tests/unit/config/vite-auth-mode-build.test.ts` (configuração real do Vite
  e `vite build` pela CLI).

### Build de produção Torres (`npm run build:torres`)

Gera `dist-torres/`, usado pela imagem do proxy (`docs/backend-production-infra.md`). O build padrão não muda.

- Exige `TORRES_PRODUCTION_BUILD=1` **e** `VITE_AUTH_PROVIDER=torres`, que o script define. Uma sem a outra é recusada, e
  outro valor na primeira também.
- Não lê nenhum `.env`. Além do provedor, só aceita `VITE_APP_NAME` e `VITE_APP_URL`; qualquer outra `VITE_*` é recusada.
- Usa a entrada `main-torres.tsx`, com service worker e recuperação de chunks. A API é a da mesma origem.
- No fim, varre os arquivos: endereço, SDK ou chave do Supabase, JWT, segredo do servidor, chave privada ou mapa de código
  reprovam e apagam o resultado.
- Navegadores: Chrome e Edge 89, Firefox 89 e Safari 15 em diante (a entrada usa `await` no nível do módulo).

**Ainda sem integração neste build** (o menu mostra "Ainda não disponível"): recuperação, redefinição e troca de senha; cadastro e
aprovação de vistoriador; financeiro, receitas e despesas; relatórios gerenciais; usuários; cadastros pendentes; auditoria;
administração de empresas e vistoriadores; e toda a área autenticada do Torres Consulta. As páginas institucionais funcionam,
mas os textos de "Sobre" e "Ajuda" ainda dizem que a autenticação é do Supabase.

Testes: `tests/unit/config/torres-build.test.ts`.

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
| `POST /api/v1/vistoria/auth/login` | `{ email, password }` | 200 com o estado da sessão e o cookie; conta com MFA: 200 `{ authenticated: false, mfaRequired: true, mfaExpiresAt }`, sem sessão |
| `POST /api/v1/vistoria/auth/mfa/verify` (P1.5.3.6) | `{ code }` ou `{ recoveryCode }` | 200 com o estado da sessão e o cookie |
| `POST /api/v1/vistoria/session/mfa/elevation` (P1.5.3.6) | `{ code }` ou `{ recoveryCode }` | 200 `{ elevation: { expiresAt, recoveryCodesRemaining } }` |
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
- Usa só `login`, `verifyMfa`, `getSession`, `switchTenant` e `logout`, com os campos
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

**Operações:** `start`, `revalidate`, `login`, `verifyMfa`, `cancelMfa`, `switchTenant`, `logout`,
`subscribe`, `getState`, `getMfaChallenge`, `getPendingOperation` e `dispose`.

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
- **Fronteira (`onBoundary`):** nos quatro motivos, cancela as consultas em
  andamento, limpa consultas e mutações do cache Torres e fecha o espaço local,
  antes de o controlador publicar o estado novo. O trabalho local depende do motivo:

  | Motivo | Trabalho local |
  |---|---|
  | `tenant_changed` (troca de empresa) | preservado |
  | `signed_in` (login por cima de uma sessão) | preservado |
  | `session_ended` (expirada, revogada ou encerrada por outra aba) | preservado |
  | `signed_out` (saída pedida e aceita pelo servidor) | **apagado** (ver "Sair") |

- **Falha ao fechar ou apagar não é silenciosa:** vira `error`/`cleanup_failed`, a
  interface fica bloqueada, nenhum espaço abre, e a próxima transição tenta de novo.
- **`runSessionCleanup()` não é chamado:** o registro de
  `src/core/auth/session-cleanup.ts` é global do módulo, pertence ao fluxo Supabase e
  tem tarefas de outros subsistemas. Ele também propaga as falhas.
- **Isolamento verificado em teste**
  (`tests/unit/app/torres/torres-auth-runtime.test.ts`): o fecho de imports
  executáveis de `src/app/torres/` não chega ao Supabase, aos providers
  dele, ao `queryClient` compartilhado nem ao `session-cleanup`.

## Entrada isolada do modo Torres (P1.4.3.4c.2)

Com `VITE_AUTH_PROVIDER=torres` no servidor de desenvolvimento, o HTML carrega
`src/main-torres.tsx` em vez de `src/main.tsx`. A troca acontece **no HTML**,
antes de o navegador pedir qualquer módulo: nada da entrada Supabase
(`main.tsx`, `bootstrap`, cliente Supabase) é carregado.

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
  - recusa carregar se o modo não for `torres`, antes de importar o aplicativo;
  - cria `createTorresAuthRuntime()` uma vez, no nível do módulo, fora do
    React, e entrega a instância à árvore (`StrictMode`);
  - não chama `dispose()` e não desmonta;
  - monta `TorresAuthProvider` com a instância (P1.4.3.4c.3) e, dentro dele,
    `TorresApp` (aplicativo completo, P1.5.3.3).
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

const { state, pendingOperation, login, logout, switchTenant, revalidate, listTenants, getIdentity } = useTorresAuth();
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
- **`TorresAuthDevStatus`:** marca "Modo Torres (desenvolvimento)" no canto da
  tela. Sem dados da sessão.
- **Testes** (`tests/unit/app/torres/torres-auth-provider.test.ts`):
  - a ligação, com o controlador real, uma porta falsa e `EventTarget` do Node
    no lugar de `window`/`document`;
  - `listTenants` com o cliente real e um `fetch` falso;
  - o provider renderizado com `react-dom/server`.
- **Limitação:** o projeto não tem renderizador com efeitos (jsdom ou Testing
  Library). O StrictMode é reproduzido pela sequência montar → limpar →
  montar sobre `connect`. A linha `useEffect(() => bindings.connect(...))` em
  si só é coberta por leitura do código e typecheck.

## Conta autenticada (`getIdentity`, P1.5.3.1)

`GET /api/v1/vistoria/session/identity` devolve o que a interface exibe e que
`GET /session` não traz:

```json
{
  "session": { "id": "uuid" },
  "account": { "id": "uuid", "email": "conta@exemplo.test", "name": null },
  "tenant": { "id": "uuid", "displayName": "Empresa", "role": "INSPECTOR" }
}
```

- `session.id` é o id público da sessão (`iam.sessions.id`). Não é o token nem autentica. Muda a cada login e a cada
  troca de empresa, continua o mesmo na renovação por inatividade e deixa de valer no logout ou na revogação. É o mesmo id
  que `GET /session/sessions` já mostrava ao dono.
- Conta e empresa vêm só da sessão; nada é aceito do cliente.
- `name` é sempre `null`: `iam.accounts` não tem coluna de nome.
- `tenant` é `null` sem empresa escolhida e para `PLATFORM_ADMIN`.
- Sem sessão, ou com a identidade recusada por `loadPrincipal` (vínculo, empresa,
  conta ou MFA) → 401, sem e-mail nem nome.
- Código: `server/src/modules/auth/session/session-identity.ts` e
  `session-identity.routes.ts`. Sem migration.

## Sessão esperada (`X-Torres-Session`)

O cookie é do navegador, não da aba. Se outra aba entra com outra conta ou troca a empresa, uma requisição da tela antiga
sairia com a sessão nova. Cada requisição declara a sessão que a tela mostra, e o **servidor** recusa se não for a do
cookie: `409 SESSION_MISMATCH`, sem executar nada e sem mexer no cookie.

- **Só restringe.** A identidade continua vindo do cookie. O cabeçalho não escolhe conta nem empresa e não chega ao banco.
- **Basta a sessão.** Conta e empresa são fixas em cada sessão, e o papel `torres_runtime` nem tem permissão para
  alterá-las no banco. Trocar de empresa cria outra sessão.
- **Obrigatório em toda escrita de vistoria** (P1.5.3.4): POST, PUT, PATCH e DELETE de negócio de uma empresa. A exigência
  é derivada da política da rota (`expectedSessionRequired`, em `route-auth-policy.ts`), não declarada: uma rota nova de
  escrita, inclusive de upload, já nasce protegida. Hoje são criar, editar, arquivar, desarquivar e excluir vistoria.
- **Opcional** nas demais rotas com sessão (leituras, logout, troca de empresa, gerenciamento de sessões, MFA e
  administração da plataforma), e conferido se vier.
- **CSRF não muda** e roda antes. O cabeçalho foi incluído na lista do CORS, que só vale para as origens já permitidas.
- **Onde:** todas as rotas com sessão (`auth-plugin.ts`) e o logout, que é rota pública. Não é conferido em
  `GET /session`, `GET /session/identity` e no login, que servem para descobrir ou criar a sessão.

| Situação | Resposta |
|---|---|
| Ausente numa escrita de vistoria | `400 EXPECTED_SESSION_REQUIRED` |
| Malformado ou repetido | `400 VALIDATION_ERROR` |
| Diferente da sessão do cookie | `409 SESSION_MISMATCH` |
| Sem cookie, sessão revogada ou expirada | `401 UNAUTHORIZED`, mesmo com o cabeçalho |
| Falha de CSRF | `403 FORBIDDEN`, antes de tudo |

Em todas, nada é executado: a recusa vem antes da identidade, do corpo, do handler e de qualquer transação.

No cliente (`http-client.ts`), a opção `session` de cada requisição:

| Valor | Uso | Comportamento |
|---|---|---|
| `required` (padrão) | dados de negócio | sem sessão aberta nem sai; resposta que chegar depois de a sessão mudar é descartada |
| `declared` | logout, listar e trocar empresa | declara a sessão se conhecida |
| `none` | descobrir ou criar a sessão | não declara |

No 409, o erro é `session_changed`, o espaço local desta aba é bloqueado e o controlador consulta o servidor na hora.
"Sair" numa tela antiga não encerra a outra sessão nem apaga nada, porque a saída não aconteceu: a aba passa a mostrar a
sessão atual.

**Limite:** a conferência é feita no início da requisição. Uma escrita já autorizada conclui mesmo que o logout aconteça
no meio, sempre na conta e na empresa de origem. **As futuras rotas de rascunhos, fotos e arquivos devem reconferir a
sessão dentro da transação, antes da gravação**, travando a sessão como `lockActiveSession` faz em `confirmRecentMfa`.

## Contextos neutros (P1.5.3.2)

As telas, os guards e o shell leem `useSession`, `useAuth`, `usePrincipal`,
`useUser` e `useTenantContext`. Os arquivos desses contextos não importam mais o
Supabase: cada provedor os preenche.

| Contexto | Supabase | Torres |
|---|---|---|
| Sessão, identidade e autenticação | `src/core/auth/supabase/` | `src/app/torres/torres-app-session.tsx` |
| Usuário | `UserProvider`, derivado do perfil | idem |
| Empresa | `src/core/tenant/supabase-tenant-provider.tsx` | idem |
| Permissões | `PermissionProvider` (o mesmo) | `PermissionProvider` (o mesmo) |

- O modo Torres não inventa dados: perfil, foto, plano e configurações da empresa
  são `null`; a empresa tem só identificador e nome.
- Papel e empresa vêm da sessão do controlador. A identidade só acrescenta
  e-mail e nomes, e é recusada se for de outra empresa ou trouxer outro papel:
  uma conta nunca aparece com as permissões de outra.
- **Fronteiras** (troca de empresa, logout, fim da sessão, novo login): as memórias
  são esvaziadas e o espaço local é fechado. Só a saída pedida apaga dados (ver a
  política abaixo). Falha → `cleanup_failed`, com a interface bloqueada.
- **Outra conta na mesma empresa, ou login novo da mesma conta** (em outra aba),
  também encerra a sessão anterior: `GET /session` não traz a conta nem a sessão, então a mudança é
  detectada pelo id da sessão na identidade.
- A saída pedida alcança só os espaços da conta que saiu, em todas as empresas dela.
- **Armazenamento separado por provedor** (`src/config/provider-storage.ts`): a
  origem (`localhost:3000`) é a mesma nos dois modos, então os nomes no IndexedDB e
  no `localStorage` são diferentes. O Supabase mantém os de sempre, sem migração; o
  modo Torres usa o prefixo `torres-api:`. Nenhuma limpeza de um modo alcança o
  outro. O consentimento LGPD também é separado: o aviso aparece uma vez em cada modo.

### Armazenamento por empresa, conta e sessão

As telas de rascunho e foto continuam indisponíveis. O armazenamento abaixo está pronto e testado, sem nenhuma tela que o
use. Prazo e aviso de retenção (P1.5.3.5): `docs/local-data-encryption-spec.md`.

| Mecanismo | Provedor | Empresa | Conta | Sessão |
|---|---|---|---|---|
| IndexedDB (rascunhos, fila de vistorias e de fotos) | no nome | no nome | no nome | registro de encerradas, na transação da gravação |
| `localStorage` (ponteiros do rascunho) | no nome | no nome | no nome | contexto fechado na troca |
| Cache de consultas | cliente próprio | esvaziado na troca | esvaziado na troca | esvaziado na troca |
| Memória registrada (`session-memory.ts`) | esvaziada | esvaziada | esvaziada | esvaziada |
| Árvore React | entrada própria | remonta | remonta | remonta |
| Requisições | cliente próprio | pela sessão | pela sessão | conferida pelo servidor |
| Consentimento LGPD | no nome | é preferência do aparelho | idem | idem |

Nome: `torres-api:<base>:<empresa>:<conta>`. O espaço só abre depois de o servidor confirmar a identidade e fecha em
toda fronteira. Se o encerramento falhar, nada novo abre até ele concluir.

**Política de preservação (P1.5.3.4).** Os dados pertencem a provedor + conta + empresa. A sessão só controla quem pode
operá-los agora.

| Situação | Dados no aparelho | Espaço |
|---|---|---|
| Troca de empresa | mantidos | o da anterior fecha; abre o da escolhida |
| Sessão expirada ou revogada | mantidos | fecha; reabre para a mesma conta, confirmada pelo servidor |
| Login novo da mesma conta | mantidos | reabre na sessão nova; a antiga não grava mais |
| Outra conta, mesmo da mesma empresa | mantidos | nunca vê o da anterior |
| Servidor recusa a identidade ou responde 409 | mantidos | bloqueado na hora |
| Sem rede, aplicativo aberto | mantidos | continua aberto |
| Recarregar sem rede | mantidos | não abre |
| Sair, confirmado pelo usuário e pelo servidor | **apagados**, em todas as empresas da conta | fecha |
| Sair, recusado (409) ou sem resposta | mantidos | 409: fecha; sem resposta: a sessão continua |

Ao fechar sem apagar, a sessão é registrada como encerrada dentro do próprio espaço, na mesma transação das gravações:
uma aba que não soube da troca é recusada no disco.

O espaço único de antes (`torres-api:<base>`, sem empresa nem conta) não é mais lido, alterado nem apagado. Só existe em
máquinas de desenvolvimento.

### "Sair" e a limpeza interrompida (P1.5.3.5)

Regra central: **sem confirmação válida da saída solicitada, nenhum dado é apagado.**

1. **Verificação** do trabalho guardado em todas as empresas da conta. São três resultados: vazio, encontrado ou
   **desconhecido**. É desconhecido quando o navegador não tem `indexedDB.databases()`, quando a consulta falha ou quando
   ela omite um espaço que existe. Nesse caso a saída não começa, o servidor não é chamado e nada é apagado: o usuário só
   pode tentar de novo ou continuar conectado.
2. **Pergunta**, se houver trabalho: mostra o que será apagado, por empresa. Cancelar mantém a sessão e os dados.
3. **Pedido**, com identidade própria (conta, sessão e empresas alcançadas). É gravado no registro do aparelho
   (`torres-exit-register.ts`) e autorizado dentro do espaço de cada empresa. Sem conseguir gravar, a saída não começa.
4. **Servidor.** Recusa ou falha de rede retira o pedido, e nada é apagado. O 204 confirma só aquele pedido.
5. **Limpeza.** Cada espaço confere a autorização daquele pedido **na mesma transação que apaga**, e a consome.

A autorização é cancelada quando a conta entra de novo, e também pela primeira gravação de outra sessão no espaço. Uma aba
que ficou suspensa no meio da saída não apaga o trabalho novo, nem retira ou substitui uma saída mais recente. Uma aba
antiga que só peça a saída depois do login novo tem o pedido recusado. Espaço que o pedido não alcançou nunca é aberto.

Antes de publicar qualquer resposta de `GET /session`, e de novo ao identificar a conta, `settleTorresExits` trata o que
ficou pendente:

| Registro encontrado | O que acontece |
|---|---|
| Confirmado pelo servidor | limpa antes de abrir qualquer coisa, seja quem for que esteja entrando; até concluir, bloqueia |
| Só pedido: sem sessão, sessão expirada, outra conta ou a mesma sessão | preserva; o pedido não autoriza nada |
| Só pedido, e a mesma conta em login novo | preserva, e o pedido perde o efeito |
| Ilegível | com sessão, bloqueia; sem sessão, o login aparece |

**Consequências aceitas:**
- Se a página fechar depois de o servidor aceitar e antes de a resposta chegar, os dados ficam no aparelho. Só a mesma
  conta os abre, e ela pode sair de novo para apagá-los.
- Num navegador sem `indexedDB.databases()` não é possível sair pela interface.
- O logout é idempotente: o servidor também responde 204 quando a sessão já tinha acabado. Se o usuário pediu para sair,
  esse 204 vale como confirmação do pedido dele.

### Antes de habilitar rascunhos e fotos

- **Salvamento em andamento:** a pergunta ao sair conta o que está guardado no aparelho. Quando houver salvamento
  automático neste modo, uma alteração ainda só em memória também precisa contar.
- **Rotas:** reconferir a sessão dentro da transação, antes da gravação.
- **Criptografia:** depende de KMS e de migration (`docs/local-data-encryption-spec.md`).
- **Módulo de rascunhos:** `assertSender` e os serviços ainda importam o cliente Supabase. Precisam de uma porta própria.
- **URLs assinadas:** a API Torres ainda não as emite. Ao criar, a chave do cache deve ter empresa e conta, e o cache deve
  ser registrado em `session-memory.ts`.

## Aplicativo completo no modo Torres (P1.5.3.3)

`TorresApp` espera um estado conclusivo do controlador e a identidade, e só
então monta o roteador do aplicativo.

| Estado do controlador | Interface |
|---|---|
| `initializing`, `transitioning` | carregamento neutro, sem rotas montadas |
| `error` | erro recuperável; nunca vai para o login |
| `error` `cleanup_failed` | bloqueio total, com nova tentativa |
| `unauthenticated` | aplicativo sem sessão (páginas públicas e login) |
| `authenticated` | aplicativo com a sessão; `stale` só mostra um aviso |
| `authenticated` fora do contrato | erro `inconsistent_session` (falha fechada) |

- **Rotas:** `createAppRoutes` (`src/routes/app-routes.tsx`) define a hierarquia,
  os guards e os layouts dos dois modos. Os manifestos Torres ficam em
  `torres-app-routes.tsx`, com os mesmos caminhos e permissões dos originais
  (conferidos por teste).
- **Módulos não integrados** continuam no menu e mostram "Ainda não disponível no
  modo Torres". A página antiga não é importada nem carregada.
- **Integrado hoje:** login, logout, sessão, seleção e troca de empresa,
  permissões, dados da conta e da empresa em Configurações, catálogo de tipos de
  vistoria (leitura; cadastro e edição para SUPER_ADMIN, P1.7.5), listagem (P1.6.2), detalhe (P1.6.3), criação (P1.6.4.3) e edição (P1.6.4.4) de vistorias,
  validação pública do laudo (P1.7.4, `/validar/:codigo`) e páginas institucionais. Checklist, fotos, relatório,
  laudo e Dashboard: seções próprias abaixo.
- **`/selecionar-empresa`** e **`/primeiro-acesso`** são as rotas exclusivas do modo Torres.
- **Login:** a tela é a do aplicativo, com duas diferenças: aceita qualquer senha
  não vazia (o backend decide) e não usa Turnstile, que o backend Torres ainda
  não confere (requisito pendente, que exige contrato no backend).
- **MFA:** login com segundo fator e confirmação de operações privilegiadas (ver
  "Verificação em duas etapas"). O primeiro cadastro usa um código de bootstrap (ver
  "Primeiro acesso"). Situação, troca e desativação do autenticador ainda não existem.
- **Três barreiras contra o Supabase:** o teste do grafo de imports de
  `main-torres.tsx` (inclui `import()`), os manifestos próprios e
  `src/infra/supabase/client.ts`, que recusa ser inicializado no modo Torres.
- **Testes:** `tests/unit/app/torres/`, `tests/unit/config/main-torres-entry.test.ts`
  e `tests/server/session-identity.test.ts`. Sem jsdom no projeto, os testes
  automatizados não executam cliques; o fluxo no navegador foi conferido à mão
  com a API simulada.

## Primeiro acesso

Tela `/primeiro-acesso` (`torres-first-access-page.tsx`), com link no login. Cadastra o primeiro autenticador de
administrador da plataforma ou `SUPER_ADMIN`. Contrato em `docs/backend-mfa.md`, "Primeiro acesso com autorização de bootstrap".

1. E-mail, senha e código de bootstrap.
2. QR e chave manual; a pessoa digita o código do autenticador.
3. Códigos de recuperação, mostrados uma vez. Só continua depois de marcar que os guardou.
4. Vai para o login: o cadastro não cria sessão.

- O QR é gerado no navegador (`src/shared/lib/qr-code.ts`), sem serviço externo nem dependência nova.
- Segredo e códigos ficam só na memória da tela: nada em armazenamento, URL ou cache. Recarregar a página os perde.
- Sair da tela com o cadastro em andamento pede confirmação.
- Se a confirmação ficar sem resposta, a tela avisa que o autenticador pode já estar ativo e orienta a tentar o login.
- Existe no build de produção Torres; o build padrão não a tem.

Testes: `tests/unit/shared/qr-code.test.ts`, `tests/unit/app/torres/torres-first-access.test.ts`,
`tests/integration/torres-first-access.test.ts` e, no Chrome (`TORRES_BROWSER_TESTS=1`),
`tests/integration/torres-first-access.browser.test.ts`.

## Verificação em duas etapas (P1.5.3.6)

**Login**
- Senha aceita em conta com MFA não cria sessão. O controlador guarda um desafio em
  memória (`getMfaChallenge()`, só com o prazo), e o estado continua `unauthenticated`.
  O token do desafio é um cookie `HttpOnly`, que a página não lê.
- `verifyMfa({ type: "totp" | "recovery_code", code })` conclui. Como no login, só
  `getSession()` autentica. Falha de rede, 5xx ou resposta inválida: a sessão pode ter
  sido criada, então o servidor é consultado.
- O backend responde o mesmo 401 para código errado e desafio encerrado. O controlador
  encerra o desafio (`TorresMfaChallengeEndedError`, volta ao login) numa recusa depois do
  prazo ou na quinta recusa, o limite do backend. O relógio do aparelho nunca impede o envio.
- Voltar do aplicativo autenticador (foco) preserva o desafio. Ele some se outra aba
  entrar, num novo login, ao cancelar ou ao recarregar a página.

**Operações privilegiadas**
- O frontend **não guarda** se a sessão está elevada: o servidor decide a cada operação,
  e a elevação pertence a uma sessão no banco. Sair, trocar de empresa ou de conta cria
  outra sessão, sem elevação.
- A tela usa `useTorresElevation()`:

  ```ts
  const withElevation = useTorresElevation();
  useMutation({ mutationFn: () => withElevation(() => api.removeInspection(id, version)) });
  ```

- Só o 403 `MFA_ELEVATION_REQUIRED` abre a confirmação. Aceito o código, a operação é
  repetida **uma vez**, se a sessão da aba ainda for a mesma. Recusa por papel segue
  direto para a tela. Cancelar lança `TorresElevationCancelledError`.
- A operação precisa usar o cliente padrão (`session: "required"`).
- **Nenhuma tela Torres usa a elevação ainda:** as rotas que a exigem (excluir vistoria,
  revogar autorização de bootstrap e encerrar sessões) não têm tela neste modo.

**Códigos:** ficam só no campo do formulário, apagado ao enviar. Não passe códigos como
variável de mutação do React Query, que as guarda em cache.

**Limites do contrato:** o servidor não informa se a sessão está elevada, se o desafio
acabou, nem quantos códigos de recuperação restam depois do login. A revogação de
bootstrap (N5) exige mais um código novo e terá de pedi-lo na própria tela.

**Testes:** `tests/integration/torres-mfa.test.ts` (rotas reais do servidor, serviços de
MFA simulados), `tests/unit/app/torres/torres-mfa.test.ts` e o controlador.

### Para integrar um módulo

1. Troque a entrada do módulo em `torres-app-routes.tsx` pela página nova.
2. Use só `src/infra/torres-api`; o teste do grafo reprova qualquer caminho até
   o Supabase.
3. Dados novos guardados no navegador precisam usar `providerStorageName` e entrar em
   `clearLocalDraftsForExit` (o que a saída confirmada apaga).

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
- **Tela:** `TorresInspectionTypesCatalog`, em Configurações.
  - mostra carregamento, catálogo vazio, erro com "Tentar novamente" (sessão
    inválida chama `revalidate()`) e paginação de 20 em 20;
  - a lista fica no React Query do modo Torres
    (`["torres", "vistoria", "inspection-types", { limit, offset }]`); as
    fronteiras de sessão e empresa limpam esse cache, e a área remonta por
    empresa.
  - Cadastro e edição: P1.7.5, abaixo.
- **Testes:** `tests/unit/infra/torres-api-vistoria.test.ts` e
  `tests/unit/app/torres/torres-inspection-types.test.ts`.

### Cadastro e edição do catálogo (P1.7.5)

- **Cliente:** `createInspectionType({ name, price })` e `updateInspectionType(id, { name?, price? })`. Corpo só com
  `name` (aparado) e `price` (texto com 2 casas); fora das regras do backend (`INSPECTION_TYPE_NAME_MAX`,
  `INSPECTION_TYPE_PRICE_PATTERN`, conferidas por teste contra o servidor) → `RangeError`, sem requisição. Id fora do
  formato → `not_found` sem requisição. Resposta validada por Zod; na edição, tipo diferente do pedido →
  `invalid_response`. Sem nova tentativa automática.
- **Tela:** em Configurações, `TorresInspectionTypesCatalog canEdit={isSuperAdmin}` (a página decide pela sessão).
  Para `SUPER_ADMIN`: "Novo tipo" e "Editar" em cada item, num diálogo com nome e valor de referência (máscara de
  reais por centavos, sem ponto flutuante). Os demais papéis não veem os botões; o backend recusa com 403 de qualquer
  forma. Sem excluir nem desativar.
- **Estados:** validação local por campo; "Salvando..." com o formulário travado; sucesso fecha o diálogo, avisa e
  invalida todo o cache do catálogo (`["torres", "vistoria", "inspection-types"]`, inclusive a lista usada na criação e
  na edição de vistorias); nome repetido (409 `INSPECTION_TYPE_NAME_TAKEN`) aparece no campo; sem resposta válida
  (rede, 5xx, 503, resposta fora do contrato), a tela pede para fechar e conferir o catálogo antes de repetir, porque o
  cadastro pode ter sido gravado; 403, 404, sessão trocada e 429 com mensagens próprias, sem detalhe técnico.
- **Testes:** `tests/unit/infra/torres-api-inspection-type-writes.test.ts`,
  `tests/unit/app/torres/torres-inspection-type-form.test.ts` e `tests/integration/torres-inspection-types.browser.test.ts`
  (Chrome: cadastro, edição, tipo novo na criação de vistoria, nome repetido, falha de comunicação e INSPECTOR sem
  acesso).

## Listagem de vistorias (P1.6.2)

Tela `/vistorias`. Rota, escopo e regras estão em `docs/backend-business-data.md`.

- **Cliente:** `createTorresVistoriaApi().listInspections({ limit, offset, status, plate, clientName, signal })`.
  A resposta é validada por Zod. Opção fora dos limites → `RangeError`, sem requisição. Empresa e
  responsável vêm da sessão e nunca são enviados.
- **Filtros:** status, começo da placa e trecho do nome do cliente, os que o backend atende. Sem
  status, as arquivadas ficam de fora. Período e busca geral dependem do backend.
- **Paginação:** 25 por página. O backend aceita `offset` até 10.000; depois disso a tela pede filtros.
- **Campos vazios** aparecem como "Não informado". A data é formatada sem `Date`, que mudaria o dia
  conforme o fuso.
- **Troca de empresa ou conta:** a fronteira da sessão esvazia o React Query, o cliente descarta a
  resposta atrasada e a tela é remontada, sem os filtros anteriores.
- **Itens:** cada um abre o detalhe (ver abaixo).
- **Testes:** `tests/unit/infra/torres-api-inspections.test.ts`,
  `tests/unit/app/torres/torres-inspections.test.ts` e `tests/integration/torres-inspections.test.ts`
  (rotas reais do servidor sobre dados em memória, sem PostgreSQL).

## Detalhe da vistoria (P1.6.3)

Tela `/vistorias/:id`, só leitura. Rascunho tem a ação "Editar vistoria" (P1.6.4.4).

- **Cliente:** `getInspection(id, { signal })`, resposta validada por Zod e com o mesmo id do pedido.
  Id que não é UUID vira `not_found` sem requisição.
- **Não encontrada:** o servidor responde o mesmo 404 para vistoria inexistente, excluída, de outra
  empresa ou de outro responsável. A tela também não distingue.
- **Dados pessoais:** documento, telefone, e-mail e chassi aparecem mascarados (`shared/lib/pii.ts`), como
  no restante do aplicativo. O valor completo fica só na memória, até a fronteira da sessão.
- **Limites do contrato:** a API devolve só os identificadores do tipo, do responsável e do criador. A tela
  mostra "Definido", "Você" ou "Outra pessoa da empresa". Datas de arquivamento e histórico não são
  devolvidos. `rowVersion` é recebido e não é exibido (serve à edição).
- **Voltar** abre a listagem do início: filtros e página não são guardados.
- **Testes:** os da listagem e `tests/unit/app/torres/torres-inspection-detail.test.ts`.

## Criação e edição de vistoria: cliente (P1.6.4.1)

Só os métodos do cliente. A tela de criação (P1.6.4.3) usa `createInspection`; a de edição (P1.6.4.4), `updateInspection`.

- **`createInspection(input)`:** `POST /api/v1/vistoria/inspections`, 201 com a vistoria completa.
- **`updateInspection(id, { rowVersion, ...campos })`:** `PATCH /api/v1/vistoria/inspections/:id`, 200 com a
  vistoria completa e a versão nova.
- **Campos:** só os de `INSPECTION_CONTENT_FIELDS`. Outro nome (empresa, status, responsável...) lança
  `TypeError`, sem requisição. Ausente ou `undefined` não é enviado; `null` limpa o campo.
- **Normalização** (CPF e telefone só com dígitos) e a exigência de ao menos um campo para criar cabem ao
  formulário. O cliente envia o que recebe.
- **Repetição:** o cliente nunca repete uma escrita. A criação não é idempotente: sem resposta válida, a
  vistoria pode ter sido criada. A edição repetida é segura, porque a versão antiga dá 409.
- **Erros por campo:** no 400, `error.details` traz `{ location, path, rule, message }` e `error.invalidFields`, os
  nomes dos campos do corpo. Qualquer outro conteúdo de `details` é descartado. `message` é técnica: a tela usa
  texto próprio. `details` não entra em `toJSON`.
- **409 e 422:** continuam com `kind: "http"`; use `error.code` (`INSPECTION_VERSION_CONFLICT`,
  `INSPECTION_INVALID_STATE`, `INSPECTION_TYPE_UNAVAILABLE`). O 409 não traz a versão atual.
- **Testes:** `tests/unit/infra/torres-api-inspection-write.test.ts` e
  `tests/integration/torres-inspection-write.test.ts`.

## Regras do formulário de vistoria (P1.6.4.2)

`src/app/torres/torres-inspection-form.ts`: funções puras, sem React. A tela de criação (P1.6.4.3) usa
`emptyInspectionForm` e `prepareInspectionCreation`; a de edição (P1.6.4.4), `toInspectionForm` e `prepareInspectionEdit`.
`rebaseInspectionEdit` é usado na resolução de conflitos (P1.6.4.5).

- **Valores:** no formulário todo campo é texto. Ausente (`undefined`) não é enviado; `""` vira `null`; `"0"` é zero.
- **Regras:** as de `inspection-input.ts` do backend, comparadas por teste campo a campo com o validador real.
  CPF, CNPJ e telefone vão sem pontuação. Letras no documento são mantidas (CNPJ alfanumérico); no telefone
  são recusadas, para não juntar um ramal ao número. Quilometragem aceita ponto só como milhar.
- **`prepareInspectionCreation(values)`:** só os campos preenchidos, ou `invalid` com os erros, ou `empty`.
- **`prepareInspectionEdit(original, values)`:** `{ rowVersion, changes }` só com o que mudou, comparando valores
  normalizados; ou `invalid`; ou `unchanged`. Campo em que ninguém mexeu não é validado. Para enviar:
  `updateInspection(id, { rowVersion, ...changes })`.
- **`rebaseInspectionEdit(original, values, current)`:** depois de um 409, reaplica as edições à versão atual e lista
  os campos mudados pelos dois lados. Não envia nada; o próximo `prepareInspectionEdit` usa `current`.
- **Testes:** `tests/unit/app/torres/torres-inspection-form.test.ts`.

## Criação de vistoria: tela (P1.6.4.3)

Tela `/vistorias/nova`. Exige ao menos um campo preenchido. Depois de criar, abre o detalhe.

- **Contra duplicidade:** a criação não é idempotente. `createInspectionCreator` aceita um envio por vez e só
  libera outro depois de uma recusa clara (4xx). Rede, 5xx e resposta inválida são **incertos**: o envio fica
  trancado, a tela avisa que a vistoria pode existir e leva à listagem, já atualizada.
- **Tipos:** todos os ativos da empresa da sessão. Sem tipos, ou com falha ao carregá-los, dá para criar sem tipo.
  Se o tipo escolhido é recusado (422), a lista é recarregada e ele sai do formulário se não estiver mais nela.
- **Descarte:** `useDiscardGuard` pergunta antes de navegar, voltar ou sair com o formulário preenchido
  (`torres-unsaved-changes.ts` liga a pergunta ao "Sair"). Fechar a página usa o aviso do navegador. O fim da sessão
  pelo servidor ou por outra aba descarta sem perguntar; a tela seguinte avisa (P1.6.4.6).
- **Dados:** só na memória do formulário. Nada em armazenamento, URL ou log.
- **Testes:** `tests/unit/app/torres/torres-inspection-create.test.ts`,
  `tests/integration/torres-inspection-create.test.ts` e, no Chrome, com o servidor real sobre dados em memória:
  `TORRES_BROWSER_TESTS=1 npx vitest run tests/integration/torres-inspection-create.browser.test.ts` (ignorado sem a
  variável; exige o Google Chrome instalado).

## Edição de rascunho: tela (P1.6.4.4)

Tela `/vistorias/:id/editar`, aberta pelo detalhe. Depois de salvar, volta ao detalhe já atualizado.

- **Carregamento:** sempre do servidor, nunca só do cache. O formulário recebe UMA versão e a consulta é desligada:
  nenhuma atualização em segundo plano troca os dados nem o `rowVersion` de quem está digitando.
- **Só rascunho:** em outro estado não há ação no detalhe, e o endereço mostra um aviso, sem formulário.
- **Envio:** `createInspectionEditor` aceita um por vez e envia só os campos modificados, com o `rowVersion` aberto.
  Sem alterações, não há requisição.
- **Falhas:** os dados digitados ficam. Recusa clara (4xx) diz que nada foi salvo. Rede, 5xx e resposta inválida não
  confirmam nada, mas, ao contrário da criação, repetir é seguro: se a tentativa anterior gravou, a versão antiga dá 409.
- **Conflito (409):** a tela avisa, mantém os dados e não envia mais. A versão nunca é trocada sozinha. A resolução
  está na seção seguinte (P1.6.4.5).
- **Tipo atual:** sempre aparece, mesmo inativo ou com o catálogo fora do ar, e só é enviado se for trocado. A API não
  informa o nome de um tipo inativo: a tela mostra "Tipo atual (não está mais ativo)". Tipo novo recusado (422): se
  não estiver mais na lista, volta o que a vistoria já tem.
- **Descarte:** o mesmo `useDiscardGuard`, com textos de edição. Salvar desarma; uma nova alteração rearma.
- **Testes:** `tests/unit/app/torres/torres-inspection-edit.test.ts`,
  `tests/integration/torres-inspection-edit.test.ts` e, no Chrome,
  `tests/integration/torres-inspection-edit.browser.test.ts` (mesma variável da criação; a preparação das duas suítes
  está em `tests/helpers/torres-browser-app.ts`).

## Conflito de versão: resolução (P1.6.4.5)

Na edição, depois de um 409 `INSPECTION_VERSION_CONFLICT`. Regras em `src/app/torres/torres-inspection-conflict.ts`
(sem React), sobre `rebaseInspectionEdit`.

- **Só a pedido:** o aviso do 409 oferece "Buscar a versão atual". A busca é sempre pela rede (`getInspection`), e o
  cliente descarta a resposta que chega depois de trocar empresa, conta ou sair. Falha: os dados ficam, com "Buscar de
  novo". Outro 409 depois da resolução repete o fluxo.
- **Três valores por campo:** o aberto, o atual e o digitado. Mudou só aqui: fica o digitado. Mudou só no servidor, ou
  igual nos dois lados: vale o servidor, e o campo só é citado pelo nome. Mudou nos dois com valores diferentes: a tela
  mostra os dois e a pessoa escolhe "Manter minha alteração" ou "Usar o valor atual do servidor". Nada é escolhido sozinho.
- **Durante a resolução** os campos ficam travados, com o texto digitado, e salvar fica desligado. "Aplicar ao
  formulário" só é liberado com todas as decisões.
- **Aplicar** não envia: o formulário passa a ser o reconciliado e o editor adota a versão atual (`adopt`, que recusa
  outra vistoria, outro estado ou versão que não é mais nova). O próximo "Salvar alterações" envia só o que difere da
  versão atual, com o `rowVersion` dela.
- **Descarte:** a proteção continua durante a busca e as decisões. Depois de aplicar, a referência é a versão atual:
  o que difere dela continua protegido; se tudo ficou igual a ela, não há o que descartar.
- **Arquivada ou concluída** no meio do caminho: a busca mostra que não é mais rascunho, e nada é liberado.
- **Testes:** `tests/unit/app/torres/torres-inspection-conflict.test.ts`,
  `tests/integration/torres-inspection-conflict.test.ts` e, no Chrome,
  `tests/integration/torres-inspection-conflict.browser.test.ts`.

## Alterações não salvas: proteção consolidada (P1.6.4.6)

Uma proteção só, `useDiscardGuard` (`torres-discard-guard.tsx`), usada pela criação, pela edição e pela resolução do 409.

- **Pergunta antes de sair** com alterações: navegação no aplicativo (menu, Cancelar, Voltar, links), "voltar" do
  navegador, troca de empresa e "Sair" (`confirmDiscard` em `torres-unsaved-changes.ts`). Recarregar ou fechar a aba
  usa o aviso nativo do navegador.
- **Salvando:** a proteção continua até o resultado, com texto próprio ("pode ser salvo mesmo assim"). Falha mantém a
  proteção; sucesso desarma (`release`); com a tela aberta, uma nova alteração rearma.
- **409:** a proteção vale durante a busca e as decisões. Depois de aplicar, a referência é a versão atual, e um
  formulário igual a ela não pergunta nada.
- **Sessão encerrada sem pedido da pessoa** (servidor, outra aba, outra conta): a tela some sem perguntar, porque mostrar
  os dados a uma sessão que não é mais a dela seria pior. A desmontagem com alterações e sem confirmação registra só o
  fato (`noteUnsavedLoss`), em memória, e a raiz das rotas (`TorresUnsavedLossNotice`) mostra um aviso genérico até
  "Entendi". Nenhum dado do formulário é guardado, nem no navegador. Os botões "Verificar minha sessão" avisam antes que
  verificar pode descartar o que está na tela.
- **Testes:** `tests/unit/app/torres/torres-unsaved-changes.test.ts` e, no Chrome,
  `tests/integration/torres-unsaved-changes.browser.test.ts`, além das suítes da criação, da edição e do conflito.

## Checklist da vistoria (P1.6.5)

Tela `/vistorias/:id/checklist`, aberta pelo cartão "Checklist" do detalhe ("Preencher checklist" no rascunho, "Ver
checklist" nos demais). Backend: `docs/backend-business-data.md`.

- **Cliente:** `getInspectionChecklist(id)` e `saveChecklistItem(id, { category, itemName, status, notes, rowVersion })`,
  respostas validadas por Zod. O corpo leva só esses cinco nomes.
- **Carregamento:** sempre do servidor; o editor recebe UMA versão, e nenhuma atualização em segundo plano troca as respostas.
- **Salvamento por item** (`createChecklistEditor`, em `torres-inspection-checklist.ts`): cada escolha salva só aquele item;
  a observação, ao sair do campo. Um envio por item de cada vez, com a versão confirmada do item; o valor mais novo sai em
  seguida.
- **Conflito (409 do item):** a versão atual é buscada. Igual à resposta da pessoa → resolvido; diferente → o item mostra
  o valor atual, e a pessoa escolhe "Manter minha resposta" ou "Usar a do servidor". Nada sai sozinho.
- **Falhas:** a resposta fica na tela com "Tentar de novo". Vistoria fora do rascunho ou do escopo e sessão encerrada param
  tudo, sem perder o que está na tela.
- **Concluir checklist:** só com tudo salvo, nenhum pendente e observação em todo apontamento; senão a tela diz o que falta e
  mostra só as pendências. Concluído, volta ao detalhe com "Checklist completo". Nada novo é gravado: a conclusão é calculada.
- **Reaproveitado do legado** (componentes puros, sem Supabase): `ChecklistStatusToggle`, `ChecklistIssuePicker`, rótulos de
  status e apontamentos rápidos (gravados como texto em `notes`, como no legado).
- **Descarte:** o mesmo `useDiscardGuard`, ativo enquanto houver resposta não confirmada.
- **Testes:** `tests/unit/app/torres/torres-inspection-checklist.test.ts`, `tests/integration/torres-inspection-checklist.test.ts`
  e, no Chrome, `tests/integration/torres-inspection-checklist.browser.test.ts`.

## Validação pública do laudo (P1.7.4)

Página `/validar/:codigo`, pública (área `public`, com o `PublicLayout`): funciona com ou sem conta conectada.
Backend: `docs/backend-business-data.md`, "Validação pública do laudo".

- **Cliente:** `createTorresLaudoVerificationApi().validateLaudo(code)` (`src/infra/torres-api/laudo-verification-api.ts`).
  `GET /vistoria/public/laudos/:code` com `session: "none"`: não exige nem declara a sessão da aba (sem
  `X-Torres-Session`), sem query, sem corpo. Resposta validada por Zod (`strictObject`: campo a mais é
  `invalid_response`, nunca um laudo).
- **Formato:** `TORRES_VERIFICATION_CODE_PATTERN`, o mesmo do servidor e do CHECK do banco (comparado por teste).
  Código fora dele nem sai do navegador: `{ valid: false }`, a mesma resposta do servidor. O código não é
  normalizado (minúsculas ou espaços = não encontrado).
- **Seis telas** (`torres-laudo-validation.ts` decide; `torres-laudo-validation-page.tsx` mostra; `data-state` no
  contêiner):

  | Estado | Quando | Tela |
  |---|---|---|
  | `loading` | consulta em andamento | "Verificando laudo..." |
  | `valid` | `integrity: OK` | "LAUDO VÁLIDO", campos e explicação |
  | `tampered` | `integrity: FALHA` | "FALHA DE INTEGRIDADE", orientação para procurar a empresa |
  | `unverifiable` | `integrity: INDISPONIVEL` | "LAUDO REGISTRADO", "Conferir novamente" |
  | `not_found` | `{ valid: false }` (inválido ou inexistente) | "LAUDO NÃO ENCONTRADO" com o código informado |
  | `error` | rede, 429, 503, 5xx, resposta fora do contrato | mensagem e "Tentar novamente"; nunca "não encontrado" |

- **Campos mostrados:** empresa ("Não informada" sem nome), número do laudo, emissão no horário de Brasília, data da
  vistoria, integridade e situação. Nada mais vem do servidor.
- **429:** a mensagem usa o `Retry-After` do servidor ("Aguarde N s e tente novamente").
- **Consulta:** React Query, sem nova tentativa automática, sem atualizar ao focar; nada no aparelho (só o cache em
  memória, esvaziado nas fronteiras de sessão). Em desenvolvimento, o StrictMode faz a primeira busca ser cancelada e
  repetida (uma só em produção).
- **Visual:** o da página do legado (faixa de status, campos, aviso sobre o SHA-256, acesso ao sistema), sem importar a
  implementação dele. Sem Turnstile nesta etapa.
- **Testes:** `tests/unit/infra/torres-api-laudo-verification.test.ts`, `tests/unit/app/torres/torres-laudo-validation.test.ts`,
  `tests/unit/app/torres/torres-app-routes.test.ts` e, no Chrome, `tests/integration/torres-laudo-validation.browser.test.ts`.
