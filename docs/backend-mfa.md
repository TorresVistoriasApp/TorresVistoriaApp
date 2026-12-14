# MFA TOTP próprio (P1.5.2)

Segundo fator por aplicativo autenticador (Google Authenticator, Microsoft Authenticator, Authy), sem
Supabase. Este documento cobre a **P1.5.2.1 (primitivas criptográficas)**, a **P1.5.2.2 (estrutura no
banco)** e a **P1.5.2.3 (serviço)**. Desafio de login, endpoints e frontend chegam nas etapas seguintes e
serão documentados aqui.

> Nenhuma chave, segredo ou código real aparece neste documento.

## Decisões aprovadas (resumo)

| # | Decisão |
|---|---|
| D1 | Desafio de MFA separado da sessão: nenhuma sessão antes do segundo fator |
| D2 | Primeiro cadastro de administrador em production só com **autorização de bootstrap** de uso único, expiração curta, hash no banco e auditoria (a senha sozinha não basta) |
| D3 | MFA opcional para INSPECTOR; uma vez ativo, sempre exigido |
| D4 | Chaves separadas, versionadas, fora do banco; obrigatórias em production (a partir da P1.5.2.4) |
| D5 | Recuperação administrativa por procedimento auditado |
| D6 | TOTP HMAC-SHA-1, 6 dígitos, 30 s, ±1 passo |
| D7 | 10 códigos de recuperação de 60 bits, uso único |
| D8 | Verificação recente: 10 minutos |
| D9 | Contrato do login alterado em conjunto com o frontend Torres, sem afetar o modo Supabase |
| D10 | IP e User-Agent (hash) só para auditoria, sem bloqueio por divergência |
| D11 | Biblioteca de QR Code só na etapa de frontend |
| D12 | Sem "lembrar este dispositivo" |
| D13 | Alterar o MFA revoga as outras sessões da conta |

## Primitivas (`server/src/modules/auth/mfa/`)

| Arquivo | Conteúdo |
|---|---|
| `base32.ts` | Base32 da RFC 4648 (alfabeto `A–Z2–7`); decodificação estrita (forma canônica) |
| `totp.ts` | HOTP (RFC 4226) e TOTP (RFC 6238) com `node:crypto`; segredo de 160 bits; verificação em tempo constante com janela ±1 e bloqueio de passos já usados; URI `otpauth://` |
| `totp-secret-box.ts` | AES-256-GCM do segredo; AAD = conta + fator + versão da chave; rotação |
| `recovery-codes.ts` | Geração (base32 de Crockford, 60 bits), normalização tolerante, HMAC-SHA-256 versionado |
| `mfa-crypto-error.ts` | Erro único e genérico (sem dados), com motivo fechado para teste |

Sem dependências novas: tudo usa `node:crypto` e é validado pelos vetores oficiais das RFCs 4226, 4648
e 6238 (`tests/server/mfa-*.test.ts`).

**Reuso de código:** `verifyTotp` só aceita passos maiores que o último usado. Contra duas requisições
concorrentes com o mesmo código, o serviço trava o fator antes de conferir, o repositório grava de forma
atômica (`UPDATE ... WHERE last_used_step < $passo`) e o próprio banco recusa qualquer gravação que não
avance o passo (ver "Estrutura no banco" e "Serviço").

## Chaves

| Variável | Uso | Formato |
|---|---|---|
| `MFA_ENCRYPTION_KEYS` | AES-256-GCM dos segredos TOTP | `<versão>:<chave>,<versão>:<chave>` |
| `MFA_ENCRYPTION_KEY_VERSION` | versão **ativa** (cifra o que é novo) | inteiro listado acima |
| `MFA_RECOVERY_HMAC_KEYS` | HMAC-SHA-256 dos códigos de recuperação | igual ao de cima |
| `MFA_RECOVERY_HMAC_KEY_VERSION` | versão ativa do HMAC | inteiro listado acima |

Regras validadas por `loadConfig` (mensagens nunca repetem valores):

- versões inteiras de 1 a 32767, sem repetição; no máximo 8 por conjunto;
- cada chave em base64 ou base64url com **exatamente 32 bytes**, sem todos os bytes iguais, sem repetir
  material dentro do conjunto;
