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
| D5 | Recuperação administrativa por procedimento auditado (ver "Recuperação administrativa do MFA") |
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
- obrigatórias em production: sem elas, a API recusa iniciar. `MFA_ENCRYPTION_KEYS` e `MFA_RECOVERY_HMAC_KEYS`
  aceitam a variante `_FILE` (`docs/backend-production-config.md`).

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
(D2/B2). Ele segue o fluxo próprio de "Primeiro acesso com autorização de bootstrap".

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
A desativação só acontece na recuperação administrativa (D5, "Recuperação administrativa do MFA"), por comando do dono do
banco: o serviço não tem esse caminho, e o banco recusa (42501) que a API desative um fator ativo.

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
  `AUTH_RATE_LIMIT_HMAC_KEY`): desde a revisão da P1.5.2.4, contam **só FALHAS de prova** (código TOTP
  inválido, TOTP reutilizado, código de recuperação inválido ou já usado); prova válida nunca conta.
  Padrão: 5 falhas por conta e 50 por IP a cada 15 minutos (`MFA_ATTEMPT_LIMITS`), com bloqueio
  progressivo da conta (ver "Contadores e bloqueio progressivo"). Bloqueado → `rate_limited` com o tempo
  de espera e o escopo (`rateLimitScope`), sem verificar nada, e o log estruturado `MFA_RATE_LIMITED`
  com o escopo (sem conta, IP ou código).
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

Desde a P1.5.2.4 os limites contam só falhas (5 por conta e 50 por IP a cada 15 minutos) e a conta tem
bloqueio progressivo (ver "Contadores e bloqueio progressivo"). Não há bloqueio permanente: o pior caso é
24 horas, e só depois de excessos repetidos de falhas.

**Quem consegue consumir o limite de uma conta legítima?**

| Contador | Quem consome | Risco de negação de serviço por terceiro |
|---|---|---|
| `mfa_account`, sessão | só quem tem uma sessão VÁLIDA da conta, e só errando o código | nenhum sem a sessão; quem a tem já comprometeu a conta |
| `mfa_account`, login | só quem resolveu um desafio, que nasce depois da senha certa (D1), e só errando o código | nenhum sem a senha |
| `mfa_ip`, sessão | falhas de qualquer conta autenticada atrás do mesmo IP | baixo: exige 50 falhas na janela vindas de contas autenticadas; sucessos nunca contam |
| `mfa_ip`, login | tokens de desafio inventados ou inválidos vindos do mesmo IP | baixo: quem tem um desafio válido não é verificado por IP (NAT) |
| `mfa_enrollment` (recomeços) | só a própria conta (exige sessão), com a conta travada | nenhum por terceiro |

**Força bruta.** São 5 falhas por janela e, depois de cada excesso, 15 min, 30 min, 1 h, 2 h, 4 h, 8 h,
16 h e 24 h de bloqueio. Em 24 horas, isso dá cerca de 35 palpites contra um código de 6 dígitos aceito em
3 passos (janela ±1), ou seja, cerca de 0,01% de chance por dia. Cada palpite exige ainda a senha certa
(login) ou uma sessão válida.

**Evolução:**
1. Bloqueio progressivo por conta: **feito** na P1.5.2.4. Não é zerado por sucesso: janelas excedidas
   saem sozinhas depois de 24 h.
2. Alerta de segurança: **parcial**. Há o log `MFA_LOCKOUT` e o evento `mfa_lockout`; falta o aviso à
   conta por e-mail (P1.5.2.5).
3. Limite por IP sem punir quem compartilha a rede: **feito**. Só falhas contam; no login, só tokens que
   não resolvem.
4. Registro da desativação recusada: hoje só no log (`MFA_SELF_DEACTIVATION_REFUSED`). Um evento de
   auditoria próprio exige ampliar o `CHECK` de `iam.auth_events`.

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
- **Privilégios:** a rotina agendada usa `torres_auth_maintenance` (migration `grant-auth-maintenance-cleanup`). O papel de execução continua sem DELETE: com a conexão da API, a limpeza
  falha com 42501 e o lote é desfeito.

