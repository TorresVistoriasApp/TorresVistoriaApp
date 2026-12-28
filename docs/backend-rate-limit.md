# Rate limit da API (`server/`)

Como a API limita requisições, o que o proxy de borda precisa garantir e o que
falta antes de rodar mais de uma instância.

## Camadas

| Camada | Onde | Chave | Limite padrão |
|---|---|---|---|
| Geral | Hook `onRequest` **da aplicação**, antes de CORS, CSRF e sessão | IP do cliente (IPv6 agrupado em /64) | `API_RATE_LIMIT_MAX` por `API_RATE_LIMIT_WINDOW_MS` (300 / 60 s) |
| Saúde | Hook da rota `/health` e `/health/ready` (contador próprio; o geral não conta essas rotas) | IP do cliente | `API_RATE_LIMIT_HEALTH_MAX` (600 / 60 s) |
| Troca de empresa, por IP | Hook da rota `PUT /api/v1/vistoria/session/active-tenant`, depois da autenticação | IP do cliente | 30 / 60 s |
| Troca de empresa, por sessão | Mesmo hook | Família da sessão (identificador do servidor, sobrevive à rotação do token) | 10 / 60 s |
| Revogação de bootstrap do MFA, por IP e por sessão | Hook da rota `POST /api/v1/vistoria/platform/mfa/bootstrap-authorizations/:authorizationId/revoke`, depois da autenticação | IP do cliente; família da sessão | 60 / 60 s por IP; 20 / 60 s por sessão |
| Validação pública do laudo, por IP (P1.7.4) | Hook da rota `GET /api/v1/vistoria/public/laudos/:code` (sem sessão) | IP do cliente | 30 / 60 s |
| Login, por e-mail | Serviço de login (`POST /api/v1/vistoria/auth/login`), antes de verificar a senha | HMAC do e-mail normalizado, em `iam.auth_attempts` (escopo `login_email`) | `AUTH_LOGIN_EMAIL_MAX` por `AUTH_LOGIN_WINDOW_MS` (10 / 15 min) |
| Login, por IP | Mesmo ponto | HMAC do IP (IPv6 agrupado em /64), em `iam.auth_attempts` (escopo `login_ip`) | `AUTH_LOGIN_IP_MAX` por `AUTH_LOGIN_WINDOW_MS` (50 / 15 min) |

O início do primeiro acesso (`POST /api/v1/vistoria/auth/mfa/bootstrap`) confere a mesma senha e usa os **mesmos** contadores
do login, por e-mail e por IP: não há uma segunda cota para adivinhar senhas. A confirmação usa os contadores do MFA
(`docs/backend-mfa.md`, "Contadores e bloqueio progressivo").

O limite geral roda antes de qualquer consulta de sessão ao banco: requisições
sem cookie, com token forjado, com CSRF inválido ou para rota inexistente
também são contadas e recebem 429. As respostas 429 têm sempre o formato
`{ "error": { "code": "RATE_LIMITED", "message", "requestId", "details": { "retryAfterSeconds" } } }`
e o cabeçalho `Retry-After`. Os cabeçalhos `x-ratelimit-*` descrevem o limite
geral (ou o de saúde, nas rotas de saúde).

Rotas sob `/api/` não podem declarar `config.rateLimit` (esse limite rodaria
depois da autenticação); a aplicação recusa a rota no registro. Limites
adicionais de rotas da API usam `createRouteLimiter` (`server/src/http/security.ts`).

Nenhuma chave usa token de sessão ou cookie. O único dado enviado pelo cliente usado como chave é o e-mail do login, sempre como HMAC (nunca em claro).

## Limites de login (P1.4.1)

Diferente das outras camadas, os contadores de login ficam **no PostgreSQL**
(`iam.auth_attempts`), então valem para todas as instâncias juntas:

- Cada tentativa conta uma vez por e-mail e uma vez por IP, numa única
  instrução (upsert atômico): tentativas simultâneas nunca perdem incremento.
- A contagem acontece **antes** de buscar a conta e de verificar a senha, e
  inclui tentativas bem-sucedidas. Excedido qualquer limite: 429
  `RATE_LIMITED` com `Retry-After` até o fim da janela, sem verificar a
  senha e sem gravar `login_failed`.
- Janela fixa (`date_bin` com origem fixa), igual em todas as instâncias.
  Nenhuma conta é bloqueada: ao fim da janela a contagem recomeça.
- E-mail e IP nunca são gravados em claro: `key_hash` = HMAC-SHA-256 com uma
  subchave derivada (HKDF) de `AUTH_RATE_LIMIT_HMAC_KEY`, uma por finalidade
  (e-mail, IP, `ip_hash` da auditoria), então os identificadores não se
  correlacionam entre si.
- `AUTH_RATE_LIMIT_HMAC_KEY`: obrigatória em production (a API não sobe sem
  ela); base64/base64url com ao menos 32 bytes. Fora de production, sem a
  variável, a API usa uma chave aleatória por processo. Aceita `_FILE`
  (`docs/backend-production-config.md`). Cada ambiente tem a
  sua: nunca copie a chave de produção.
- Limpeza: `auth-cleanup` apaga as janelas de login (`login_email`, `login_ip`) já expiradas e as janelas
  `mfa_*` e `reset_*` 7 dias depois de expirarem. O banco recusa apagar estas últimas antes de 48 horas
  (`docs/backend-production-config.md`, "Limpeza da autenticação").
- A senha de quem autoriza um comando de `admin:remote` conta na mesma janela `login_email` da API.

## Proxy de borda e IP do cliente

- `API_TRUST_PROXY` aceita só IPs/CIDRs dos proxies (nunca "confiar em todos"
  nem número de saltos). Sem essa variável, o IP é o da conexão e
  `X-Forwarded-For` é ignorado.
- Com proxy confiável, o IP do cliente é o último endereço **não confiável**
  de `X-Forwarded-For`. Por isso o proxy de borda precisa **sobrescrever** o
  `X-Forwarded-For` ou **acrescentar** o IP real da conexão ao final dele.
  Um proxy que repassa o cabeçalho do cliente sem acrescentar nada permite
  que o cliente escolha o próprio IP.
- A API não deve ser alcançável diretamente de dentro das faixas confiáveis
  (rede interna, outro serviço na mesma faixa): quem está dentro dela pode
  declarar qualquer `X-Forwarded-For`.

## Limitação: memória por processo

Os contadores ficam na memória de cada processo (LRU de até 5000 chaves por
contador):

- com N instâncias, o limite efetivo vira até N vezes o configurado;
- reiniciar o processo zera os contadores;
- quem controla muitos IPs (ou blocos /64) pode esvaziar a LRU.

**Requisito antes de rodar mais de uma instância:** armazenamento
compartilhado para os contadores (por exemplo, Redis com o `store` do
`@fastify/rate-limit`) **ou** rate limit na borda (por exemplo, regras do
Cloudflare para `/api/v1/*`), mantendo o limite da aplicação como segunda
camada. Nenhum dos dois existe hoje.