- as duas famílias não compartilham chaves, e nenhuma repete `AUTH_RATE_LIMIT_HMAC_KEY` (uma finalidade
  por chave);
- tudo-ou-nada: configurar só parte das quatro variáveis é erro. Sem nenhuma delas, o MFA fica
  **indisponível** (falha fechada nas etapas seguintes; nunca há chave efêmera, que perderia os segredos
  a cada reinício);
- obrigatórias em production a partir da P1.5.2.4 (decisão registrada na P1.5.2.1, para coincidir com o
  uso real do MFA no login).

Gerar uma chave (fora do repositório; o valor vai para o gerenciador de segredos ou `server/.env`):

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

`describeConfig` (log de inicialização) mostra só a versão ativa e a quantidade de versões.

## Rotação

### Chave de criptografia (`MFA_ENCRYPTION_KEYS`)

1. Gerar a chave nova e acrescentá-la ao conjunto com uma versão nova; trocar
   `MFA_ENCRYPTION_KEY_VERSION` para ela. Fatores novos passam a usar a nova versão.
2. Os registros antigos continuam decifráveis (cada um guarda a sua `key_version`). Migrá-los com
   `reencryptTotpFactors` (`mfa-key-rotation.ts`, P1.5.2.3), em lote **administrativo**, com a conexão do
   papel de migrations: a API não grava as colunas do segredo (com a conexão da API a chamada falha com
   42501 e nada muda). O lote cobre fatores pendentes, ativos **e desativados**. O banco aceita a
   recifragem em qualquer status, desde que versão, nonce e ciphertext mudem juntos e nada mais mude na
   mesma instrução. Fator que não decifra com o conjunto atual não é alterado: volta em `failed` (só o
   id). O relatório traz os fatores por versão de chave e os códigos de recuperação utilizáveis por
   versão HMAC.
3. **Só remover a versão antiga quando nenhum fator a usar, inclusive os desativados** (consulta por
   `key_version`, com índice). Remover antes torna esses fatores indecifráveis (`unknown_key_version`, falha
   fechada).

### Chave HMAC dos códigos de recuperação (`MFA_RECOVERY_HMAC_KEYS`)

O HMAC não pode ser "recifrado": o código em claro nunca é guardado. Por isso cada hash é gravado com a
**versão** da chave que o produziu, e a verificação calcula um candidato por versão do conjunto
(`recoveryCodeLookupHashes`), buscando por versão **e** hash.

1. Acrescentar a chave nova e torná-la ativa: lotes novos usam a nova versão; os códigos antigos
   continuam válidos (a versão deles ainda está no conjunto).
2. Os códigos antigos se esgotam naturalmente (uso único) ou quando a conta gera um lote novo.
3. **Só remover a versão antiga quando nenhum código não usado e não revogado a usar.** Remover antes
   invalida esses códigos em silêncio. Se for inevitável (chave comprometida), revogar os códigos da
   versão e exigir que as contas afetadas gerem um lote novo (com verificação recente).

## O que nunca sai do processo

Segredo TOTP, URI `otpauth://`, códigos digitados, códigos de recuperação, ciphertext e chaves não vão
para logs, mensagens de erro ou respostas (exceto a URI/chave e os códigos de recuperação **uma única
vez**, na resposta do cadastro, nas próximas etapas). A sanitização de logs mascara as chaves `otp`,
`totp`, `otpauth`, `recoveryCode`, `mfaCode`, `mfaSecret`, `oneTimePassword` e `ciphertext`, URIs
`otpauth://` em texto livre e códigos no formato `XXXX-XXXX-XXXX`. Códigos de 6 dígitos em texto livre
não são mascarados (números curtos são comuns em logs): por isso o corpo das requisições nunca é logado.

## Estrutura no banco (P1.5.2.2)

Migration `server/migrations/20261211180000000_create-iam-mfa.sql`. Segredos e códigos ficam só cifrados
ou em hash; tokens de desafio e de bootstrap, só em hash SHA-256 (32 bytes).