Comando: `auth-cleanup`, uma execução por chamada (`docs/backend-production-config.md`, "Limpeza da
autenticação"). O agendador é externo e ainda não está configurado.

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

## Login com MFA e endurecimento (P1.5.2.4)

### Fluxo

1. `POST /api/v1/vistoria/auth/login` confere limites, senha e status como antes. Se a conta tem fator
   TOTP **ativo** (`mfa_active`, lido na mesma consulta do login), nenhuma sessão é criada: a identidade é
   decidida com o MFA como satisfeito (só para saber se existe uma identidade possível; ela é refeita no
   banco depois do segundo fator) e um desafio é emitido.
2. O desafio (`iam.mfa_challenges`, finalidade `login`) tem token opaco de 256 bits, guardado só como
   SHA-256, prazo de 5 min pelo relógio do banco, até 5 tentativas, hash HMAC do IP e do user-agent
   (`attempt-keys`: `audit_ip`, `audit_user_agent`) e é auditado (`mfa_challenge_issued`) na mesma
   instrução. O token vai **só** no cookie `torres_vistoria_mfa` (`HttpOnly`, `SameSite=Strict`, `Secure`
   conforme a configuração, `Path=/api/v1/vistoria/auth/mfa`, `Max-Age` ≤ 300). O corpo da resposta é
   `{ authenticated: false, mfaRequired: true, mfaExpiresAt }`.
3. `POST /api/v1/vistoria/auth/mfa/verify` (rota pública, CSRF obrigatório) recebe exatamente um de
   `code` (TOTP) ou `recoveryCode`. Numa transação, com a ordem de travas desafio → fator → códigos →
   sessão: trava o desafio (utilizável e da mesma conta), trava o fator ativo, confere o código (TOTP com
   reuso bloqueado pelo `last_used_step`; código de recuperação consumido atomicamente), consome o
   desafio, refaz a identidade no banco (conta ativa, vínculos e papéis atuais) e cria a sessão com
   `mfa_verified_at`, revogando a anterior só se for da mesma conta. Auditoria: `login_succeeded` e
   `mfa_verified` ou `mfa_recovery_used`, com o id da sessão.
4. Código errado ou reutilizado: só a tentativa do desafio, a falha da conta e o `mfa_failed` ficam
   gravados; na 5ª tentativa o desafio acaba.
   Qualquer outra falha (conta desativada, fator desativado, desafio consumido em paralelo) desfaz tudo.

Respostas externas: toda falha de verificação é o mesmo `401 MFA_INVALID`; limites dão `429` com
`Retry-After`; chaves ausentes dão `503`. O motivo real vai só para o log (código, nunca valores). Conta
com MFA ativo e serviço sem chaves recebe `503` no login: nunca entra só com a senha.

Corridas: duas verificações do mesmo desafio (ou o mesmo código em dois desafios) se serializam nas
travas; exatamente uma cria sessão.

### Contadores e bloqueio progressivo

Regra única para o login com MFA e para a verificação na sessão (`mfa-attempts.ts`). Na revisão da
P1.5.2.4, a contagem passou a ser **só de falhas**. Antes, toda verificação contava antes de conferir o
código, inclusive as certas, e o 6º login legítimo em 15 minutos era bloqueado. Esse comportamento **não**
é o do login por senha: lá o limite (10 por e-mail e 50 por IP) conta todas as tentativas, mas não escala.

| Operação | Conta (`mfa_account`) | IP (`mfa_ip`) |
|---|---|---|
| TOTP válido (login, verificação na sessão, confirmação do cadastro) | não | não |
| Código de recuperação válido (login ou sessão) | não | não |
| TOTP inválido | **sim** | sessão: sim; login: não |
| TOTP reutilizado (replay: passo já usado) | **sim** | sessão: sim; login: não |
| Código de recuperação inválido ou já usado | **sim** | sessão: sim; login: não |
| Login: token de desafio inventado, inválido, expirado ou esgotado | não (não há conta) | **sim** |
| Senha errada no login | não (só os limites do login por senha) | não |
| Sem fator, cadastro inexistente ou expirado, início do cadastro, consulta, desativação (sempre recusada) | não | não |
| Qualquer tentativa durante um bloqueio | não (recusada antes de verificar) | não |

- **Bloqueio por conta:** com 5 falhas numa janela de 15 minutos, a conta fica bloqueada por
  15 min × 2^(n−1). Aqui n é o número de janelas com 5 ou mais falhas nas últimas 24 h: 15 min, 30 min,
  1 h, 2 h... até o teto de 24 h. Escala só com novos excessos de falhas. Nunca é permanente: uma janela
  sai da conta depois de 24 h.
- **Alerta:** a 5ª falha de cada janela gera o log `MFA_LOCKOUT` (com o nível, sem dados) e o evento
  `mfa_lockout`, na mesma transação da falha.
- **IP:** 50 falhas na janela recusam o IP na sessão. No login, só tokens que não resolvem contam e são
  conferidos. Quem tem um desafio válido não é barrado por vizinhos de NAT; a conta continua protegida
  pelo limite por conta.
- **Exatidão sob concorrência:** antes da transação, o limite é lido sem escrever nada, e um bloqueio
  recusa sem abrir transação. Depois de travar o fator, o limite é conferido de novo. Toda prova da conta
  espera nessa mesma trava, então as conferências e os incrementos acontecem em série e nunca passam mais
  de 5 falhas por janela. Seis tentativas erradas simultâneas dão exatamente 5 conferidas e 1 recusada.
- **Persistência da falha:** a prova vem antes de qualquer escrita. Quando ela falha, a mesma transação
  grava só a falha (conta e IP), a tentativa do desafio (no login) e `mfa_failed`, e é confirmada. O erro
  sai depois do COMMIT, sem nada pela metade.
- **Terceiros:** sem a senha (login) ou sem uma sessão válida (sessão) não se consome o limite de
  ninguém.
- O histórico é o próprio `iam.auth_attempts`; nada novo no banco para os contadores.

### M5 — eventos de autenticação

`restrict-runtime-auth-events`: RLS em `iam.auth_events` (sem `FORCE`), com INSERT do papel de execução só
para os eventos da API. Ver [backend-database-roles.md](backend-database-roles.md). O CHECK de eventos
ganhou `mfa_challenge_issued` e `mfa_lockout`.

### M6 — autorização de bootstrap

Migrations `harden-mfa-bootstrap-authorization`, `harden-mfa-bootstrap-issuer-and-revoker` e
`add-mfa-bootstrap-origin`: gatilhos em `iam.mfa_bootstrap_authorizations` que valem para qualquer papel,
inclusive o dono.

- **Alvo:** conta ativa, administrador ativo da plataforma **ou** SUPER_ADMIN ativo de empresa
  trial/active, e sem fator ativo.
- **Emissor identificado:** conta ativa, administrador ativo da **plataforma** e com fator TOTP **ativo**.
  SUPER_ADMIN de empresa não emite, mesmo com MFA: administrar uma empresa não autoriza operação de
  plataforma. Ninguém emite para si.
- **Emissor nulo:** é **exclusivamente** o procedimento emergencial de banco do bootstrap inicial, quando
  ainda não existe administrador com MFA. Só quem tem a credencial de migrations o executa; ver
  "Procedimento emergencial".
- **Origem (`origin`), imutável:**
  - `administrator`: emitida por um administrador identificado;
  - `emergency`: emitida pelo procedimento emergencial, sem emissor.

  O banco deriva a origem de `issued_by_account_id` na emissão e recusa uma origem informada que não
  combine com o emissor (23514). Uma autorização emergencial nunca tem emissor e uma administrativa nunca
  nasce sem ele. Depois da emissão, nem a origem nem o emissor mudam por `UPDATE`, de nenhum papel
  (23514).
- **Exclusão da conta emissora:**
  - a FK `ON DELETE SET NULL` anula `issued_by_account_id`. É a única mudança aceita, conferida pelo
    gatilho: chamada aninhada da ação referencial (`pg_trigger_depth() > 1`) e conta emissora já
    inexistente;
  - a autorização **continua administrativa**: a origem não muda e a revogação continua exigindo autor
    autorizado. Excluir o emissor não transforma a autorização em emergencial.
- **Revogação:** registra o autor em `revoked_by_account_id`, que obedece à mesma regra do emissor e nunca
  é a conta alvo.
  - Sem autor, a revogação só é aceita para autorização de **origem** `emergency` (procedimento
    emergencial), e nunca para uma administrativa, mesmo que o emissor tenha sido excluído.
  - O autor é definido só na revogação: não existe sem ela, não muda e não é apagado à mão. Só a exclusão
    da conta autora o anula (`ON DELETE SET NULL`).
  - Nenhuma autorização nasce com autor de revogação.
- **Consumo:** só junto com o desafio de cadastro (`enroll`) desta autorização já concluído, e com o alvo
  ainda elegível. Uso único, prazo (até 24 h), uma aberta por conta e isolamento por conta continuam nos
  gatilhos da P1.5.2.2. Expirada, consumida ou revogada não gera desafio novo nem é consumida.

Onde fica cada operação:
- **emissão e revogação administrativas:** `mfa-bootstrap.ts`, com a conexão do papel de migrations e sem prova N5;
- **revogação pela API:** `mfa-bootstrap-revocation-service.ts`, com o papel de execução e a prova N5 do administrador
  da sessão. Ver "API da revogação de bootstrap". A emissão não tem rota.

O token sai uma vez, em `Secret`, para entrega fora de banda. Emissões simultâneas são resolvidas pelo índice único. Tudo é auditado
(`mfa_bootstrap_issued`, `mfa_bootstrap_revoked`); quem emitiu e quem revogou ficam na própria linha. O uso da
autorização está em "Primeiro acesso com autorização de bootstrap".

Papel de execução (`torres_runtime`):
- **emitir:** sempre 42501, por falta de privilégio;
- **revogar:** 42501 num banco sem a migration `require-proof-for-bootstrap-revocation`. Com ela, o privilégio de
  coluna existe, e quem recusa a revogação sem prova N5 é o gatilho (23514). Ver "Revogação de bootstrap com prova".

**Procedimento emergencial (bootstrap inicial):**
- é usado só quando nenhum administrador da plataforma tem MFA;
- é executado pelo dono do banco, com a credencial de migrations;
- a autorização sai com `issuedByAccountId: null`;
- prazo curto (padrão 1 h; mínimo 5 min);
- entrega fora de banda ao próprio administrador;
- fica registrada com origem `emergency`;
- pode ser revogada sem autor (`revokedByAccountId: null`), também pelo dono com a credencial de
  migrations, e só ela. Revogar uma autorização administrativa exige sempre um administrador da plataforma
  com MFA ativo.

Depois que existe um administrador com MFA, toda emissão e revogação deve identificá-lo.

Comando: `admin:remote issue-mfa-bootstrap` (`docs/backend-production-config.md`, "Administração inicial"), que
recusa a emissão emergencial se algum administrador já tiver MFA.

**Limitação do backfill histórico:** ao aplicar `add-mfa-bootstrap-origin`, cada linha existente recebe a
origem pelo emissor: com emissor, `administrator`; sem emissor, `emergency`. Uma autorização antiga cujo
emissor já tinha sido excluído antes dessa migration fica indistinguível de uma emergencial e recebe
`emergency`.
- Antes da P1.5.2.4 só o procedimento de banco emitia, sempre sem emissor.
- As migrations desta etapa nunca foram aplicadas em banco persistente; o caso só existe em banco local.
- O Down dessa migration recusa se houver autorização administrativa sem emissor, porque sem a coluna ela
  passaria a ser revogável sem autor.

**Requisitos das rotas HTTP de emissão e revogação.** A revogação existe desde a P1.5.2.5.6 ("API da revogação de
bootstrap") e atende aos itens 1, 2, 3 e 5; o 6 continua pendente. A emissão não tem rota.
1. sessão ativa de administrador da plataforma;
2. MFA validado recentemente (elevação de sessão, P1.5.2.5, com `mfa_verified_at` recente);
3. reautenticação (senha ou TOTP) imediatamente antes de emitir ou revogar;
4. limite de emissões por emissor e por alvo, com recusa e alerta quando excedido;
5. auditoria com o autor (emissor ou revogador) e o alvo, sem o token;
6. aviso ao alvo (e-mail) a cada emissão e revogação;
7. prazo curto por padrão (≤ 1 h) e entrega só fora de banda;
8. cadastro por bootstrap vinculado à conta correta: exige o login do próprio alvo (senha), o token e a
   conta da autorização; nunca cria fator em conta diferente da autorizada. Atendido por
   "Primeiro acesso com autorização de bootstrap".

### Limpeza dos desafios

`purgeExpiredChallenges` (`mfa-retention.ts`), com a conexão do papel de migrations:

- exclui os desafios expirados há mais que a retenção (padrão 7 dias, mínimo 2);
- trabalha em lotes de até 1000, uma transação por lote, com `FOR UPDATE SKIP LOCKED` (nunca espera
  um login em andamento);
- uma falha desfaz só o lote atual.

O gatilho `add-mfa-challenge-retention-guard` recusa (23514), para qualquer papel, a exclusão de desafio
ainda válido. Depois de vencer, `enforce-mfa-reset-retention` ainda recusa (42501) por mais 48 horas, também para qualquer
papel. A cascata da conta passa nos dois. A cada desafio novo, o banco elimina até 20 vencidos há mais de 7 dias. O papel de execução não tem DELETE (42501). O comando
`auth-cleanup` executa também esta limpeza.

### Migrations da P1.5.2.4

Em ordem, logo depois de `20261214120000000_revoke-runtime-mfa-stamped-columns`, sem colisão de carimbo
(`checkOrder` da ferramenta exige essa ordem):

1. `20261214120100000_restrict-runtime-auth-events` (M5);
2. `20261214120200000_harden-mfa-bootstrap-authorization` (M6);
3. `20261214120300000_add-mfa-challenge-retention-guard`;
4. `20261214120400000_harden-mfa-bootstrap-issuer-and-revoker` (emissor com TOTP e autor da revogação);
5. `20261214120500000_add-mfa-bootstrap-origin` (origem imutável da autorização).

### Testes (P1.5.2.4)

- `mfa-login-hardening.test.ts` (sem banco):
  - identificadores e ordem das cinco migrations, e o texto de cada uma;
  - SQL do desafio e dos limites;
  - conta do bloqueio, cookie, limpeza em lotes;
  - bootstrap: emissor, autor da revogação e procedimento emergencial.
- `mfa-service.test.ts`: os limites por falhas na sessão, em memória:
  - sucessos não contam; replay e códigos de recuperação inválidos ou já usados contam;
  - bloqueio e escalada;
  - IP.
- `mfa-login.routes.test.ts`: as duas rotas pela aplicação real com serviços dublês.
- `login-service.test.ts`: o desvio para o desafio.
- `mfa-login.integration.test.ts`: PostgreSQL real em banco temporário (`mfln`), cobrindo:
  - o fluxo completo com o papel de execução;
  - 10 logins legítimos seguidos sem bloqueio;
  - falhas, expiração, replay e isolamento entre contas;
  - corridas determinísticas e 6 tentativas erradas simultâneas;
  - bloqueio progressivo;
  - matriz dos 25 eventos (M5), com `torres_app` pelo catálogo e pela herança;
  - perfis do bootstrap, autor da revogação e origem imutável, inclusive com o emissor excluído (M6);
  - limpeza;
  - rollback e reaplicação das cinco migrations, com estrutura, gatilhos, funções e privilégios.
- `mfa-service.integration.test.ts`: os limites por falhas da sessão no PostgreSQL, inclusive 6
  tentativas erradas simultâneas.

## Primeiro acesso com autorização de bootstrap

Cadastro do primeiro fator por quem ainda não consegue entrar: administrador da plataforma ou `SUPER_ADMIN` sem MFA.
Exige a senha da própria conta **e** o código de bootstrap dela. Não cria sessão em nenhum momento: ao final, a pessoa
faz o login normal, com o autenticador.

Código: `mfa-bootstrap-enrollment.routes.ts`, `-service.ts` e `-repository.ts` (`server/src/modules/auth/mfa/`). A
conferência da senha está em `login/credential-check.ts`. A tela existe só no modo Torres
(`docs/frontend-torres-api.md`, "Primeiro acesso").

### Rotas

| Rota | Corpo | Sucesso |
| --- | --- | --- |
| `POST /api/v1/vistoria/auth/mfa/bootstrap` | `{ email, password, bootstrapCode }` | 200 `{ enrollment: { otpauthUri, manualEntryKey, expiresAt, maxAttempts } }` e o cookie do desafio |
| `POST /api/v1/vistoria/auth/mfa/bootstrap/confirm` | `{ code }` | 200 `{ recoveryCodes }` e cookie apagado; nenhuma sessão |

- Cookie `torres_vistoria_mfa_bootstrap`: `HttpOnly`, `SameSite=Strict`, `Path` restrito a essas rotas. Não é sessão e
  não serve ao login com MFA.
- Origem, CSRF e `Cache-Control: no-store` como no login. O QR não é gerado pela API.
- No início, senha errada, conta inativa e código errado, vencido, usado, revogado ou de outra conta dão a mesma
  resposta: `401 MFA_BOOTSTRAP_INVALID`. Na confirmação, toda recusa é `401 MFA_INVALID`. Limite: 429 com
  `Retry-After`. Chaves de MFA ausentes ou hasher sobrecarregado: 503.
- O motivo real vai só para o log, como código (`MFA_BOOTSTRAP_REFUSED`). Senha, código, segredo e códigos de recuperação
  não entram em log, URL nem auditoria.

### Transações

**Início**, depois da senha: trava a conta, trava e confere a autorização, encerra um cadastro pendente
anterior, cria o desafio `enroll` e o fator pendente e grava `mfa_enrollment_started`. O desafio vale 5 minutos, ou menos se a
autorização vencer antes. Iniciar **não** consome a autorização.

**Confirmação**, com código certo, numa única transação:

1. trava a conta, o desafio, a autorização e o fator pendente, e confere o TOTP;
2. conclui o desafio e consome a autorização; o banco grava `mfa_bootstrap_consumed`;
3. ativa o fator, cria os 10 códigos de recuperação e grava `mfa_enrolled`;
4. revoga todas as sessões da conta.

Falha em qualquer passo, inclusive na auditoria, desfaz tudo: a autorização continua utilizável e o fator, pendente.
Código errado grava só a falha. Na quinta, o desafio acaba e a conta fica bloqueada por 15 minutos, com aumento
progressivo ("Contadores e bloqueio progressivo").

- Dois inícios da mesma conta se serializam na trava da conta. Enquanto houver um desafio aberto, outro início é
  recusado.
- Duas confirmações: a segunda espera e encontra o desafio concluído; só uma recebe os códigos.
- Revogação durante a confirmação: vence quem travar a autorização primeiro. O outro é recusado e não grava nada.

### Auditoria do consumo

Migration `20261227090000003_audit-mfa-bootstrap-consumption` (validada só em PostgreSQL 17 descartável;
**não aplicada** em banco persistente):

- um gatilho grava `mfa_bootstrap_consumed` na transação em que a autorização é consumida, com a conta dela;
- a gravação direta desse evento é recusada (23514), inclusive para o dono;
- a política `auth_events_runtime_bootstrap_consumed` aceita a linha do gatilho. `torres_runtime` não recebe nenhum
  privilégio novo, e não há função `SECURITY DEFINER`.

A API confere que o gatilho está ligado antes de concluir. Sem a migration, a confirmação falha e nada é gravado.

### Limitações

- Perder a página antes de confirmar obriga a esperar o desafio vencer (até 5 minutos) para recomeçar.
- Se a resposta da confirmação se perder depois do COMMIT, o fator já está ativo e os códigos de recuperação não são
  mostrados de novo. A pessoa entra com o autenticador; ainda não há geração de novo lote.
- `SUPER_ADMIN` ou administrador sem código de bootstrap não tem outro caminho para cadastrar o MFA.

### Testes do primeiro acesso

| Arquivo (`tests/server/`) | Cobre | Banco |
| --- | --- | --- |
| `mfa-bootstrap-enrollment.test.ts` | serviço: recusas, limites, concorrência, falha em cada passo | nenhum |
| `mfa-bootstrap-enrollment.routes.test.ts` | contratos, origem, CSRF, cookie, ausência de sessão e de segredos em logs | nenhum |
| `mfa-bootstrap-consumption-migration.test.ts` | migration, pelo texto | nenhum |
| `mfa-bootstrap-enrollment.integration.test.ts` | fluxo, gatilhos, privilégios e corridas reais | PostgreSQL real |

**Homologação (2026-12-26), em PostgreSQL 17.12 descartável:** Up/Down/Up da migration com esquema e privilégios
idênticos; Down recusado com consumos registrados; suíte de integração; e o fluxo completo por HTTP, com a API em modo
production, `torres_app` e TLS conferido, para `PLATFORM_ADMIN` e `SUPER_ADMIN`. Incluiu inícios e confirmações
simultâneos, disputa com a revogação pela API e falha da auditoria, sempre com o estado conferido no banco.
Integração PostgreSQL: 754 de 755 testes, nenhum pulado. A falha é intermitente e anterior a este fluxo
(`torres-inspections-homologation.integration.test.ts`, contagem feita antes de a lista carregar).

Não coberto: a tela contra a API com banco real (o teste no Chrome usa um serviço simulado), a senha digitada num
terminal de verdade em `admin:remote` e a queda de conexão durante o COMMIT da confirmação.

## Recuperação administrativa do MFA

Para quem perdeu o autenticador **e** os códigos de recuperação. Só atende administrador da plataforma e `SUPER_ADMIN` com
MFA ativo. Quem ainda tem um código de recuperação deve entrar com ele. Não há rota na API: o comando é
`admin:remote reset-mfa`, com o papel dono do banco, na máquina de quem administra
(`docs/backend-production-config.md`, "Administração inicial").

| | Normal | Emergencial |
| --- | --- | --- |
| Quando | existe outro administrador da plataforma com MFA ativo | **nenhum** outro administrador da plataforma tem MFA ativo |
| Comando | `reset-mfa --email <alvo> --issued-by <administrador>` | `reset-mfa --email <alvo> --emergency` |
| Quem autoriza | o administrador indicado, digitando a senha e um código novo do autenticador | ninguém; o operador declara quem pediu e como verificou a identidade |
| Confirmação | `reset-mfa <alvo> <banco>@<host>` | `reset-mfa EMERGENCIA <alvo> <banco>@<host>` |
| Registro | `mode = standard`, com o emissor | `mode = emergency`, com solicitante e verificação de identidade |

`--emergency` não autoriza nada sozinha: o comando e o banco conferem se existe outro administrador com MFA, no início e
de novo dentro da transação, com os fatores travados. Se existir, a emergência é recusada.

### Quem pode autorizar

- Administrador **da plataforma**, com conta e concessão ativas e MFA ativo. `SUPER_ADMIN` de empresa não autoriza.
- Nunca o próprio alvo.
- O e-mail em `--issued-by` só diz quem precisa se autenticar. A prova é a senha e um código TOTP digitados naquele momento.
  Código de recuperação não serve, nem código já usado.
- As tentativas erradas contam nos mesmos limites da API: 10 tentativas de senha em 15 minutos (certas ou erradas) e o
  bloqueio progressivo do MFA a partir de 5 códigos errados. O terminal não é outra via de adivinhação.
- O banco exige que o código do emissor tenha sido consumido **na mesma transação** da operação. Gravar uma recuperação
  como concluída só com o identificador do emissor é recusado (23514), até para o dono.

### O que acontece

Numa única transação: fator desativado; códigos de recuperação não usados revogados; desafios abertos encerrados; autorização
de primeiro acesso pendente revogada; todas as sessões encerradas (`mfa_changed`); nova autorização de primeiro acesso
emitida; auditoria gravada. No COMMIT, o banco confere esses efeitos: se faltar um, desfaz tudo.

Depois, a pessoa refaz o primeiro acesso com a **senha atual**, o código mostrado uma única vez no terminal e um novo
cadastro do autenticador ("Primeiro acesso com autorização de bootstrap"). A senha não muda. A recuperação não zera
os contadores de tentativas: um bloqueio em curso continua valendo.

Ordem de travas: contas (por id) → desafios do alvo → na emergência, a tabela de fatores → fator do emissor → autorização →
fator do alvo → códigos → sessões. Um login em andamento ou termina antes (e a sessão dele é encerrada) ou espera e é recusado.

### Procedimento emergencial

**O sistema não verifica a identidade de ninguém.** Ele só registra o que o operador declara. Antes de executar:

1. Confirme que não há outro administrador: `admin:remote status` mostra quantos têm MFA ativo.
2. Não use o contato informado no próprio pedido. Ligue para um telefone já registrado (contrato ou cadastro da empresa) e,
   de preferência, faça uma chamada de vídeo.
3. Confirme dados que só a pessoa conheceria e que não estejam no pedido. Nunca peça senha nem código.
4. Peça que uma segunda pessoa da empresa confirme o pedido por outro canal.
5. Na dúvida, não execute.
6. Execute o comando. Informe quem executa, o motivo, o solicitante e como, por qual contato e quando a identidade foi
   verificada. Não escreva senhas nem códigos nesses campos: eles não podem ser apagados.
7. Entregue o código pelo canal verificado e acompanhe o novo cadastro. Depois, cadastre um segundo administrador, para que
   a próxima recuperação siga o fluxo normal.

### Trilha: `iam.admin_operations`

Registra recuperações de MFA e concessões de administrador: operação, modo, resultado, alvo, emissor, executor, solicitante,
verificação de identidade, motivo, transação e horário (os dois últimos definidos pelo banco). Só o dono do banco lê e
grava, e nem ele altera ou apaga linhas (42501). Contas aparecem só pelo id, e a trilha continua existindo se a conta for excluída.

| `outcome` | Significado |
| --- | --- |
| `started` | confirmada, prestes a gravar. Sem outra linha com o mesmo `operation_id`, a conexão caiu: confira com `status` |
| `completed` | concluída, com autorização e efeitos conferidos pelo banco |
| `refused` | recusada, com o motivo em `refusal_code`; nada foi alterado |
| `failed` | erro inesperado; tudo foi desfeito |

Principais motivos: `issuer_proof_invalid`, `issuer_not_authorized`, `issuer_rate_limited`, `issuer_keys_mismatch`,
`administrator_available`, `target_not_found`, `target_not_eligible`, `not_confirmed`, `cancelled`. Recusas anteriores à
conexão (argumento inválido, configuração incompleta, falta de terminal interativo) ou de outra execução em andamento
aparecem só no terminal. Em `iam.auth_events`, o banco grava também `mfa_disabled` sempre que um fator ativo é desativado.

### Limites e riscos

- **Dois administradores que perderam o autenticador e os códigos ao mesmo tempo não têm saída pelo comando.** Os dois ainda
  constam com MFA ativo, então a emergência é recusada, e nenhum consegue autorizar. Guarde os códigos de recuperação fora do celular.
- Quem tem a credencial de `torres_owner` pode desligar gatilhos. As proteções valem contra erro e uso indevido do comando,
  não contra o dono do banco agindo por fora dele.
- Nomes, motivo e verificação de identidade são declarações, não provas.
- O emissor digita a senha e o código no terminal de quem executa. Use uma máquina confiável.
- Autorizações que o alvo emitiu para outras pessoas não são revogadas; revise-as se houver suspeita de invasão.
- A pessoa recuperada não recebe aviso por e-mail.
- Em produção, o novo cadastro depende da tela de primeiro acesso, que ainda não é publicada.

### Migrations e testes

`20261227090000004_add-admin-operations-mfa-reset` (trilha, desativação só pelo dono, encerramento de desafio válido e revogação
sem autor apenas dentro da recuperação) e `20261227090000005_enforce-mfa-reset-retention` (retenção). Aplicar com a API
parada. O Down da primeira é recusado se houver trilha.

| Arquivo (`tests/server/`) | Cobre | Banco |
| --- | --- | --- |
| `admin-mfa-reset-migrations.test.ts` | as duas migrations, pelo texto | nenhum |
| `remote-admin.test.ts` | argumentos, configuração e prova do emissor | nenhum |
| `admin-mfa-reset.integration.test.ts` | recuperação normal e emergencial, segundo administrador, primeiro acesso e login seguintes, corridas, falha em cada instrução, recusas do banco, Up/Down/Up | PostgreSQL real |

## Elevação MFA e sessões (P1.5.2.5)

### MFA no login × elevação recente

- `iam.sessions.mfa_verified_at` registra que a sessão passou pelo segundo fator **no login**. É nível de
  identidade: em production, administrador da plataforma e SUPER_ADMIN só valem com ele (D2/B2). Vale pela
  sessão inteira (até 12 h) e é copiado na troca de empresa. **Não** prova que o MFA é recente.
- A **elevação** (`iam.session_mfa_elevations`, migration `create-session-mfa-elevations`) é a prova recente
  do segundo fator, exigida por operações sensíveis:
  - prazo: **10 minutos** definidos pela API; o banco impõe o teto de **15 minutos** (CHECK);
  - fixa: **nunca** é renovada pelo uso; o toque da sessão não muda `expires_at`;
  - fontes:
    - `login`: o login concluído com MFA cria uma elevação inicial de 10 min;
    - `totp`: o código precisa de passo novo, então o código usado no login não serve de novo;
    - `recovery_code`: o código é consumido definitivamente;
  - uma linha por prova; o token da sessão **não** é trocado ao elevar.

### Regras do banco (para qualquer papel)

- **Vínculo:** a elevação pertence à sessão **e** à conta dela, pela FK composta `(session_id, account_id)` →
  `iam.sessions (id, account_id)`. Para isso, `UNIQUE (id, account_id)` em `iam.sessions`.
- **Criação:**
  - `created_at` vem do relógio do banco;
  - a sessão precisa existir, ser da mesma conta, não estar revogada, estar dentro dos dois prazos e ter
    conta ativa; ela é travada `FOR SHARE`, então uma revogação concorrente espera ou já é vista;
  - a conta precisa ter fator TOTP ativo;
  - a elevação nasce sem revogação.
- **Depois de criada:** imutável. Só `revoked_at` muda, de NULL para o relógio do banco, **uma** vez.
- **Revogação da sessão** (logout, troca de empresa, rotação, revogação pela conta): um gatilho revoga as
  elevações abertas dela na mesma instrução. Por isso a sessão nova da troca de empresa **não** herda
  elevação.
- **Ordem de travas:** sessão, depois elevação.
- **Validade efetiva** (o que a API consulta): elevação não revogada, `expires_at` no futuro **e** sessão
  ativa. Uma sessão pode expirar por inatividade antes da elevação.
- **Privilégios do papel de execução:**
  - `SELECT`;
  - `INSERT` só de `session_id`, `account_id`, `source`, `expires_at`;
  - `UPDATE` só de `revoked_at`;
  - sem `DELETE` nem `TRUNCATE`; `torres_app` só por herança. A limpeza de elevações antigas será
    administrativa.

### Prova vinculada (migration `bind-session-mfa-elevation-proofs`)

**Sessão nascida do login com MFA.** `iam.sessions` guarda a prova que a originou:
- **Campos:** `mfa_challenge_id`, `mfa_factor_id` e exatamente um entre `mfa_totp_step` e
  `mfa_recovery_code_id`, com FKs compostas pela conta.
- **Sem prova:** os quatro campos ficam nulos. É o caso da sessão convencional e das sucessoras de rotação ou
  troca de empresa, que copiam `mfa_verified_at` mas **nunca** estas referências. Com prova,
  `mfa_verified_at` é obrigatório.
- **A criação da sessão consome o desafio.** O gatilho `sessions_mfa_proof` faz o `UPDATE` de
  `consumed_at` na mesma instrução; o gatilho do desafio confere prazo e tentativas. Por construção:
  - um desafio já consumido por outra transação, ou por outra sessão, é recusado;
  - a sessão nunca nasce antes do consumo;
  - o serviço **não** consome o desafio separadamente (mudança da P1.5.2.5.2 em `mfa-login-service.ts`).
- **Prova:** fator **ativo** da conta e passo TOTP igual a `last_used_step`, ou código de recuperação do mesmo
  fator usado e não revogado. A prova precisa ter sido gravada nesta transação ou depois do início dela
  (`>= now()`), e há no máximo 30 s.
- **Uso único:** `UNIQUE (mfa_challenge_id)`, `UNIQUE (mfa_factor_id, mfa_totp_step)` e
  `UNIQUE (mfa_recovery_code_id)`.
- **Imutabilidade:** as referências não mudam; a API nem tem `UPDATE` nessas colunas.

**Elevação.** Cada elevação aponta para a prova dela:

| Fonte | Campos obrigatórios | O banco confere |
|---|---|---|
| `totp` | `factor_id`, `totp_step` | fator ativo da conta; `totp_step` = `last_used_step`, gravado há no máximo 30 s |
| `recovery_code` | `factor_id`, `recovery_code_id` | código do mesmo fator e conta, usado (não revogado) há no máximo 30 s |
| `login` | `factor_id`, `login_challenge_id` e exatamente um entre `totp_step` e `recovery_code_id` | **igualdade exata** com a prova gravada na sessão (desafio, fator e passo ou código) e `mfa_verified_at` preenchido; desafio consumido há no máximo 30 s, como proteção adicional |

- **Uso único:** `UNIQUE (factor_id, totp_step)` (o passo do login não vira elevação `totp`),
  `UNIQUE (recovery_code_id)` e `UNIQUE (login_challenge_id)`. Duas transações com a mesma prova: a segunda
  espera no índice único e recebe 23505.
- **Imutabilidade:** os campos da prova não mudam.

**FKs verificadas no COMMIT.** Todas as FKs das provas, de sessões e de elevações para fatores, códigos e
desafios, são `DEFERRABLE INITIALLY DEFERRED`:
- A exclusão de uma conta funciona qualquer que seja a ordem em que o PostgreSQL executa as cascatas. Essa
  ordem segue o nome dos gatilhos internos e pode mudar de banco para banco.
- Apagar sozinho um desafio ou um código que é prova falha no **COMMIT** (23503). Um fator ativo nem chega lá:
  o gatilho do fator recusa.
- A limpeza de desafios **pula** os que são prova de uma sessão ou de uma elevação.

**Ordem de travas:** desafio (login) → conta (só cadastro) → fator → códigos de recuperação → sessão → elevação.
O consumo do desafio no gatilho da sessão trava uma linha que o serviço já travou antes. Os gatilhos só leem
fator e código, e as FKs tomam `KEY SHARE`. Nenhuma inversão.

**Privilégios:**
- Sessões: as colunas novas entram no `INSERT` da tabela, que já existia; sem `UPDATE` nelas.
- Elevações: `INSERT` só nas quatro colunas da prova.
- O consumo feito pelo gatilho usa o `UPDATE (consumed_at)` que a API já tinha.
- Sem `SECURITY DEFINER`.

**Rollback:** o Up recusa se houver elevação gravada. O Down recusa se houver elevação ou sessão com prova.
Nada é apagado.

**Limite de segurança.** O banco não confere o código TOTP: o segredo é cifrado com chaves da API.
- **O vínculo protege contra erros da aplicação:**
  - elevação ou sessão sem prova;
  - prova reaproveitada, de outra conta ou de outro fator;
  - prova antiga;
  - desafio de outra sessão;
  - duas sessões ou elevações da mesma verificação.
- **Não protege contra uma API comprometida:** ela pode avançar o passo ou marcar um código como usado sem
  conhecê-lo.

**Implementado na P1.5.2.5.3:** o login com MFA grava a elevação inicial de 10 min (fonte `login`) na mesma
transação. Ver "API da elevação e das sessões (P1.5.2.5.3)".

### Eventos e motivos (migration `allow-session-management-events`)

- Eventos novos para a API: `mfa_elevated` (novo no CHECK), `session_revoked` e `logout_all` (já
  existiam no CHECK; agora a política do M5 os aceita do papel de execução).
- Motivo de revogação novo: `user_revoked`, quando a própria conta revoga esta sessão a partir de outra.
  Nenhum motivo existente mudou.

### Rótulo do dispositivo (migration `add-session-client-label`)

- `iam.sessions.client_label`: rótulo genérico derivado no servidor (ex.: "Chrome · Windows",
  "Safari · iOS"), de 1 a 64 caracteres, sem caracteres de controle, opcional.
- Nunca o User-Agent completo nem IP. É só informativo: **não** é fator de autenticação.
- O papel de execução grava o rótulo na criação da sessão (`INSERT` da tabela) e não o altera depois. A
  rotação e a troca de empresa copiam o rótulo da sessão anterior, no próprio SQL, desde a P1.5.2.5.3.
- Ainda não há derivação do rótulo no login: sessões novas nascem com `NULL` (pendência).

### Risco temporário: `mfa_verified_at`

O papel de execução tem `INSERT` na tabela inteira de `iam.sessions`.
- **O que o banco já garante:** uma sessão **com** prova (`mfa_challenge_id` e os demais campos) só nasce
  consumindo um desafio de login válido da conta, com prova recente gravada na mesma transação ("Prova
  vinculada").
- **O que continua possível:** dentro das permissões atuais, a API ainda pode criar uma sessão com
  `mfa_verified_at` preenchido e **sem** prova. É o que a rotação e a troca de empresa fazem legitimamente,
  copiando o carimbo da sessão anterior. A garantia, nesse caso, depende do serviço.
- **Proposta para depois:** exigir que `mfa_verified_at` sem prova só exista em sessão da mesma família de
  uma sessão anterior. Fica para quando o desenho da rotação estiver definido, porque muda o preparo de vários
  testes existentes.
- A elevação **não** depende de `mfa_verified_at`: a de login exige a prova gravada na sessão.

## API da elevação e das sessões (P1.5.2.5.3)

### Matriz de níveis

| Nível | Exigência | Onde |
| --- | --- | --- |
| N1 | sessão válida | `requireSession` |
| N2 | N1 + identidade, papel e empresa validados no banco | `requirePrincipal` |
| N3 | N2 + login concluído com MFA (`mfa_verified_at`) | D2/B2 em `loadPrincipal` |
| N4 | N3 + elevação MFA recente **desta** sessão | `recentMfa: true` + reconferência na transação |
| N5 | N4 + prova adicional consumida pela operação | só a revogação de bootstrap; ver "API da revogação de bootstrap" |

- **Rotas com N4:** `DELETE /api/v1/vistoria/inspections/:id` (exclusão lógica, SUPER_ADMIN) e a revogação de
  bootstrap (N5, PLATFORM_ADMIN). Um teste de inventário garante que nenhuma outra rota declara `recentMfa`.
- **Ambiente** (decisão da P1.5.2.5.3):
  - em production, N4 sempre exige elevação;
  - fora de production, conta **sem** fator ativo passa com N2;
  - conta com fator ativo exige elevação em qualquer ambiente;
  - ambiente desconhecido é tratado como production.

### Elevação inicial no login (bloco A)

Tudo numa transação do `mfa-login-service`:

1. trava o desafio, depois o fator;
2. confere a prova;
3. cria a sessão com a prova, o que consome o desafio;
4. grava a elevação `login` com a **mesma** prova (desafio, fator e passo ou código), por 10 min;
5. grava os eventos `mfa_verified` ou `mfa_recovery_used`, e depois `mfa_elevated`.

O gatilho de prova exige igualdade exata com a prova da sessão. Qualquer falha desfaz tudo: sessão, consumo do
desafio, passo TOTP, código de recuperação e eventos.

### Elevação posterior (bloco B)

`POST /api/v1/vistoria/session/mfa/elevation` (N1), corpo `{ code }` ou `{ recoveryCode }`. Serviço:
`mfa-elevation-service.ts`.

1. Leitura dos limites de falha (os mesmos do login com MFA).
2. Na transação, trava o fator ativo e confere os limites de novo.
3. Confere a prova:
   - TOTP: o passo precisa ser **maior** que o último, e é gravado;
   - código de recuperação: é consumido.
4. `INSERT` da elevação.
5. Grava `mfa_elevated` (e também `mfa_recovery_used`, se a prova foi um código).

O banco reconfere tudo na escrita:

- a guarda trava a sessão FOR SHARE e exige sessão ativa da mesma conta e fator ativo;
- a prova precisa ter sido gravada há no máximo 30 s;
- o UNIQUE impede reaproveitar uma prova.

Respostas:

| Situação | Resposta |
| --- | --- |
| Elevação concedida | 200 `{ elevation: { expiresAt, recoveryCodesRemaining } }` |
| Código inválido, já usado ou conta sem fator ativo | 403 `MFA_INVALID` (genérico) |
| Sessão revogada ou expirada no meio da operação (rollback; o código de recuperação **não** é gasto) | 401 |
| Limite de falhas excedido | 429 |
| Chaves do MFA ausentes | 503 |

### N4 sem TOCTOU (bloco C)

1. **Requisição:** o plugin de autenticação lê o estado (`READ_RECENT_MFA_STATE_SQL`, relógio do banco) depois
   da sessão e da identidade.
   - Sem direito: 403 `MFA_ELEVATION_REQUIRED` antes do handler.
   - Com direito: `authorizeRecentMfa` emite um `RecentMfaGrant`; cópias e objetos forjados são recusados. A
     função lê o estado do banco e deriva o rigor do ambiente: o chamador não informa nenhum dos dois. Só o
     plugin a usa, regra conferida por `recent-mfa-architecture.test.ts` (texto do código, não barreira de
     execução).
2. **Operação:** `confirmRecentMfa(tx, grant)` roda **dentro** da transação da operação, antes de qualquer
   escrita dela, em instruções separadas e nesta ordem: sessão FOR SHARE (`LOCK_ACTIVE_SESSION_SQL`), elevação
   FOR SHARE (`LOCK_RECENT_MFA_ELEVATION_SQL`) e, com a trava obtida, a mesma elevação reconferida
   (`RECHECK_LOCKED_MFA_ELEVATION_SQL`): se ela venceu durante a espera, a operação é recusada.
   - **Exclusão de vistoria (N4):** é a primeira trava da operação.
   - **Revogação de bootstrap (N5):** vem depois das travas das contas e do fator, e antes de conferir o código e de
     travar a autorização. Ver "Ordem das travas".
   - **Revogação durante a operação:** revogar a sessão ou a elevação espera o COMMIT da operação, porque o
     UPDATE conflita com o FOR SHARE.
   - **Revogação antes da operação:** se a revogação já foi confirmada, a linha não volta, a operação recebe
     403 e há rollback.
   - **Fora de production, sem elevação:** com a sessão já travada, outra instrução confirma que a conta continua
     sem fator ativo.
3. **Validade:**
   - elevação não revogada e `expires_at > clock_timestamp()`;
   - da sessão **e** da conta pedidas;
   - sessão ativa nos dois prazos;
   - conta `active`;
   - fator da elevação ainda ativo.

### Gerenciamento de sessões (bloco D)

| Endpoint | Nível |
| --- | --- |
| `GET /api/v1/vistoria/session/sessions` | N1 |
| `POST /api/v1/vistoria/session/sessions/:sessionId/revoke` | N4 com MFA; senha atual sem MFA |
| `POST /api/v1/vistoria/session/sessions/revoke-others` | N4 com MFA; senha atual sem MFA |

- **Identificador:** `iam.sessions.id` (UUID interno). Token e hash nunca saem.
- **Listagem:** só sessões ativas da conta no produto. Campos: `id`, `current`, datas, `clientLabel` e
  `mfaVerified`. Sem hash, IP, User-Agent, família ou prova MFA.
- **Isolamento:** todo SQL filtra pela conta da sessão validada e pelos tipos de principal do produto. Sessão de
  outra conta responde 404, igual a sessão inexistente.
- **Reautenticação sem MFA:** `{ password }`, conferida com os **mesmos** limites do login (`login_email` pela
  conta e `login_ip`), contados antes do Argon2id e fora da transação. Com MFA, a senha não substitui a
  elevação.
- **Transação:**
  1. trava a conta (`FOR NO KEY UPDATE`): em série com outras revogações da conta, com o cadastro de MFA e com
     a troca de empresa e a rotação;
  2. lê o fator ativo numa instrução **posterior** à trava. Em READ COMMITTED, a instrução que espera usa o
     snapshot de antes da espera e não veria um fator ativado nesse intervalo:
     - com fator: trava FOR SHARE a sessão atual e depois a elevação válida;
     - sem fator: a senha já conferida vale, e a sessão atual é travada FOR SHARE;
     - fator ativado entre a senha e a trava: exige elevação;
     - fator desativado entre a pré-verificação e a trava: exige a senha, que não foi conferida (403; o cliente
       repete com ela);
  3. revoga e audita numa instrução.
- **Sessões sucessoras:** troca de empresa e rotação trocam o `id` e mantêm a `family_id`.
  - A revogação individual alcança a sessão ativa da **família** do alvo, então um `id` já substituído ainda
    encerra a sessão em uso. `session_revoked` aponta a sessão de fato revogada.
  - A substituição trava a conta FOR SHARE **antes** da sessão (`LOCKED_SESSION_ACCOUNT_SQL`). Se ela começou
    primeiro, a revogação espera e vê a sucessora. Se a revogação começou primeiro, a substituição espera e não
    cria nada. A FK não bastaria: `KEY SHARE` não conflita com `FOR NO KEY UPDATE`.
  - Limite: um **login** novo e concorrente não é sucessor de nenhuma sessão (tem credenciais próprias e família
    própria) e pode terminar depois da revogação, continuando ativo.
- **Motivo e eventos:** motivo `user_revoked`.
  - `session_revoked`: `session_id` é a sessão revogada.
  - `logout_all`: um único evento, só quando algo foi revogado; `session_id` é a sessão que ordenou.
- **Sessão atual:** nunca é alvo (`id <> atual` no SQL). O endpoint individual também recusa uma antecessora
  dela (mesma família). Nos dois casos responde 409 `SESSION_IS_CURRENT` (use o logout).
- **Idempotência:** sessão já encerrada responde 204 sem nova auditoria; "demais" sem outras sessões responde
  `{ revoked: 0 }`.
- **Respostas genéricas:**

| Situação | Resposta |
| --- | --- |
| Falta elevação | 403 `MFA_ELEVATION_REQUIRED` |
| Senha ausente, errada ou inutilizável | 403 `REAUTHENTICATION_REQUIRED` |
| Limite excedido | 429 |
| Sessão atual inativa | 401 |
| Hasher sobrecarregado | 503 |

### Ordem das travas

| Fluxo | Ordem |
| --- | --- |
| Login com MFA | desafio → fator → código → sessão → elevação |
| Primeiro acesso, início | conta (FOR NO KEY UPDATE) → autorização → fator pendente anterior → desafio e fator novos |
| Primeiro acesso, confirmação | conta (FOR NO KEY UPDATE) → desafio → autorização → fator → códigos → sessões |
| Elevação posterior | fator → código → sessão (FOR SHARE, guarda do banco) → elevação |
| Logout | sessão → elevações (gatilho) |
| Troca de empresa, rotação | conta (FOR SHARE) → sessão → elevações (gatilho) |
| Operação N4 | sessão (FOR SHARE) → elevação (FOR SHARE) → dados da operação |
| Revogação de bootstrap (N5) | contas do alvo e do autor (FOR KEY SHARE) → fator → sessão → elevação → autorização → prova |
| Revogação de uma ou das demais | conta (FOR NO KEY UPDATE) → sessão atual → elevação atual → sessões alvo → elevações delas (gatilho) |

Quem trava a sessão e a elevação o faz sempre nesta ordem, então esses fluxos não formam ciclo **entre essas
linhas**. Isso não é garantia de ausência de deadlock no sistema: instruções que tocam várias linhas, operações
administrativas e fluxos futuros podem criar outros ciclos. O PostgreSQL os desfaz com 40P01, e a API **não**
repete a transação (a resposta é 500).

### client_label (bloco E)

- A rotação (`ROTATE_SESSION_SQL`) e a troca de empresa (`SWITCH_ACTIVE_TENANT_SQL`) copiam `client_label`
  da sessão anterior **no SQL**. Nada vem do cliente, e o CHECK do banco continua valendo.
- A sucessora **não** copia a prova do login (`mfa_challenge_id`, `mfa_factor_id`, `mfa_totp_step`,
  `mfa_recovery_code_id`) e **não** herda elevação: revogar a anterior revoga as elevações dela (gatilho), e a
  nova nasce sem nenhuma.
- `mfa_verified_at` continua copiado sem prova (política aprovada, inalterada).

### Testes (P1.5.2.5.3)

Unitários:

- `recent-mfa.test.ts`: política, matriz, decisão por ambiente, reconferência, SQL e plugin;
- `recent-mfa-architecture.test.ts`: emissão do direito N4, reconferência obrigatória e regras de trava no texto
  do SQL;
- `session-elevation-migration.test.ts`: `SESSION_REVOKED_REASONS` igual ao CHECK vigente;
- `mfa-elevation.test.ts`: blocos A e B, com o banco do MFA em memória;
- `session-management.test.ts`: bloco D (serviço, reautenticação e rotas) e SQL do bloco E;
- `inspection-lifecycle-routes.test.ts`: N4 no DELETE.

Integração (PostgreSQL, wrapper aprovado), acrescentados a `session-elevation.integration.test.ts`; o caso M3
(rotação com todas as migrations) está em `tenancy-migration.integration.test.ts`. Cobrem:

- repositórios reais sob o papel de execução;
- elevação de login com rollback;
- FOR SHARE × revogação concorrente, nos dois sentidos, inclusive com a revogação pausada entre a trava da
  sessão e a da elevação (ponto em que a ordem inversa poderia causar 40P01);
- sucessora × revogação, por troca de empresa e por rotação, com cada lado começando primeiro;
- MFA ativado e desativado enquanto a revogação espera a conta;
- isolamento por conta e trava da conta;
- `client_label` na rotação e na troca de empresa, sem herança de elevação;
- RLS dos eventos.

**Execução de 2026-12-15** (PostgreSQL local, bancos temporários):

| Verificação | Resultado |
| --- | --- |
| Códigos de saída do wrapper, do runner e do Vitest | 0, 0 e 0 |
| Suítes | 23 aprovadas |
| Testes | 460 aprovados, 0 falhas, 0 ignorados |
| A1 (sucessoras), M1 (ordem de travas) e M2 (fator após a espera) | aprovados nos cenários de concorrência executados |
| M3 (rotação no esquema completo) | aprovado |
| Deadlock (`40P01`) | nenhum observado durante a execução |
| Bancos temporários criados pela execução | removidos |
| `torres_dev` | intacto: mesmos indicadores antes e depois |

Esses resultados valem para os cenários testados; não são garantia para outras combinações de operações.

Limites da validação:

- a ordem antiga de M1 (elevação → sessão) não foi executada para comparação: M1a mostra que a ordem atual
  funciona no ponto crítico, não que a antiga falhava;
- M1d não exige que a revogação seja observada em espera; essa cobertura está em M1b e N6;
- o fluxo HTTP completo (login com MFA, elevação e exclusão de vistoria) ainda não foi testado em conjunto
  contra PostgreSQL.

## Prova de operação crítica (N5, P1.5.2.5.4 a P1.5.2.5.6) — primeira operação implementada

> **Estado:** a primeira operação N5, a revogação de bootstrap, está implementada no banco, no serviço e nas rotas
> (ver "API da revogação de bootstrap"). As migrations `create-mfa-operation-proofs` (a prova) e
> `require-proof-for-bootstrap-revocation` (a ligação dela com a revogação) foram validadas no PostgreSQL **em bancos
> temporários** (ver "Testes") e **não foram aplicadas em nenhum banco persistente**.

### Decisões aprovadas

- **Primeira operação:** revogar a autorização de bootstrap do MFA (`mfa_bootstrap_revoke`). Nenhuma outra está
  autorizada; cada nova operação exige a própria migration (CHECK fechado).
- **Código na própria requisição**, conferido e consumido na mesma transação da operação. Operação desfeita → a
  prova também é desfeita.
- **Só TOTP.** Código de recuperação não é aceito: a tabela nem tem coluna para ele.
- **Fator ativo obrigatório em todos os ambientes**, sem a exceção que N4 tem fora de production.
- **O TOTP da operação vale como reautenticação:** não se pede a senha também (requisito 3 da rota de bootstrap,
  em "M6").
- **Aviso por e-mail ao alvo da revogação: adiado.** É o requisito 6 em "M6" e continua pendente.

### Estrutura (`iam.mfa_operation_proofs`)

Descreve o esquema com as duas migrations. O que veio da segunda está indicado.

- Uma linha por operação concluída: `account_id`, `session_id`, `factor_id`, `totp_step`, `operation`,
  `target_id`, `created_at` (relógio do banco) e, desde a segunda migration, `transaction_id` (a transação que criou a
  prova, gravada pelo gatilho).
- **Na criação, o banco exige:**
  - fator ativo da mesma conta;
  - passo igual ao último gravado no fator, depois do início da transação e há no máximo 30 s;
  - passo consumido **nesta** transação (segunda migration);
  - sessão ativa da mesma conta, **nascida** do login com MFA;
  - passo ainda não usado em login, elevação ou outra operação.
- **Um passo TOTP, um uso, em qualquer ordem:** o mesmo par fator + passo não serve a mais de um entre login,
  elevação e operação. Onde ocorre a recusa:
  - **ao gravar o passo no fator (23514):** é o caso de dois pedidos com o mesmo código. `last_used_step` só avança,
    então a segunda transação nem chega a criar a sessão, a elevação ou a prova.
    O SQL da API filtra antes (`last_used_step < passo`) e não encontra linha; sem esse filtro, o gatilho recusa;
  - **ao registrar o uso (23505):** quando o passo já está gravado no fator e outra tabela já o usou, recusa o gatilho
    de exclusividade; dentro da mesma tabela, o `UNIQUE`.
  - Além do `UNIQUE` de cada tabela, `iam.sessions` e `iam.session_mfa_elevations` ganham um gatilho novo cada.
    As funções antigas não mudam, e o Down só remove os gatilhos novos.
  - A elevação `login` com o passo da própria sessão continua aceita: é a mesma prova.
  - Para valer sob concorrência, os três gatilhos travam a linha do fator antes de conferir: operação e sessão
    FOR NO KEY UPDATE, elevação FOR SHARE.
  - Só contam os usos gravados nessas três tabelas. O passo do cadastro é barrado por outra regra: não recebe o
    carimbo de transação que a prova exige.
- **Ordem de travas:** desafio → fator → sessão → elevação → prova, a mesma dos demais fluxos. Ela depende dos
  **nomes** dos gatilhos, que disparam em ordem alfabética.
- **Só acréscimo:** UPDATE, DELETE e TRUNCATE são recusados. A exceção é a cascata da exclusão da conta.
  - **API:** 42501, por falta de privilégio.
  - **Dono:** UPDATE e DELETE são recusados pelo gatilho (23514). O `TRUNCATE` simples é recusado antes dele, porque a
    autorização de bootstrap referencia a tabela (0A000); o `TRUNCATE ... CASCADE` passa dessa checagem e é recusado
    pelo gatilho (23514).
  - Excluir só a sessão de uma prova falha no COMMIT (23503).
  - Isso protege contra erro e contra a API, **não** contra quem administra o banco: o dono ou um superusuário pode
    desligar os gatilhos ou apagar a tabela.
- **Papel de execução:**
  - `INSERT` em seis colunas: `account_id`, `session_id`, `factor_id`, `totp_step`, `operation` e `target_id`.
    `transaction_id` e `created_at` são só do banco;
  - `SELECT (id, factor_id, totp_step)`; as duas últimas são lidas pelos gatilhos de sessão e elevação;
  - desde a segunda migration, também `SELECT (account_id, session_id, operation, target_id, transaction_id)`, lidas
    pelos gatilhos e pela política da revogação. Gatilhos e políticas rodam com o papel de quem executa.
    `created_at` continua sem leitura.

### Limites conhecidos

- Sessão sucessora de rotação ou de troca de empresa não guarda a prova do login, então é recusada. O
  administrador da plataforma não troca de empresa, e a rotação não é usada por rotas hoje.
- O banco não confere a elevação recente (N4) ao gravar a prova; isso fica para a aplicação, na mesma transação.
- A ligação entre a revogação e a prova está na migration da seção seguinte, validada em bancos temporários e não
  aplicada em banco persistente.

### Revogação de bootstrap com prova (P1.5.2.5.5, etapa 1)

> **Estado:** migration `require-proof-for-bootstrap-revocation` validada no PostgreSQL 17 **em bancos temporários** (ver
> "Testes") e **não aplicada em nenhum banco persistente**.

Consumo do TOTP, prova, revogação e evento ficam presos à **mesma transação**, comparada pelo identificador dela
(`pg_current_xact_id()`, 64 bits), nunca pelo relógio. Dentro de um savepoint vale o identificador da transação
principal.

| Garantia | Como o banco impõe |
| --- | --- |
| Prova só serve à transação que a criou | `transaction_id` na prova, sempre sobrescrito pelo gatilho; único por transação, operação e alvo |
| Passo consumido nesta transação | `last_used_transaction_id` no fator, gravado só quando `last_used_step` muda; a prova exige o valor atual |
| Passo da ativação e fator antigo não servem | o carimbo fica `NULL` até o próximo uso do fator |
| Nenhuma prova sem revogação | gatilho de restrição adiado: o COMMIT falha (23514) |
| Vínculo confiável | `revocation_proof_id` é gravado só pelo gatilho; ninguém o informa, nem o dono |
| Um evento por revogação | o gatilho da revogação grava `mfa_bootstrap_revoked`; índice único pela autorização |

- **API (`torres_runtime`):** revoga só com a prova `mfa_bootstrap_revoke` do mesmo autor, para aquela autorização,
  nesta transação. Vale igual para origem `administrator` e `emergency`. As recusas:
  - 23514, do gatilho: revogar sem prova, com prova de outra transação, de outro alvo ou de outro autor;
  - 42501, de privilégio: emitir, informar `revocation_proof_id` ou alterar qualquer coluna além de `consumed_at`,
    `revoked_at` e `revoked_by_account_id`.
- **Dono do banco:** continua revogando sem prova, pelas regras de "M6". É o procedimento administrativo, fora da API.
- **Evento:** `account_id` é a conta alvo; `bootstrap_authorization_id`, a autorização; `operation_proof_id` e
  `session_id`, a prova e a sessão do autor (os dois `NULL` no procedimento administrativo).
  - Gravar o evento diretamente é recusado (23514) para qualquer papel, inclusive o dono, e mesmo com os dados de uma
    revogação real. Vale também para uma CTE que revogue e grave o evento na mesma instrução.
  - Nenhum outro evento pode usar os dois identificadores (CHECK, 23514).
  - Eventos anteriores à migration ficam sem os identificadores.
- **Exclusão de contas:** a da conta alvo continua possível depois da revogação, e o evento permanece.
- **Código errado:** grava só a falha e `mfa_failed`, como hoje.
- **Para o serviço:** a falta da operação só aparece no COMMIT, que precisa ter o erro tratado. Se a revogação não
  encontrar a autorização aberta (0 linhas), a transação deve ser desfeita.
- **Aplicação:** com a API parada, e recusada se já houver provas. `REVOKE_BOOTSTRAP_SQL` (`mfa-bootstrap.ts`) não
  grava mais o evento e falha num banco sem esta migration, em vez de revogar sem auditoria.
- **Down:** recusado com qualquer prova, revogação vinculada ou evento identificado. Na prática, depois da primeira
  revogação não há volta automática. O código precisa voltar junto.

Limites:

- o banco não confere o código TOTP nem a elevação N4; isso é da aplicação;
- a elevação N4 ainda aceita um passo gravado por outra transação há até 30 s, se ninguém o usou;
- o dono ou um superusuário pode desligar gatilhos;
- criar a prova, revogar e excluir a conta alvo na mesma transação falha no COMMIT.

### API da revogação de bootstrap (P1.5.2.5.6)

> **Estado:** implementada e validada no PostgreSQL 17 **em bancos temporários** (casos S1 a S14, ver "Testes da API da
> revogação"). As rotas dependem das duas migrations N5, **não aplicadas em nenhum banco persistente**: num banco sem
> elas, a revogação falha (500) sem gravar nada.

| Endpoint | Acesso |
| --- | --- |
| `GET /api/v1/vistoria/platform/mfa/bootstrap-authorizations` | `PLATFORM_ADMIN` |
| `POST /api/v1/vistoria/platform/mfa/bootstrap-authorizations/:authorizationId/revoke` | `PLATFORM_ADMIN`, N5 |

- **Listagem:** `{ authorizations: [{ id, accountEmail, createdAt, expiresAt }], hasMore }`.
  - Só as abertas: nem consumidas, nem revogadas, nem expiradas. A que vence antes vem primeiro; no máximo 100, com
    `hasMore` indicando que há outras.
  - Não mostra emissor nem origem: o papel de execução não lê essas colunas.
- **Revogação:** corpo `{ code }`, só TOTP. Qualquer outro campo (código de recuperação, conta, autor) → 400. Sucesso → 204.
  - `code` precisa chegar como texto: número, lista, `null` ou booleano → 400, sem conversão e sem contar como falha de
    MFA.
  - O autor é sempre a conta da sessão.
  - O fator ativo é exigido em todos os ambientes, inclusive desenvolvimento.
  - A sessão precisa ter nascido do login com MFA.
- **Uma transação:** contas, fator, limite de falhas, N4, código, autorização, prova e revogação. O banco grava o evento.
  - **Código errado ou reutilizado:** só a falha e `mfa_failed` são confirmadas.
  - **Qualquer recusa depois do código:** tudo é desfeito e o código não é gasto.
  - O estado da autorização só é revelado depois de um código válido.

| Situação | Resposta |
| --- | --- |
| Sem sessão, ou conta que não é mais administradora | 401 |
| Conta de empresa (SUPER_ADMIN, INSPECTOR) | 403 `FORBIDDEN` |
| Sem elevação recente, ou sessão encerrada durante a operação | 403 `MFA_ELEVATION_REQUIRED` |
| Código inválido, reutilizado ou conta sem fator ativo | 403 `MFA_INVALID` |
| Sessão que não nasceu do login com MFA | 403 `MFA_LOGIN_REQUIRED` |
| Autorização da própria conta | 403 `BOOTSTRAP_AUTHORIZATION_OWN_ACCOUNT` |
| Autorização inexistente | 404 `BOOTSTRAP_AUTHORIZATION_NOT_FOUND` |
| Já usada, expirada ou revogada | 409 `BOOTSTRAP_AUTHORIZATION_CONSUMED`, `_EXPIRED` ou `_REVOKED` |
| Recusa inesperada do banco ou deadlock | 409 `BOOTSTRAP_REVOCATION_CONFLICT` |
| Limite de falhas do MFA, ou 20/min por sessão e 60/min por IP | 429 |
| Chaves do MFA ausentes ou segredo ilegível | 503 |

- **Erros do banco:** as regras são conferidas antes de cada escrita, com as linhas travadas. Um 23514 que ainda apareça
  vira conflito genérico, com a etapa (prova, revogação ou COMMIT) só no log. O procedimento administrativo segue a
  mesma ideia: com autor já conferido, 23514 é `revocation_refused`, não `revoker_not_authorized`.
- **Exclusão de conta simultânea:** a API e o procedimento administrativo travam primeiro as contas do alvo e do autor.
  Quem chega depois espera, sem o ciclo conta × autorização. Isso não é garantia geral de ausência de deadlock.
- **Resultado incerto no COMMIT:** se a conexão com o banco cair durante o COMMIT, a API pode responder 503 sem saber o
  resultado. O PostgreSQL pode ter confirmado a transação mesmo sem a API receber a confirmação. Portanto, 503 **não**
  significa sempre que tudo foi desfeito.
  - A nova tentativa deve usar um código TOTP **novo**: se a anterior foi confirmada, o código dela já foi gasto.
  - Se a anterior foi confirmada, a nova tentativa recebe 409 `BOOTSTRAP_AUTHORIZATION_REVOKED`. A autorização também
    deixa de aparecer na listagem.
- **Limites:** o evento não guarda o IP; a listagem não é auditada; o alvo não recebe aviso por e-mail.

### Testes

- **Sem banco:** `mfa-operation-proofs-migration.test.ts` e `bootstrap-revocation-proof-migration.test.ts` conferem só o
  **texto** das migrations.
- **PostgreSQL:** registrados por `session-elevation.integration.test.ts` (a lista de arquivos do wrapper é fixa):
  - 50 casos da prova N5, em `tests/server/support/mfa-operation-proofs-cases.ts`;
  - 47 casos da revogação com prova, em `tests/server/support/bootstrap-revocation-proof-cases.ts`.

**Execução de 2026-12-15, 14:28, da P1.5.2.5.5** (wrapper aprovado, PostgreSQL 17 local, bancos temporários). A da
P1.5.2.5.6 está em "Testes da API da revogação":

| Verificação | Resultado |
| --- | --- |
| Testes | **557 aprovados**, 0 falhas, 0 ignorados, em 23 suítes |
| Código de saída do Vitest | 0 |
| Código de saída do runner e do wrapper | **5**: a conferência de `torres_dev` acusou divergência (ver "Bancos") |

Casos da prova N5:

| Casos | O que foi validado |
| --- | --- |
| E | estrutura, CHECK da operação, concessões exatas e herança por `torres_app` |
| P | operação válida (passo, prova e revogação), cada recusa da prova, e rollback que devolve o passo |
| X | exclusividade do passo nas seis direções entre login, elevação e prova (abaixo) |
| O | ordem real dos gatilhos, fluxos normais, e prova concorrendo com revogação da sessão e desativação do fator |
| R | travas, leitura e gravação como `torres_runtime`; recusas por privilégio (42501) |
| I | UPDATE, DELETE e TRUNCATE recusados por privilégio e, para o dono, por gatilho ou FK; cascata da conta; exclusão só da sessão falha no COMMIT |
| D | Up e Down de `create-mfa-operation-proofs`, no esquema anterior à revogação: Down recusado com prova e executado sem prova; reaplicação |

Casos da revogação com prova:

| Casos | O que foi validado |
| --- | --- |
| A (9) | prova presa à transação: outra transação aberta ou confirmada, valor forjado, unicidade, rollback, savepoints, alvo ou autor trocado |
| B (7) | carimbo do passo, ativação, fator com `NULL`, passo de outra transação, rollback, recifragem, valor forjado |
| C (7) | prova órfã recusada no COMMIT, `SET CONSTRAINTS`, savepoint, exclusão do alvo e do autor |
| D (8) | evento automático e único pela API e pelo dono; gravação direta, CTE e outro tipo de evento recusados; índice e RLS isolados |
| E (5) | concessões exatas, recusas por privilégio, API sem prova, vínculo forjado pelo dono, ausência de `SECURITY DEFINER` |
| K (6) | concorrência: mesma autorização, mesmo código, e API contra o dono nos dois sentidos |
| F (5) | Up/Down/Up, recusas do Up e do Down por motivo isolado, dados antigos, SQL de produção em banco sem a migration |

- **Exclusividade (X, 22 casos):** as seis direções foram testadas em sequência, simultâneas e com a primeira
  transação desfeita (18 casos). Os outros 4 exercitam só o gatilho de exclusividade com a prova.
  - **Espera real:** nos casos simultâneos, o teste só avança quando o servidor confirma (`pg_blocking_pids`,
    `pg_locks`) que a segunda conexão espera a primeira na linha do fator.
  - **Com a prova N5:** cada transação grava o próprio passo, como na API, e a segunda é recusada já nessa gravação
    (23514).
  - **Entre login e elevação:** o passo é gravado antes por uma terceira conexão, e a segunda é recusada pelo gatilho
    de exclusividade (23505), que só dispara se ela enxergar o uso confirmado pela primeira.
  - Nos dois casos fica um único uso do passo.
- **Deadlock:** nenhum `40P01` observado nos cenários executados. Isso **não** prova ausência de deadlock em geral.
  As corridas X nem poderiam produzir um: a primeira transação já tem todas as travas e só confirma ou desfaz. O que
  sustenta a análise é a ordem de travas medida em O1 a O3.
- **Rollback:** o Down foi validado em banco **temporário**, nunca em ambiente persistente.
- **Bancos:**
  - nenhum temporário criado pela execução permaneceu;
  - o antigo `torres_pwtest_f5de3ae30a1d` já existia antes e não foi removido;
  - `torres_dev`: o contador de atualizações subiu de **366 para 373** durante a execução. OID (16384), inserções
    (1082) e exclusões (78) não mudaram.
- **Origem das 7 atualizações: inconclusiva.** Uma consulta posterior, só de leitura, às estatísticas mostrou que:
  - as atualizações acumuladas estão quase todas em tabelas internas do PostgreSQL, sobretudo `pg_statistic` (262);
  - entre as tabelas da aplicação, só `iam.sessions` tem atualizações: 7 no total acumulado, sem data;
  - a hipótese **provável** é o autovacuum: criar e remover bancos temporários altera catálogos compartilhados, que
    ele reanalisa a partir de qualquer banco. Os aumentos registrados foram sempre de 7 ou 25, o número de colunas de
    `pg_shdepend` (7) e o dela somado ao de `pg_database` (18);
  - isso **não foi comprovado**: o servidor não registra conexões, e só o último autoanalyze de cada tabela fica
    gravado, sem dizer em qual banco rodou.

**Limites da validação:**

- a comparação do catálogo no Down inclui `GRANT OPTION` e comentários de tabelas e colunas, mas não os donos nem os
  privilégios do esquema; a conferência das concessões da tabela (E2) não olha `GRANT OPTION`;
- a herança de `torres_app` foi conferida pelo catálogo, não por uma conexão com esse papel;
- a API tentando revogar uma autorização consumida ou expirada, e a revogação concorrendo com o consumo no cadastro, não
  tinham teste nesta execução; foram cobertas na P1.5.2.5.6 (S3 e S9);
- sem teste:
  - a regra dos 30 s isolada (o passo também precisa ser desta transação) e o comportamento fora de READ COMMITTED;
  - a exclusão da conta alvo simultânea a uma revogação feita direto em SQL: sem travar a conta antes, um deadlock é
    possível, e o PostgreSQL desfaria uma delas. A API e `mfa-bootstrap.ts` travam a conta primeiro (P1.5.2.5.6).

### Testes da API da revogação (P1.5.2.5.6)

- **Sem banco:** `mfa-bootstrap-revocation.test.ts` cobre o serviço, o SQL (texto) e as rotas com o serviço simulado.
- **PostgreSQL:** 15 casos (S1 a S14, com S9 em duas variantes) em
  `tests/server/support/bootstrap-revocation-service-cases.ts`, também registrados por
  `session-elevation.integration.test.ts`. O serviço roda com `torres_runtime` e códigos TOTP reais de segredos
  fictícios.

**Execução de 2026-12-15, 15:36** (wrapper aprovado, PostgreSQL 17 local, papel `torres_test`, só bancos temporários):

| Verificação | Resultado |
| --- | --- |
| Suítes | 23 aprovadas |
| Testes | **572 aprovados**, 0 falhas, 0 ignorados, incluindo os 15 casos S |
| Código de saída final do wrapper | 0 |
| Deadlock (`40P01`) | nenhum observado nos cenários executados |
| Bancos temporários criados pela execução | removidos |
| `torres_dev` | não foi alvo dos testes nem recebeu migrations; OID e contadores iguais antes e depois |

| Casos | O que foi validado |
| --- | --- |
| S1, S2 | revogação nas duas origens, com a prova da sessão e da autorização e um evento; código errado ou reutilizado recusado |
| S3 | inexistente, consumida, expirada ou já revogada: recusada sem gastar o código |
| S4, S5 | autor sem fator ativo ou sem administração, sessão que não nasceu do login com MFA, sessão revogada no meio |
| S6, S7 | falha antes do COMMIT e prova sem revogação: nada fica gravado |
| S8, S9 | dois administradores ao mesmo tempo; consumo da autorização em andamento, confirmado ou desfeito |
| S10 a S12 | exclusão da conta alvo simultânea, nos dois sentidos pela API e com a exclusão primeiro no procedimento administrativo |
| S13, S14 | listagem com o papel de execução; rotas HTTP com cookie, identidade e N4 |

Limites desta validação:

- as corridas cobrem só esses cenários; não provam ausência de deadlock em geral;
- a queda de conexão durante o COMMIT (resultado incerto) não foi simulada;
- em S14, a sessão é criada direto no banco: o login HTTP com MFA seguido da revogação não foi testado em conjunto;
- os contadores de `torres_dev` partiram de zero nesta execução: o PostgreSQL local havia reiniciado às 14:52 sem
  encerramento limpo, o que zera essas estatísticas. Por isso não se comparam com os da execução anterior.

## Próximas etapas

- Pendências da P1.5.2.4:
  - rota HTTP de emissão do bootstrap (requisitos em "M6");
  - aviso por e-mail no bloqueio;
  - agendamento das limpezas.
- Pendências da P1.5.2.5.3:
  - derivar `client_label` no login;
  - telas de elevação e de sessões no frontend (hoje, sem elas, a exclusão de vistoria por conta com MFA exige
    elevação recente: a do próprio login vale por 10 min);
  - auditoria específica de falha de reautenticação por senha (hoje só no log);
  - B2: a reautenticação por senha consome o mesmo limite do login; quem tem uma sessão roubada pode bloquear
    temporariamente o login da vítima;
  - B3: a senha é conferida antes da transação e o hash não é reconferido nela; uma troca de senha nesse
    intervalo não seria notada (ainda não existe rota de troca de senha);
  - B5: o log de acesso grava o caminho, que na revogação individual contém o id interno da sessão (não é
    credencial);
  - B6: conta, papel, vínculo e fator não ficam travados durante a operação N4; a desativação de um deles pode
    confirmar no meio dela;
  - B7: N4 não confere `mfa_verified_at` por si; em production isso vem de `loadPrincipal` (SUPER_ADMIN e
    administrador da plataforma).
- P1.5.2.6: gestão (inclusive novo lote de códigos pela própria conta) e frontend.
