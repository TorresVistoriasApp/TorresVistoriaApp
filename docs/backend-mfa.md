# MFA TOTP próprio (P1.5.2)

Segundo fator por aplicativo autenticador (Google Authenticator, Microsoft Authenticator, Authy), sem
Supabase. Este documento cobre a **P1.5.2.1 (primitivas criptográficas)** e a **P1.5.2.2 (estrutura no
banco)**. Desafio de login,
endpoints e frontend chegam nas etapas seguintes e serão documentados aqui.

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
concorrentes com o mesmo código, o próprio banco recusa qualquer gravação que não avance o passo (ver
"Estrutura no banco"). O repositório (P1.5.2.3) também grava de forma atômica
(`UPDATE ... WHERE last_used_step < $passo`) e confere as linhas afetadas.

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
   `needsReencryption` + `reencryptTotpSecret`, em lote **administrativo**: a API não grava as colunas do
   segredo. O lote cobre fatores pendentes, ativos **e desativados**. O banco aceita a recifragem em
   qualquer status, desde que versão, nonce e ciphertext mudem juntos e nada mais mude na mesma instrução.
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
transição. Com isso:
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
(P1.5.2.3) deve desativá-lo antes de iniciar um cadastro novo.

## Próximas etapas

- P1.5.2.3: serviço de MFA (cadastro, verificação com reuso bloqueado, recuperação).
- P1.5.2.4: desafio no login (contrato coordenado com o frontend Torres) e obrigatoriedade das chaves em
  production.
- P1.5.2.5 a P1.5.2.7: elevação de sessão, gestão, frontend, recuperação administrativa.