| Tabela | Conteúdo | Regras principais |
|---|---|---|
| `iam.mfa_totp_factors` | segredo cifrado (`secret_ciphertext`, `secret_nonce`, `key_version`), status, último passo usado | um fator ativo e um pendente por conta; pendente expira em 15 min; `pending → active` (antes de expirar, com o passo confirmado) e `pending/active → disabled` (terminal; confirmação e último uso ficam como estavam); passo usado só avança; recifragem em qualquer status |
| `iam.mfa_recovery_codes` | HMAC do código + versão da chave | FK composta `(account_id, factor_id)`; uso e revogação exclusivos e terminais; inserção e uso só com fator ativo da mesma conta |
| `iam.mfa_bootstrap_authorizations` | hash do token, emissor, expiração (≤ 24 h) | uma aberta por conta; não emitida pela própria conta; consumo ou revogação terminais; sem consumo após expirar |
| `iam.mfa_challenges` | hash do token, finalidade `login`/`enroll`, tentativas (≤ 5), hashes de IP e User-Agent, encerramento (`closed_at`) | expira em ≤ 5 min; `enroll` exige bootstrap aberto e válido da mesma conta (FK composta); **um desafio válido por autorização**, e um novo só depois que o anterior foi consumido ou expirou; tentativas uma a uma; nada muda depois de consumido, expirado ou encerrado |

Cada tabela tem um gatilho `BEFORE INSERT OR UPDATE` (sem `SECURITY DEFINER`, `search_path` fixo) que
impõe imutabilidade e transições. Dois gatilhos **por coluna** (`BEFORE UPDATE OF`) disparam sempre que a
instrução inclui a coluna, mesmo sem mudar o valor:
- `last_used_step` precisa avançar, então gravar de novo o mesmo passo (replay) é recusado;
- `attempt_count` precisa somar exatamente 1 ao valor atual.

A migration também estende os `CHECK` de `iam.auth_events` (eventos `mfa_*`), `iam.auth_attempts`
(escopos `mfa_account`, `mfa_ip`) e `iam.sessions` (motivo `mfa_changed`). Os GRANTs ao `torres_runtime`
são por coluna (ver `docs/backend-database-roles.md`).

**Horários.** O banco carimba confirmação, uso, desativação, consumo, revogação e encerramento com
`clock_timestamp()` dentro do gatilho, já com a trava da linha. O valor que a API envia só sinaliza a
transição. Desde a P1.5.2.3 (migration `revoke-runtime-mfa-stamped-columns`), a API nem tem mais UPDATE
em `confirmed_at`, `last_used_at` e `disabled_at` dos fatores nem em `revoked_at` dos códigos: ela muda só
`status` e `last_used_step`, e marca `used_at`. O privilégio de coluna vale para as colunas da instrução,
não para o que o gatilho atribui, então o carimbo continua funcionando. Com isso:
- datas no futuro são impossíveis;
- diferenças de relógio entre instâncias da API não importam;
- os prazos são comparados com o relógio do banco no momento da alteração, e não com o início da
  transação.

Um `created_at` informado explicitamente, o que só o dono pode fazer, não pode estar no futuro.

**Novo desafio de cadastro (decisão a).** O índice único parcial
`(bootstrap_id) WHERE consumed_at IS NULL AND closed_at IS NULL` permite no máximo um desafio não
consumido e não encerrado por autorização. O predicado não usa `now()`.
- Ao criar um desafio, o gatilho primeiro **encerra** (`closed_at`) o anterior que expirou sem consumo.
  Se o anterior ainda for válido, recusa.
- Só um desafio expirado e não consumido pode ser encerrado. Encerrado é terminal.

**Concorrência.** O nível da API é READ COMMITTED. Em REPEATABLE READ ou SERIALIZABLE, os mesmos casos
viram falha de serialização, nunca um estado inválido.

| Corrida | Garantia |
|---|---|
| mesmo passo TOTP gravado duas vezes | mesma linha: a segunda instrução espera e o gatilho vê o passo já gravado, então recusa |
| uso do TOTP × desativação | mesma linha: a segunda vê o fator desativado e recusa |
| uso de código × desativação do fator | o gatilho lê o fator com `FOR SHARE`, que conflita com a trava de quem desativa: espera e relê o status gravado |
| desafio de cadastro × revogação ou consumo da autorização | `FOR SHARE` na autorização: espera e relê |
| dois desafios de cadastro simultâneos | índice único parcial: o segundo é recusado (23505) em qualquer isolamento |
| tentativas simultâneas | gatilho por coluna: um valor absoluto calculado antes da tentativa concorrente é recusado |
| consumo duplo do desafio | mesma linha: o segundo vê o desafio consumido e recusa |

