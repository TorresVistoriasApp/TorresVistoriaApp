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

O limite geral roda antes de qualquer consulta de sessão ao banco: requisições
sem cookie, com token forjado, com CSRF inválido ou para rota inexistente
também são contadas e recebem 429. As respostas 429 têm sempre o formato
`{ "error": { "code": "RATE_LIMITED", "message", "requestId", "details": { "retryAfterSeconds" } } }`
e o cabeçalho `Retry-After`. Os cabeçalhos `x-ratelimit-*` descrevem o limite
geral (ou o de saúde, nas rotas de saúde).

Rotas sob `/api/` não podem declarar `config.rateLimit` (esse limite rodaria
depois da autenticação); a aplicação recusa a rota no registro. Limites
adicionais de rotas da API usam `createRouteLimiter` (`server/src/http/security.ts`).

Nenhuma chave usa token de sessão, cookie ou dado enviado pelo cliente.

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
