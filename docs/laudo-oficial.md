# Laudo oficial — template canônica (pdfmake)

O documento oficial usa **a mesma template** da prévia (`buildLaudoDocDefinition` → pdfmake no navegador).

```
Cliente (autenticado)
  → create-report PREPARE { inspectionId }
       valida tenant / vistoria
       calcula contentDigest (snapshot do banco)
       devolve verificationCode, validationUrl, issueToken, contentDigest
  → generateLaudoPdf({ mode: "official" }) no browser
       mesma pipeline da prévia (sem marca d'água)
       imprime código + contentDigest no PDF (corpo) e linha `TORRES_BINDING_V1` em `/Keywords` (metadado)
  → create-report SEAL { inspectionId, pdfBase64, issueToken, verificationCode, contentDigest }
       valida token e digest
       verifica binding no PDF (linha canônica `TORRES_BINDING_V1|vc=...|cd=...` no binário ou corpus FlateDecode)
       SHA-256 do arquivo → integrity_hash
       grava bucket privado reports
       inspection_reports + COMPLETED
  → cliente baixa o arquivo gravado (Storage)
```

## Prévia vs oficial

| | Prévia | Oficial |
|---|--------|---------|
| Gerador | pdfmake / `buildLaudoDocDefinition` | Idêntico |
| Marca d'água | `PREVIA — NAO OFICIAL` | Não |
| Código | `PREVIA-NAO-OFICIAL` | Servidor |
| Digest | Não | `contentDigest` (snapshot servidor) |
| Arquivo registrado | Não | Sim (`reports`) |
| Validação pública | Não | `/validar/{codigo}` |

## Integridade

- **`inspection_reports.integrity_hash`**: SHA-256 dos **bytes do PDF** armazenado no Storage.
- **`contentDigest`**: SHA-256 de um snapshot canônico da vistoria (inspeção + checklist + contagem de fotos + código + versão). Amarra o PDF à vistoria; aparece no PDF e deve estar presente no arquivo enviado no SEAL.
- **`validate-report`**: baixa o PDF do Storage, recalcula SHA-256 e compara com `integrity_hash`.

Não é possível imprimir no PDF o SHA-256 do próprio arquivo **e** exigir que esse valor seja igual ao hash dos bytes que contêm o texto (referência circular). Por isso o PDF exibe o **digest de conteúdo** e a validação pública usa o **hash do arquivo**.

**Otimização:** `optimizePdfBlob` remove `/Keywords` e outros metadados. O fluxo oficial (`generateLaudoPdf` → SEAL) **não** deve passar pelo optimizer antes do SEAL; qualquer transformação pós-`applyTorresOfficialPdfBinding` que remova o binding fará o SEAL rejeitar o arquivo.

## Limites

- PDF até **40 MB** no SEAL (base64 ~1,4× no corpo HTTP).
- Geração no navegador: timeout de **180s**; fotos embutidas com concorrência **4** (max ~560×420 JPEG).
- Para 75–100+ fotos, monitorar tamanho do PDF e tempo; se insuficiente, evoluir para worker Node reutilizando `buildLaudoDocDefinition` (sem redesenhar).

## O que o cliente não pode fazer

- Forjar `integrity_hash`, `storage_path` ou código sem passar pelo PREPARE/SEAL.
- Upload direto no bucket `reports` (RLS).
- Alterar vistoria `COMPLETED` (triggers).

## Emissão interrompida e conciliação (API Torres)

Vale para o laudo da API própria (`server/src/modules/vistoria/laudos/`), não para o fluxo Supabase acima. O PDF fica no R2, e o
laudo, no banco: uma queda entre os dois não pode apagar um PDF válido nem deixar um laudo pela metade.

Toda emissão é registrada em `vistoria.inspection_laudo_emissions` **antes** de o PDF ser gravado, com o id do laudo.

