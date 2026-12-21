# Persistência das fotos da vistoria

Regra: **a foto é gravada no aparelho antes de qualquer outra coisa, e nenhuma falha a apaga.**

## Fluxo

```
câmera → IndexedDB (gravação confirmada) → compressão → arquivos → registro → confirmada → limpeza após 24 h
```

| Peça | Papel |
|---|---|
| `draft/lib/photo-outbox.ts` | Captura, envio, repetição e remoção. Não conhece provedor: recebe um `PhotoBackend` |
| `draft/lib/offline-store.ts` | IndexedDB por conta (e empresa, no Torres). Mesmo banco e versão de antes, com campos novos opcionais |
| `draft/lib/sync-queue.ts` | `photoBackendFor`: único ponto que liga a caixa de saída ao Supabase |
| `draft/lib/local-photos.ts` | Lista única (servidor + aparelho), estados, avisos e bloqueio do laudo |
| `hooks/use-photos.ts` | Liga tudo ao React |

- **Sem duplicar:** o UUID criado na captura é o `id` da linha e o começo do nome do arquivo, seguido do tamanho do
  WebP (`{uuid}-{bytes}.webp`): uma repetição que comprima diferente não reaproveita um arquivo que não é o dela. Repetir um envio reencontra
  o que já chegou (409 no arquivo, `23505` no registro). Por isso um envio com UUID **não desfaz** arquivos ao
  falhar: o erro pode ser só a resposta perdida de um registro já gravado.
- **Repetição:** ao abrir o aplicativo, quando a rede volta, ao voltar para a aba e a cada 30 s, com espera
  crescente por foto (30 s até 15 min). "Enviar agora" ignora a espera.
- **Remoção:** foto nunca enviada sai na hora. Se algum envio começou, ela some da tela e fica marcada até sair
  também do servidor.
- **Limpeza:** só fotos confirmadas, 24 h depois. Exceção: sem espaço para uma foto nova, as cópias já
  confirmadas saem antes. Pendente nunca sai sozinha.
- **Prazos por etapa:** preparo da imagem 90 s, envio 2 min e 5 min para o conjunto. Vencido um deles, a vez passa à
  próxima foto; a que parou fica com o original e é repetida. Remover a foto cancela o preparo na hora.
- **Resposta perdida:** antes de repetir, o aplicativo consulta o servidor pelo UUID. Só vale como confirmada com o
  registro **desta** vistoria e empresa **e** o arquivo dele, com `metadata.size` do Storage igual ao `file_size` do
  registro. Tamanho ausente, nulo, zero ou diferente não confirma. O tamanho é o do WebP enviado: o servidor nunca
  recebe o original, então não há como compará-lo. A conferência também roda ao abrir a vistoria, ao
  excluí-la e ao sair. Sem resposta, a foto continua pendente.
- **Gravação lenta:** quem decide é o resultado do disco, não o tempo. Passados 10 s a tela avisa que ainda está
  gravando; a foto só é dada como salva, ou como não protegida, quando o disco responde. Ela aparece na hora, a partir
  da memória, porque uma leitura só responderia depois da gravação.
- **Leitura do aparelho** tem três resultados: respondeu, está demorando (`waiting`) ou falhou (`failed`). Só a falha,
  e só quando nenhuma foto está apenas na memória, orienta a recarregar a página.
- **Rascunho em andamento:** "Iniciar nova vistoria" mantém o rascunho anterior, que fica na lista. "Excluir rascunho"
  mostra quantas fotos serão apagadas e exige confirmação; se a lista mudar depois de mostrada, nada é apagado.
- **"Fotos no aparelho"** (topo da tela): todas as fotos da conta e da empresa atuais neste aparelho, sem consultar o
  servidor. Permite salvar o arquivo original, reenviar e remover (com confirmação), mesmo que a vistoria tenha
  sumido ou sido concluída.
- **Laudo:** a emissão é recusada com foto pendente neste aparelho, porque o servidor não aceita fotos depois
  dela (`prevent_completed_photos_tamper`).
- **Vistoria com foto pendente** não pode ser excluída neste aparelho.
- **Rascunho vencido com qualquer foto** (pendente, em envio, confirmada ou em remoção) nunca é excluído pela limpeza
  automática. Só saem os que não têm nenhuma, um a um; na dúvida, ficam.
