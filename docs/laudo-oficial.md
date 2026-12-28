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
| Outra falha antes de enviar o COMMIT | erro; pode tentar de novo | removido |
| COMMIT sem resposta, e a conferência acha o laudo | sucesso, com o laudo emitido | fica |
| COMMIT sem resposta, e a conferência prova que não gravou | `LAUDO_GENERATION_FAILED` | fica |
| COMMIT sem resposta, e não foi possível conferir | 503 `LAUDO_OUTCOME_UNKNOWN`: recarregue a vistoria antes de repetir | fica |

A conferência espera 250 ms, 1 s e 3 s. Repetir nunca duplica: a vistoria concluída recusa nova emissão.

**Conciliação** (`photo-maintenance`, a cada 30 min; **nunca apaga arquivo**):

- Pendências com mais de 30 min viram `confirmed`, `discarded` ou `orphaned`. A emissão ainda em andamento mantém a linha
  bloqueada e não é tocada.
- O PDF de cada laudo é conferido por tamanho e SHA-256 na primeira vez e a cada 30 dias: `ok`, `missing` ou `corrupt`, em `file_status`.
- Armazenamento fora do ar não prova nada: a linha não muda, e a nova tentativa espera de 15 min a 24 h.

**Recuperação.** O código de saída é 2 enquanto houver laudo sem o PDF íntegro. Como superusuário:

```sql
SELECT tenant_id, id, inspection_id, object_key, state, file_status, last_failure
  FROM vistoria.inspection_laudo_emissions WHERE state = 'orphaned' OR file_status IN ('missing', 'corrupt');
```

- `missing` ou `corrupt`: restaure **o arquivo original** do backup na mesma chave. A execução seguinte volta a marcar `ok`. Não
  gere outro PDF: ele não teria o SHA-256 registrado.
- `orphaned`: não há laudo, e ninguém recebeu esse PDF como oficial. Pode ficar guardado; remover é decisão manual.

Testes: `tests/server/laudo-emission.integration.test.ts` (COMMIT e resposta perdidos de verdade, por um proxy TCP) e a homologação
da stack (`docs/backend-production-infra.md`), que mata a API e o banco no meio da emissão.
