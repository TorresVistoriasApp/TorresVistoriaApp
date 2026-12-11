# MFA TOTP próprio (P1.5.2)

Segundo fator por aplicativo autenticador (Google Authenticator, Microsoft Authenticator, Authy), sem
Supabase. Este documento cobre a **P1.5.2.1 (primitivas criptográficas)**. Tabelas, desafio de login,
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

**Reuso de código:** `verifyTotp` só aceita passos maiores que o último usado. A garantia contra duas
requisições concorrentes com o mesmo código virá da gravação atômica do passo no repositório
(`UPDATE ... WHERE last_used_step < $passo`), na P1.5.2.3.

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
   `needsReencryption` + `reencryptTotpSecret` (lote administrativo ou na próxima verificação bem-sucedida,
   definido na P1.5.2.3).
3. **Só remover a versão antiga quando nenhum registro a usar** (consulta por `key_version`). Remover
   antes torna esses fatores inutilizáveis (`unknown_key_version`, falha fechada).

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

## Próximas etapas

- P1.5.2.2: migration (fatores, códigos, desafios, autorizações de bootstrap) e GRANTs mínimos.
- P1.5.2.3: serviço de MFA (cadastro, verificação com reuso bloqueado, recuperação).
- P1.5.2.4: desafio no login (contrato coordenado com o frontend Torres) e obrigatoriedade das chaves em
  production.
- P1.5.2.5 a P1.5.2.7: elevação de sessão, gestão, frontend, recuperação administrativa.