- **Sair da conta** continua apagando a fila, depois do aviso (`frontend-local-data-logout.md`).

## Fila antiga em quarentena: proposta de recuperação (não implementada)

Banco `torres-vistoria-offline` (sem sufixo de conta), usado até a separação por conta (16/12/2026).

**O que pode haver lá:** só fotos cujo envio falhou com `navigator.onLine === false`. As demais perdas da época
nunca chegaram ao disco. Cada registro tem arquivo original, `tenantId`, `inspectionId`, `uploadedBy`, categoria,
data e localização. **Não** tem os dados da avaria nem o método do teste de pintura.

**Identificação:** `uploadedBy` e `tenantId` são os da sessão que capturou, mas são só o que o aparelho diz.
Aceitar apenas se:

1. `uploadedBy` é a conta autenticada e `tenantId` é a empresa dela, confirmados pelo servidor;
2. a vistoria existe, é dessa empresa e a conta tem acesso (consulta com RLS);
3. o usuário vê a foto e confirma. Sem `uploadedBy`, ou qualquer divergência: continua em quarentena.

**Sem sobrescrever, duplicar ou apagar:**

- Abrir o banco antigo só para leitura, e apenas se ele já existir (`indexedDB.databases()`).
- **Copiar** para a fila da conta com UUID derivado do id antigo: repetir a recuperação não cria outra cópia.
- O original fica na quarentena até o servidor confirmar e o usuário autorizar o descarte.
- Risco residual: uma foto cuja resposta se perdeu pode já estar no servidor com outro nome. Nada no registro
  prova isso, então a tela deve mostrar as fotos que a vistoria já tem naquela categoria.
- Vistoria já apagada ou concluída: não há como enviar. Oferecer salvar o arquivo.

## Recuperação e LGPD

- A lista só mostra fotos do banco da conta autenticada, filtradas por conta e empresa. Outra conta no mesmo aparelho
  não as vê nem as exporta, e sem sessão nada é aberto.
- **Conta original inacessível** (senha perdida, usuário desativado): as fotos ficam no aparelho e não são exibidas a
  ninguém. O caminho é recuperar ou reativar **aquela** conta com o administrador e entrar **no mesmo aparelho e
  navegador**. Não limpar os dados do navegador nem desinstalar o aplicativo antes disso. Não há, de propósito,
  exportação por outra conta: ela entregaria placas, documentos e localização a quem não é o responsável.
- **O arquivo exportado sai do controle do aplicativo.** Fica em Downloads ou no destino escolhido, pode ir para a
  nuvem pessoal e **não** é apagado no logout. O original pode conter EXIF com localização, que a versão enviada ao
  servidor não tem. Orientar o vistoriador a apagá-lo depois de usar.
- O navegador não confirma onde o arquivo foi salvo. Por isso exportar nunca remove a foto do aplicativo.

## Expiração de 24 h: o que falta no servidor (não implementado)

Quem destruía os arquivos era o **aplicativo**: ao abrir, apagava do Storage as fotos dos rascunhos vencidos e só então
chamava `cleanup_expired_inspection_drafts`. No banco, o `DELETE` dela vira exclusão lógica (gatilho
`soft_delete_row`): vistoria e registros das fotos continuam lá, marcados, mas somem para o usuário. O aplicativo não
faz mais nenhuma das duas coisas.

**Continua desprotegido:**

- aparelho com a versão **antiga** ainda aberta ou em cache: apaga arquivos e chama a rotina, para tudo o que enxerga
  (um administrador enxerga a empresa inteira);
- a rotina continua disponível a qualquer usuário autenticado e não distingue rascunhos com fotos;
- o prazo conta da **criação**, e editar não o renova: o rascunho vencido deixa de ser oferecido em "continuar".

**Plano, com migration revisada:**

1. A rotina ignora rascunhos com foto registrada ou atividade recente, ou perde a permissão de execução pelo cliente.
2. A política de remoção do Storage recusa arquivos de fotos com registro ativo em vistoria não excluída pelo dono. É o
   que protege contra versões antigas.
3. O prazo se renova com a atividade, e vencer passa a arquivar, com restauração pela conta dona, para um envio
   atrasado encontrar a vistoria.

Testes necessários: rascunho vencido com fotos; com atividade recente; limpeza por administrador e por outro
vistoriador; envio atrasado após vencer; cliente antigo tentando apagar arquivos; isolamento entre empresas.