Ordem de travas para o serviço (P1.5.2.3): nos dois fluxos, travar **o fator primeiro** e só então tocar
nos códigos.
- No uso de código, isso significa `SELECT ... FOR SHARE` no fator antes do `UPDATE` do código.
- Na desativação, `UPDATE` do fator e depois a revogação dos códigos.

Sem isso, o uso (código → fator, pelo gatilho) e a desativação (fator → códigos) travam em ordens
opostas. O PostgreSQL detecta o deadlock e aborta uma das transações (40P01). Nenhum estado inválido é
gravado, mas a operação precisa ser repetida.

**Down** trava as tabelas, recusa o rollback se houver qualquer dado de MFA (linhas, eventos, escopos ou
sessões `mfa_changed`), restaura os `CHECK` anteriores e remove tabelas e funções, sem `CASCADE`.

**Fator pendente expirado:** continua ocupando a vaga de pendente da conta até ser desativado. O serviço
(P1.5.2.3) o desativa ao iniciar um cadastro novo.

**Id do fator (P1.5.2.3, migration `grant-runtime-mfa-factor-id`).** O AAD do segredo cifrado inclui o
fator, então a API precisa do id ANTES de cifrar e não pode regravar o segredo depois do INSERT. Por
decisão aprovada, o papel de execução recebeu só `INSERT (id)` em `iam.mfa_totp_factors`; a API gera o
UUID (v4). Nenhum outro privilégio mudou.

## Serviço (P1.5.2.3)

`server/src/modules/auth/mfa/`: `mfa-service.ts` (regras), `mfa-repository.ts` (SQL), `mfa-subject.ts`
(conta confiável), `mfa-errors.ts` (falhas), `mfa-key-rotation.ts` (recifragem administrativa) e
`mfa-retention.ts` (limpeza administrativa dos cadastros abandonados). Ainda sem rotas e sem integração ao
login: isso é da P1.5.2.4 em diante.

### Conta: só da identidade validada

Toda operação recebe um `MfaSubject`, criado SÓ por `mfaSubjectOf(request)` a partir do principal
validado da requisição (`loadPrincipal` + allowlist). Mesmas proteções do `TenantScope`: tipo nominal,
registro privado (WeakSet) e cópia congelada. Literais, cópias e spreads são recusados antes de qualquer
acesso ao banco. Nenhum id de fator ou de código vem do chamador: o serviço localiza o fator da própria
conta, e TODA instrução filtra por `account_id` (as de fator, por id **e** conta).

O primeiro cadastro de administrador em production não passa por aqui: sem MFA não há principal validado
(D2/B2). Ele segue o fluxo de autorização de bootstrap da P1.5.2.4.

### Operações

| Operação | O que faz |
|---|---|
| `getStatus` | `none`, `pending` (com prazo) ou `active` (com data e códigos restantes); `available` = chaves configuradas. Sem segredo, ciphertext, nonce, hash ou id |
| `startEnrollment` | gera 160 bits, cifra com AAD conta + fator, grava o pendente (15 min), encerra o pendente anterior e devolve URI `otpauth://` e chave base32 **uma vez**; com fator ativo → `already_enrolled`; no máximo 10 cadastros abandonados por conta em 24 h (ver "Retenção") |
| `confirmEnrollment` | confere o primeiro código, ativa (grava o passo), gera os 10 códigos de recuperação (só o HMAC no banco), audita e revoga as OUTRAS sessões (D13) |
| `verifyTotp` | confere o código e grava o passo; o mesmo código nunca vale duas vezes |
| `useRecoveryCode` | consome UM código, de forma atômica; devolve quantos restam |
| `disable` | **sempre recusa** com fator ativo (`deactivation_not_allowed`), mesmo com prova válida; ver abaixo |

