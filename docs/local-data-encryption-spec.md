# Criptografia dos dados locais (R2): especificação

Etapa P1.5.3.5 (contrato da chave local, retenção e segurança da saída). A saída está em `docs/frontend-torres-api.md`.

A avaliação das alternativas está em `docs/local-data-encryption-evaluation.md`.

| Parte | Situação |
|---|---|
| Contrato `POST /api/v1/vistoria/local-data/key` | **implementado**, com autorização, limites e versionamento |
| Entrega real de chave | **desligada**: responde 503, porque não há KMS nem tabela de chaves |
| KMS/HSM e armazenamento das chaves protegidas | só as portas (`local-data-key-service.ts`), sem implementação |
| Cifra dos registros no navegador | **não implementada**; propriedades provadas só nos testes |
| Retenção de 90 dias | implementada, sem apagar nada sozinha |

## Decisões de produto

- Envelope: chave mestra em KMS/HSM gerenciado, com recuperação protegida e permissões separadas.
- A chave de dados vem do servidor e fica **só em memória**. Nunca é gravada no navegador.
- Com o aplicativo aberto e a chave em memória, o trabalho continua sem conexão.
- Depois de recarregar ou fechar o navegador, abrir rascunhos exige conexão e nova autorização do servidor.
- Vale só para o modo Torres. O Supabase continua como está.

## Chaves

| | Chave mestra | Chave de dados (DEK) |
|---|---|---|
| Quantas | uma ativa, com versões | uma por conta + empresa, com versões |
| Origem | KMS/HSM | 32 bytes aleatórios, gerados pelo KMS |
| Onde fica | nunca sai do KMS | no banco, só protegida pela mestra; em claro, só na memória do servidor durante a resposta e na do navegador |
| Identificação | `masterKeyId` | `id` (UUID, público) e `version` (crescente; a maior é a ativa) |

- A sessão não entra na chave, ou um login novo não abriria o que foi preservado.
- O KMS autentica finalidade, conta, empresa, id e versão junto da chave: uma chave protegida copiada para outra conta,
  empresa ou versão não abre.
- **Sem alternativa em caso de falha.** Sem KMS, ou com ele fora do ar, a resposta é 503. Nunca chave fixa, derivada de
  configuração, provisória ou parcial: ela tornaria ilegível o que fosse cifrado.
- No navegador, a chave é importada como `CryptoKey` não exportável, e o texto recebido é descartado.

## Contrato

`POST /api/v1/vistoria/local-data/key`, com corpo `{}`.

```json
{
  "algorithm": "A256GCM",
  "activeKeyId": "uuid",
  "keys": [
    { "id": "uuid", "version": 2, "key": "<base64url, 32 bytes>" },
    { "id": "uuid", "version": 1, "key": "<base64url, 32 bytes>" }
  ],
  "expiresAt": "2026-12-17T08:00:00.000Z"
}
```

- **POST, e não GET**, porque a resposta é segredo: passa pelo CSRF e leva `Cache-Control: no-store`.
- **Política:** `TENANT_MEMBER`, os dois papéis. Por ser escrita de vistoria, `X-Torres-Session` é obrigatório.
- **Conta, empresa e sessão** vêm da sessão. Qualquer campo no corpo → 400.
- `expiresAt` é o fim absoluto da sessão.
- Limite próprio: 20 por minuto por sessão e 120 por IP.
- **Log:** só códigos (`LOCAL_DATA_KEY_ISSUED`, `_FAILED`, `_DISABLED`). Nunca a chave, a versão protegida ou a mensagem do
  KMS.

| Situação | Resposta |
|---|---|
| Sem KMS, KMS fora do ar, chave adulterada ou conjunto inválido | `503 LOCAL_DATA_KEY_UNAVAILABLE` |
| Campo no corpo | `400 VALIDATION_ERROR` |
| Sessão não declarada | `400 EXPECTED_SESSION_REQUIRED` |
| Sessão expirada, revogada, ou vínculo inativo | `401 UNAUTHORIZED` |
| Sessão diferente da do cookie | `409 SESSION_MISMATCH` |
| CSRF | `403 FORBIDDEN` |
| Limite | `429` |

## Migration proposta (não criada nem executada)

Envelope exige guardar a chave protegida. Proposta, para revisão:

```sql
CREATE TABLE vistoria.local_data_keys (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL,
  account_id     uuid        NOT NULL,
  version        smallint    NOT NULL CHECK (version > 0),
  master_key_id  text        NOT NULL CHECK (length(master_key_id) BETWEEN 1 AND 200),
  wrapped_key    bytea       NOT NULL CHECK (octet_length(wrapped_key) BETWEEN 40 AND 1024),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, account_id, version),
  FOREIGN KEY (account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id)
);
-- RLS ligada e forçada por app.tenant_id, como nas demais tabelas de vistoria.
-- torres_runtime: SELECT e INSERT; UPDATE só de master_key_id e wrapped_key (troca da mestra); sem DELETE.
```

- `UNIQUE` resolve duas abas pedindo a primeira chave ao mesmo tempo: a segunda lê a da primeira.
- Sem `DELETE`: apagar a chave torna ilegível o que ela protege. A FK impede excluir o vínculo enquanto houver chave, e
  essa regra precisa ser confirmada com a política de exclusão de conta (LGPD).
- A leitura e a criação reconferem a sessão dentro da transação.

## Formato do registro

```text
{ id, v: 1, keyVersion, iv, data, lastActivityAt }
```