| Estado | Significado |
|---|---|
| `pending` | Em andamento, ou interrompida e ainda não apurada |
| `confirmed` | O laudo existe. Gravado na mesma transação do laudo |
| `discarded` | Comprovadamente não emitida, e sem arquivo |
| `orphaned` | Comprovadamente não emitida, mas com PDF guardado |

O banco recusa estado que contradiga o laudo, mudança de identidade, volta de estado e exclusão.

**Na hora da emissão:**

| O que aconteceu | Resposta | PDF |
|---|---|---|
| Gravação do PDF no R2 sem resposta | erro; pode tentar de novo | não se mexe: a conciliação apura |
| Outra falha antes de enviar o COMMIT | erro; pode tentar de novo | removido, só depois de o banco confirmar que não há laudo |
| Outra falha, e o banco não confirma | erro; pode tentar de novo | fica: a conciliação apura |
| COMMIT sem resposta, e a conferência acha o laudo | sucesso, com o laudo emitido | fica |
| COMMIT sem resposta, e a conferência prova que não gravou | `LAUDO_GENERATION_FAILED` | fica |
| COMMIT sem resposta, e não foi possível conferir | 503 `LAUDO_OUTCOME_UNKNOWN`: recarregue a vistoria antes de repetir | fica |

A remoção acontece com a emissão bloqueada no banco, e só se ela ainda estiver pendente e não houver laudo com o mesmo id ou
arquivo. Se já foi apurada, ou se há laudo, o log traz `LAUDO_FILE_PRESERVED` e o PDF fica.

A conferência espera 250 ms, 1 s e 3 s. Repetir nunca duplica: a vistoria concluída recusa nova emissão.

**Conciliação** (`photo-maintenance`, a cada 30 min; **nunca apaga arquivo**):

- Pendências com mais de 30 min viram `confirmed`, `discarded` ou `orphaned`. A emissão ainda em andamento mantém a linha
  bloqueada e não é tocada.
- O PDF de cada laudo é conferido por tamanho e SHA-256 na primeira vez e a cada 30 dias: `ok`, `missing` ou `corrupt`, em `file_status`.
- Armazenamento fora do ar não prova nada: a linha não muda, e a nova tentativa espera de 15 min a 24 h.
- Laudos sem emissão correspondente são contados e registrados no log ("Laudo sem emissão", abaixo).

**Quando um arquivo conta como inexistente.** Só com as duas condições:

1. o R2 respondeu 404 com o código `NoSuchKey`. `NoSuchBucket`, 404 sem código, página HTML, 401 e 403 são falha de configuração;
2. o bucket foi comprovado na mesma execução: uma foto registrada, ou um laudo íntegro, foi lida dele. Num bucket errado, mas
   existente, todo arquivo pareceria inexistente.

| `abortReason` no log | O que verificar |
|---|---|
| `storage_rejected` | credencial, nome do bucket e endpoint |
| `storage_unverified` | nenhuma foto registrada foi encontrada: bucket errado, ou perda geral dos arquivos |
| `storage_unavailable` | R2 ou rede fora do ar; três falhas seguidas |

Nos três, a execução para com código 2, nada é decidido e a próxima tenta de novo.

**Recuperação.** O código de saída é 2 enquanto houver laudo sem o PDF íntegro. Como superusuário:

```sql
SELECT tenant_id, id, inspection_id, object_key, state, file_status, last_failure
  FROM vistoria.inspection_laudo_emissions WHERE state = 'orphaned' OR file_status IN ('missing', 'corrupt');
```

- `missing` ou `corrupt`: restaure **o arquivo original** do backup na mesma chave. A execução seguinte volta a marcar `ok`. Não
  gere outro PDF: ele não teria o SHA-256 registrado.
- `orphaned`: não há laudo, e ninguém recebeu esse PDF como oficial. Pode ficar guardado; remover é decisão manual.

### Laudo sem emissão

Um laudo sem emissão é um laudo válido que a conciliação não acompanha. Pode vir de uma versão da API anterior às emissões ou de
uma restauração parcial. A partir de `require-vistoria-laudo-emission`, o banco recusa novos.