URI, chave manual e códigos de recuperação saem embrulhados em `Secret`: log, JSON e `util.inspect`
mostram `[REDACTED]`, e só `reveal()` entrega o valor (para a resposta única da rota).

**Desativação (decisão da P1.5.2.3).** Uma vez ativo, o MFA continua obrigatório nos logins: nenhuma conta
o retira sozinha. Vale para INSPECTOR, administrador da plataforma, conta com qualquer vínculo SUPER_ADMIN
ativo e conta mista, em qualquer ambiente. `disable` recusa ANTES de olhar a prova, por uma leitura
simples: não trava nada, não consome código, não grava passo, não conta tentativa e não muda nada (o
código apresentado continua valendo). A recusa gera o log estruturado `MFA_SELF_DEACTIVATION_REFUSED`, sem
dados. Sem fator ativo, o motivo diz por quê (`not_enrolled`, `enrollment_pending`, `factor_disabled`).
A desativação só virá com a recuperação administrativa autorizada (D5, P1.5.2.7), com autorização própria;
por isso o serviço não tem mais o caminho de desativação.

### Transações e ordem de travas

Cada operação que muda dados é UMA transação (`db.transaction`): qualquer erro no meio (inclusive do
banco) desfaz tudo. A ordem GLOBAL de travas é:

1. **conta** (`FOR NO KEY UPDATE`), só nos fluxos que mudam a estrutura: iniciar e confirmar o cadastro;
2. **fator** (`FOR NO KEY UPDATE`);
3. **códigos de recuperação**;
4. **sessões e auditoria**.

| Fluxo | Travas, nesta ordem |
|---|---|
| iniciar cadastro | conta → fatores da conta (encerra pendente, conta abandonados, insere novo) |
| confirmar | conta → fator pendente → códigos (insere) → sessões |
| verificar TOTP | fator ativo |
| usar código de recuperação | fator ativo → código |
| desativar (própria conta) | nenhuma: leitura simples e recusa |
| recifrar (administrativo) | fatores do lote |
| limpar abandonados (administrativo) | fatores do lote, com `SKIP LOCKED` (nunca espera um fluxo do usuário) |

Nenhum fluxo trava a conta depois do fator, nem o fator depois dos códigos, então não há ciclo de espera
entre fluxos do MFA (sem deadlock). O gatilho dos códigos lê o fator com `FOR SHARE`: com o fator já
travado pela própria transação, isso não espera nada. O efeito em concorrência:

- mesmo código TOTP em duas requisições: a segunda espera a trava do fator, vê o passo já gravado e é
  recusada (`code_already_used`);
- mesmo código de recuperação: a segunda espera e não encontra código utilizável;
- desativação (pela futura recuperação administrativa) durante um uso: o uso espera e encontra o fator
  desativado (`factor_disabled`); os códigos ficam revogados, não usados;
- dois inícios de cadastro da mesma conta: serializam pela trava da conta, sem erro de unicidade.

O contador de tentativas e o evento `mfa_failed` são gravados FORA da transação da tentativa: um rollback
não devolve a tentativa nem apaga a auditoria da falha.

### Tempo, limites e comparações

- **Tempo do TOTP:** relógio do banco (`clock_timestamp()`), igual para todas as instâncias da API.
- **Prazo do cadastro:** o serviço recusa a confirmação a menos de 2 s do fim; o gatilho confere de novo.
- **Limites** (`iam.auth_attempts`, escopos `mfa_account` e `mfa_ip`, chaves HMAC derivadas de
  `AUTH_RATE_LIMIT_HMAC_KEY`): toda verificação de código conta uma tentativa ANTES de verificar, certa
  ou errada. Padrão: 5 por conta e 50 por IP a cada 15 minutos (`MFA_ATTEMPT_LIMITS`), sem bloqueio
  permanente. Excedido → `rate_limited` com o tempo de espera e o escopo (`rateLimitScope`), sem
  verificar, e o log estruturado `MFA_RATE_LIMITED` com o escopo (sem conta, IP ou código). Ver "Limites:
  negação de serviço e evolução".