- **Cifra:** AES-256-GCM pela Web Crypto, etiqueta de 128 bits, sem dependência nova.
- **`iv`:** 12 bytes aleatórios por gravação, nunca reutilizados, inclusive ao regravar o mesmo registro.
- **Dados autenticados:** `torres:local-data:v1`, conta, empresa, tipo do registro, id do registro e versão da chave. Um registro
  copiado para outra conta, empresa, tipo ou id não abre.
- **`data`:** o registro inteiro. Fora dele ficam só o id, a versão da chave, o `iv` e a data da última atividade,
  que o aviso de retenção precisa ler sem a chave.

| Dado | Tratamento |
|---|---|
| Rascunhos e alterações pendentes | JSON cifrado por registro |
| Fotos | dois registros: metadados (categoria, GPS, nome) e bytes; o tamanho fica visível |
| Ponteiros no `localStorage` | passam para o banco cifrado; nada pessoal continua no `localStorage` |
| Registro de sessões encerradas | em claro: são ids sem segredo, e ele precisa ser lido sem a chave |
| Token de sessão | não se aplica: é cookie `HttpOnly` |
| Quarentena e espaço Torres antigo | **não são tocados** |

O banco cifrado terá **nome novo**. Nenhum registro em claro é convertido: hoje não existe dado real no espaço Torres.

## Ciclo de vida

| Evento | Chave | Dados |
|---|---|---|
| Identidade confirmada pelo servidor | pedida e mantida em memória | espaço abre depois da chave |
| Renovação por inatividade | a mesma | – |
| Sem rede, aplicativo aberto | continua | leitura e gravação locais |
| Expiração absoluta (`expiresAt`) | esquecida, mesmo sem rede | preservados, bloqueados |
| 401, 409 ou identidade recusada | esquecida | preservados, bloqueados |
| Troca de conta ou empresa | esquecida; pedida a da nova | preservados no espaço de cada uma |
| Login novo da mesma conta | pedida de novo: a mesma chave | reabrem |
| Recarregar ou fechar | some com a página | exigem conexão para reabrir |
| Sair | esquecida | apagados, pela política existente |

- **Várias abas:** cada uma pede a sua. A chave nunca vai por `BroadcastChannel`, `postMessage`, `localStorage`,
  IndexedDB ou Service Worker.
- **Ordem ao gravar:** cifrar antes de abrir a transação, porque o IndexedDB encerra a transação durante a espera da
  Web Crypto. A sessão é conferida **dentro** da transação, como já é hoje.
- **Relógio:** a expiração usa o horário do servidor, recebido na entrega, e o tempo decorrido da página.

## Rotação e revogação

| Operação | Efeito |
|---|---|
| Trocar a chave mestra | as chaves de dados são protegidas de novo pela nova; elas e os registros não mudam |
| Nova versão da chave de dados | passa a ser a ativa; a rota entrega também as anteriores, e cada registro é regravado com a nova na próxima alteração |
| Retirar uma versão antiga | só quando não houver mais registro que dependa dela |
| Revogar a sessão, o vínculo ou a conta | nenhuma chave é entregue; a que está na memória do navegador some no próximo 401, 409 ou fim absoluto da sessão |

O servidor não sabe o que ainda existe em cada aparelho, e os dados não são apagados no 90º dia. Por isso **nenhuma versão
é retirada por prazo**. Até 8 versões cabem na resposta; passar disso exige decidir como descobrir as que estão em uso.

## Recuperação e perda

- A recuperação da chave mestra é do KMS: cópia protegida, exclusão agendada com carência e duas pessoas para excluir.
- Permissões separadas: a API só gera e abre chaves de dados; administrar e excluir a mestra é de outra função, que não
  acessa o banco.
- A tabela de chaves entra na cópia de segurança do banco. Tabela sem KMS, ou KMS sem tabela, não abre nada.
- Perdida a chave, o registro **continua guardado** e nunca é apagado: ela pode ser recuperada depois.

## Falhas

- Registro que não abre (adulterado, versão desconhecida): **fica guardado**, não é enviado nem apagado, e o usuário é
  avisado. Nunca conta como "nada pendente" ao sair.
- Sem Web Crypto (contexto inseguro) ou sem chave: nada é gravado em claro. O recurso fica indisponível.
- Falha ao gravar por falta de espaço: o registro anterior permanece.

## O que não protege

Script malicioso na página, programa malicioso no aparelho, e aparelho desbloqueado com a sessão aberta: XSS usaria a
chave como o aplicativo usa.

## Retenção

90 dias desde a última alteração guardada, com aviso a partir do 75º. Implementada em `local-retention.ts` e
`torres-local-work-notice.tsx`.

- O aviso mostra a empresa, o que existe, a última atividade e o prazo.
- **Nada é apagado sozinho.** Vencido, o trabalho continua acessível, e o descarte exige confirmação explícita, só na
  empresa aberta. Se algo mudou desde que o aviso foi mostrado, nada é apagado.
- Registro sem data legível nunca é dado como vencido.
- Enquanto existir registro, a chave dele é mantida.

## Antes de ativar

1. Contratar e configurar o KMS/HSM, e implementar a porta `DataKeyManager`.
2. Autorizar a migration e implementar a porta `WrappedDataKeyStore`.
3. Implementar a cifra no navegador e medir a de fotos nos aparelhos dos vistoriadores.
4. Revisar a política de conteúdo (CSP).