A conciliação nunca o corrige sozinha: registra `LAUDO_WITHOUT_EMISSION` com o id, conta em `totals.untracked` e termina com
código 2. O laudo e o PDF não são tocados. Para listar, como superusuário:

```sql
-- Laudos sem emissão pendente ou confirmada
SELECT l.id, l.tenant_id, l.inspection_id, l.object_key, l.issued_at, e.state AS emission_state
  FROM vistoria.inspection_laudos l
  LEFT JOIN vistoria.inspection_laudo_emissions e ON e.id = l.id
 WHERE e.id IS NULL OR e.state NOT IN ('pending', 'confirmed')
 ORDER BY l.id;
```

- **`emission_state` vazio:** use o reparo abaixo. Ele copia do laudo todos os campos da emissão e não afirma nada sobre o
  arquivo, que a conciliação confere na execução seguinte.
- **`discarded` ou `orphaned`:** o registro contradiz o laudo. Não corrija à mão: descubra antes o que aconteceu.

```sql
-- Reparo: cria a emissão que falta. Nunca altera uma existente
BEGIN;
ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER inspection_laudo_emissions_before_write;
INSERT INTO vistoria.inspection_laudo_emissions
  (id, tenant_id, inspection_id, object_key, requested_by_account_id, state, created_at, settled_at)
SELECT l.id, l.tenant_id, l.inspection_id, l.object_key, l.issued_by_account_id, 'confirmed', l.issued_at, l.issued_at
  FROM vistoria.inspection_laudos l
 WHERE NOT EXISTS (SELECT 1 FROM vistoria.inspection_laudo_emissions e WHERE e.id = l.id);
ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER inspection_laudo_emissions_before_write;
COMMIT;
```

### Migrations das emissões em banco com laudos

`create-vistoria-laudo-emissions` cria uma emissão `confirmed` para cada laudo. `require-vistoria-laudo-emission` faz o mesmo com os
laudos gravados entre as duas e passa a exigir a emissão. Os laudos e as vistorias não mudam.

O esquema já impede laudo sem autor, vistoria ou arquivo. Se mesmo assim houver algum, por alteração manual, **a migration para
inteira e nada é alterado**: ela não pula o laudo nem completa o dado. Confira antes, como superusuário:

```sql
-- Antes de aplicar: laudos que impedem a migration (vazio = pode aplicar)
SELECT l.id, l.tenant_id, l.inspection_id, l.object_key, l.issued_by_account_id
  FROM vistoria.inspection_laudos l
 WHERE l.object_key IS DISTINCT FROM
       'tenants/' || l.tenant_id::text || '/inspections/' || l.inspection_id::text || '/laudos/' || l.id::text || '.pdf'
    OR l.issued_at IS NULL
    OR NOT EXISTS (SELECT 1 FROM vistoria.inspections i WHERE i.tenant_id = l.tenant_id AND i.id = l.inspection_id)
    OR NOT EXISTS (SELECT 1 FROM iam.memberships m WHERE m.tenant_id = l.tenant_id AND m.account_id = l.issued_by_account_id)
 ORDER BY l.id;
```

Cada laudo listado é decisão manual, com o PDF e o backup à mão.

- **Bloqueio:** a migration espera a emissão em andamento terminar, e a leitura e a emissão de laudos esperam a migration. No comando
  de produção, ela desiste depois de 10 s de espera, sem alterar nada; basta repetir.
- **Rollback** (só local; em produção não há `down`): recusado enquanto houver emissão `pending` ou `orphaned`. As `confirmed` são
  refeitas ao reaplicar. As `discarded` e o resultado das conferências se perdem; os PDFs são conferidos de novo.

Testes: `tests/server/laudo-emission-migration.integration.test.ts` (migrations com laudos existentes; executa os três comandos
acima), `tests/server/laudo-emission.integration.test.ts` (COMMIT e resposta perdidos de verdade, por um proxy TCP) e a homologação
da stack (`docs/backend-production-infra.md`), que mata a API e o banco no meio da emissão.