- **Comparações:** TOTP em tempo constante (P1.5.2.1). Código de recuperação localizado pelo HMAC com
  chave: o tempo da busca não revela nada sobre o código.
- **Memória:** o segredo TOTP em claro existe só em `Buffer` durante a operação e é zerado no fim, assim
  como os HMAC dos códigos. Strings JavaScript (URI, chave base32, códigos digitados e gerados) são
  imutáveis e não podem ser zeradas: por isso nada disso é guardado além do retorno.

### Falhas

`MfaServiceError` com `reason` fechado: `keys_unavailable`, `account_inactive`, `not_enrolled`,
`already_enrolled`, `enrollment_pending`, `enrollment_not_found`, `enrollment_expired`, `invalid_code`,
`code_already_used`, `factor_disabled`, `rate_limited` (com `retryAfterMs` e `rateLimitScope`:
`mfa_account`, `mfa_ip` ou `mfa_enrollment`), `integrity_failure`, `deactivation_not_allowed`. A mensagem
é sempre genérica. Para a resposta externa, `publicMfaError(reason)` agrupa o que quem chama não pode
distinguir:

| Resposta externa | Motivos |
|---|---|
| 400 `MFA_CODE_INVALID` | `invalid_code`, `code_already_used`, `factor_disabled` |
| 409 `MFA_NOT_ENROLLED` | `not_enrolled`, `enrollment_pending` |
| 409 `MFA_ENROLLMENT_INVALID` | `enrollment_not_found`, `enrollment_expired` |
| 409 `MFA_ALREADY_ENROLLED` | `already_enrolled` |
| 429 `MFA_RATE_LIMITED` | `rate_limited` |
| 403 `MFA_DEACTIVATION_NOT_ALLOWED` | `deactivation_not_allowed` |
| 503 `MFA_UNAVAILABLE` | `keys_unavailable`, `integrity_failure` |
| 401 `UNAUTHORIZED` | `account_inactive` |

Falha criptográfica (versão de chave ausente, ciphertext adulterado, AAD que não confere) é falha
fechada: o log recebe só `MFA_CRYPTO_FAILURE`, o motivo fechado, a operação, o id do fator e a versão.

### Limites: negação de serviço e evolução

Os limites atuais (5 por conta e 50 por IP a cada 15 minutos) são a proteção inicial. Não há bloqueio
permanente: o pior efeito de um limite é esperar o fim da janela.

**Quem consegue consumir o limite de uma conta legítima?**

| Contador | Quem consome | Risco de negação de serviço por terceiro |
|---|---|---|
| `mfa_account` (P1.5.2.3) | só quem tem uma sessão VÁLIDA da conta: toda operação exige o sujeito da identidade validada | nenhum sem a sessão; quem a tem já comprometeu a conta |
| `mfa_account` (P1.5.2.4, login) | o desafio de MFA só nasce depois da senha certa (D1) | nenhum sem a senha. **Regra para a P1.5.2.4:** contar tentativa de MFA só depois da senha verificada, nunca com entrada não autenticada |
| `mfa_ip` | qualquer cliente atrás do mesmo IP (NAT, rede corporativa, operadora móvel) | **existe**: um terceiro no mesmo IP pode esgotar as 50 tentativas e atrasar, por até 15 minutos, quem compartilha o IP. Nunca bloqueia uma conta específica de outro IP |
| `mfa_enrollment` (recomeços) | só a própria conta (exige sessão), com a conta travada | nenhum por terceiro |

**Força bruta.** Com 5 tentativas a cada 15 minutos, sobram cerca de 480 tentativas por dia contra um
código de 6 dígitos aceito em 3 passos (janela ±1), ou seja, ~0,14% de chance por dia. É aceitável como
barreira inicial porque exige a sessão (hoje) ou a senha (P1.5.2.4), mas não basta sozinha antes de expor
o MFA no login.

**Evolução preparada para a P1.5.2.4/P1.5.2.5 (antes de o MFA chegar ao login):**
1. **Bloqueio progressivo por conta:** cada janela excedida em sequência dobra a espera seguinte (15 min,
   30 min, 1 h, até um teto de 24 h), contado em `iam.auth_attempts` com uma chave de finalidade própria.
   Nunca permanente: zera após um período sem excesso ou com um sucesso.
2. **Alerta de segurança:** o serviço já emite `MFA_RATE_LIMITED` com o escopo e `rateLimitScope` no erro.
   A P1.5.2.5 transforma excesso repetido em evento de auditoria e aviso à conta (e-mail), sem revelar
   dados no log.
3. **Limite por IP sem punir quem compartilha a rede:** para o MFA depois da senha, avaliar o contador
   por (conta, IP) e manter o de IP só como teto alto contra varredura.
4. **Registro da desativação recusada:** hoje só no log (`MFA_SELF_DEACTIVATION_REFUSED`); um evento de
   auditoria próprio exige ampliar o `CHECK` de `iam.auth_events` (nova migration).

### Retenção dos cadastros abandonados (M7)

Cada novo início de cadastro encerra o pendente anterior, que fica como **cadastro abandonado**:
desativado e nunca confirmado. Política:

- **Limite na origem:** no máximo 10 cadastros abandonados por conta numa janela móvel de 24 h
  (`MFA_ENROLLMENT_LIMITS`), contados no banco com a conta travada. Excedido → `rate_limited` (escopo
  `mfa_enrollment`), e nada muda: o pendente atual continua confirmável.
- **Limpeza administrativa:** `purgeAbandonedEnrollments` (`mfa-retention.ts`), com a conexão do papel de
  migrations, em lotes curtos com `SKIP LOCKED`. Retenção padrão de 30 dias, mínimo de 7. Pendente criado
  antes da retenção é encerrado e vira abandonado; abandonado criado antes da retenção é excluído.
- **Nunca é excluído:** fator ativo, pendente recente e qualquer fator que já foi confirmado (histórico de
  segurança, com códigos de recuperação). O gatilho `mfa_totp_factors_delete_guard` (migration
  `add-mfa-factor-retention-guard`) recusa no banco, para QUALQUER papel (inclusive o dono), um DELETE
  direto fora da regra. A exclusão da conta continua em cascata.
- **Integridade e auditoria:** abandonado não tem códigos de recuperação (o gatilho dos códigos exige
  fator ativo) e nada o referencia. Os eventos (`mfa_enrollment_started` em `iam.auth_events`) não
  referenciam o fator e ficam intactos.
- **Privilégios:** nenhum novo. O papel de execução continua sem DELETE: com a conexão da API, a limpeza
  falha com 42501 e o lote é desfeito.

A limpeza ainda não tem agendamento nem comando próprio: o ponto de entrada operacional (como o da
recifragem) depende do procedimento administrativo de produção.

### Testes

- `tests/server/mfa-service.test.ts`: regras do serviço com um repositório em memória que reproduz as
  regras da migration e desfaz a transação em erro (`support/memory-mfa.ts`), relógio controlado e a
  criptografia real;
- `tests/server/mfa-retention.test.ts`: a política de retenção com relógio controlado;
- `tests/server/mfa-repository.test.ts`: SQL × privilégios reais das migrations (toda coluna gravada pela
  API está concedida; a recifragem e a limpeza não), escopo por conta e força das travas;
- `tests/server/mfa-retention-migration.test.ts` e `mfa-factor-id-grant-migration.test.ts`: as migrations
  da P1.5.2.3 pelo texto;
- `tests/server/mfa-service.integration.test.ts`: PostgreSQL real, com o papel de execução, em banco
  temporário pelo wrapper. Inclui corridas determinísticas (uma operação pausada com as travas e a outra
  comprovadamente bloqueada, `pg_stat_activity`), a recusa da desativação para todos os tipos de conta e a
  retenção (gatilho, limpeza e limite de recomeços).

## Próximas etapas

- P1.5.2.4: desafio no login (contrato coordenado com o frontend Torres), autorização de bootstrap,
  obrigatoriedade das chaves em production e, ANTES de expor o MFA no login, o bloqueio progressivo e o
  alerta (ver "Limites"). A mesma política de retenção vale para os desafios expirados (M7 original).
- P1.5.2.5 a P1.5.2.7: elevação de sessão, gestão (inclusive novo lote de códigos), frontend, recuperação
  administrativa (única forma de desativar um fator).
