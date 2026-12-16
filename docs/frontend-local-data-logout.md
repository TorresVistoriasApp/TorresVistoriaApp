# Dados locais e fim da sessão (modo Supabase)

Rascunhos, vistorias pendentes e a fila de fotos ficam no navegador (IndexedDB), com ponteiros no
`localStorage`. Este documento define o que acontece com eles quando a sessão acaba.

## Política

| Como a sessão acaba | Memória (consultas, URLs assinadas) | Dados no aparelho |
|---|---|---|
| Sair, em qualquer tela ou aba; exclusão da própria conta | apagada | **apagados**, só os da conta que saiu |
| Expirada ou revogada | apagada | **mantidos** para a mesma conta |
| Login de outra conta | apagada antes de a nova aparecer | os da anterior ficam, inacessíveis para a nova |
| Sair com a sessão já expirada ou revogada | apagada | **apagados**, com o aviso de que a sessão já havia acabado |
| Servidor não confirmou a saída (sem rede) | intacta | intactos; a sessão continua e o usuário é avisado |

- **Por que manter na expiração:** o vistoriador não pediu para sair e pode ter fotos ainda não enviadas. O
  aplicativo não consegue distinguir expiração de revogação: o Supabase informa as duas da mesma forma.
- **Trabalho não enviado:** antes de sair, o aplicativo pergunta. O usuário pode continuar conectado, para
  enviar, ou sair e apagar. A exclusão da conta não pergunta.
- **Sem conseguir verificar** (erro ou 5 s sem resposta do IndexedDB): a saída não acontece e nada é apagado. O
  usuário pode tentar de novo. "Não sei" nunca vale como "não há nada pendente".
- **Falha ao apagar** (ou 15 s sem resposta do IndexedDB): a interface inteira fica bloqueada, inclusive o login,
  até uma nova tentativa concluir. Recarregar a página ou reiniciar o navegador refaz a limpeza.

## Registro da saída

O bloqueio precisa sobreviver a recarregar a página, então a saída é registrada no aparelho
(`src/core/auth/session-exit-marks.ts`) em **duas cópias**, com cotas e falhas independentes: uma chave do
`localStorage` por conta e o banco IndexedDB `torres-session-exit`.

1. **Pedido**, gravado antes de falar com o servidor. Se nenhuma cópia gravar, a saída não começa e o usuário é
   avisado: continua conectado e nada é apagado.
2. **Confirmação**, quando a sessão acaba. Vale até a limpeza concluir.
3. **Retirada**, só depois da limpeza e das duas cópias. Uma cópia esquecida refaria a limpeza sobre dados novos.

- Página fechada no meio, agora ou dias atrás: ao reabrir, a saída é retomada e a conta não é mostrada. Se o servidor
  não confirmar, vale a regra da saída comum: nada é apagado e a sessão continua.
- Se a conta continua em uso em outra aba, o pedido abandonado é retirado depois de 2 minutos. Aplicá-lo mais tarde
  apagaria o trabalho feito depois dele.
- Concluída a limpeza, a sessão entra na lista de encerradas. O supabase-js regrava o token ao fim de uma troca de
  senha, sem conferir se outra aba saiu; uma sessão dessa lista nunca volta a ser publicada.
- Valor corrompido vale como confirmado: a conta está na chave, não no valor.
- Se uma cópia não puder ser lida e houver sessão, o estado é `unverified`: tela de bloqueio, sem mostrar a conta.
  Sem sessão, as páginas públicas e o login continuam abrindo. **Consequência:** quem bloqueia o armazenamento do
  site no navegador não consegue usar a área logada.

## Várias abas

A referência é o que está gravado no navegador, igual para todas as abas. Os avisos entre abas só adiantam a
atualização da tela: podem atrasar, repetir ou não chegar. Toda gravação e todo envio passam por estas barreiras:

| Barreira | Onde | O que impede |
|---|---|---|
| Sessão guardada | `StorageContext.isCurrent()` lê a sessão do `localStorage` a cada uso | aba que não soube do logout ou da troca |
| Sessões encerradas | `offline-store.ts`, na mesma transação que grava | gravação simultânea ao logout, ou `localStorage` desatualizado na aba |
| Token de cada requisição | `session-bound-fetch.ts`, último ponto antes da rede | qualquer envio com a sessão de outra conta |

- A sessão é identificada pelo `session_id` do JWT: muda a cada login e não muda ao renovar o token.
- A limpeza apaga os dados e registra a sessão como encerrada numa transação só. O IndexedDB enfileira as transações
  de todas as abas, então uma gravação concorrente é apagada pela limpeza ou recusada. O registro também impede que
  uma limpeza repetida apague o que a conta gravou num login novo.
- Não conseguir confirmar (armazenamento ilegível, banco travado) recusa a gravação e o envio.
- Ao voltar (foco, rede, aba retomada), a sessão é conferida de novo (`supabase-session-sync.ts`). Aviso que contradiz
  a sessão guardada é descartado.
- Sem rede, um token vencido não impede gravar: só importa se a sessão guardada ainda é a mesma.

## Operações de um passo

Formulários não conferem a sessão por conta própria. O supabase-js lê o token no envio, e o servidor valida esse
token, mas não sabe qual conta estava na tela. `sessionBoundFetch` compara os dois e recusa a requisição se forem
diferentes. Depois de enviada, a requisição segue com o token com que saiu: trocar de conta não muda o dono.

- Vale também para as rotas de autenticação que agem sobre a conta: trocar senha, fatores e sair.
- O supabase-js repete sozinho as leituras que falham por rede e relê o token a cada vez. `bindQueriesToSession`
  prende cada consulta à sessão em que foi criada. Depende de um detalhe interno da biblioteca: se uma atualização o
  mudar, `supabase-session-long-operations.test.ts` falha.

## Operações de várias etapas

Se a própria aba passa de A para B, a etapa seguinte sairia com o token de B, coerente com a tela e com o dono errado.
A conferência do token não percebe. Por isso, toda função com mais de uma requisição (ou com trabalho demorado antes
da primeira, como comprimir imagem) prende-se à sessão:

```ts
const sameSession = captureSession(); // antes do primeiro await
await etapa1();
sameSession(); // antes de cada etapa, gravação ou download; lança StaleOperationError
await etapa2();
```

Ao criar uma, acrescente-a à lista de `tests/unit/infra/supabase-session-long-operations.test.ts`: o teste troca a
conta depois de cada resposta e exige que nada mais saia. Cache em memória com dados da sessão, fora do React Query,
deve ser registrado com `registerSessionMemory`.

A etapa já concluída não é desfeita: uma vistoria pode ficar sem checklist (ele é completado ao abrir) e um arquivo
enviado pode ficar sem registro. Desfazer exigiria agir com a sessão de outra conta.

Uma resposta atrasada não pode escrever no estado da sessão nova. Quem grava no cache de consultas ao responder
(`setQueryData`) deve conferir `storageContext.isCurrent()` antes.

## Operações presas à conta de origem

Toda operação que lê, grava ou envia dados locais captura um `StorageContext` no início
(`src/shared/lib/session-storage.ts`), com o provedor e a conta, e o carrega até o fim.

- Os nomes do banco e das chaves saem do contexto: uma resposta atrasada de A nunca alcança o espaço de B.
- O contexto é invalidado quando a sessão muda, mesmo que a mesma conta entre de novo. A partir daí, ler e gravar
  lançam `StaleOperationError`, e a fila para no item atual. O que faltou fica na fila da conta de origem.
- Em operações de vários passos, `assertSender` confere antes de cada um se o token ainda é o da sessão de origem.
- Exceção: retirar da fila o item que acabou de ser enviado vale depois do fim da sessão, só no espaço da conta de
  origem. Sem isso ele seria enviado de novo.

Em componente, use `useStorageContext()`. Em serviço, chame `currentStorageContext()` antes do primeiro `await`,
nunca depois.

## Onde está

- `src/core/auth/supabase/supabase-session-gate.ts`: porta por onde passa toda mudança de sessão. Sem React.
- `src/core/auth/finalize-session.ts`: instância única e `finalizeSession(remote)`. **Todo serviço de logout passa
  por ela**; chamar `auth.signOut()` direto só serve para recusar um login recém-feito.
- `src/shared/lib/session-storage.ts`: espaço de armazenamento por conta.
- `src/modules/torres-vistoria/draft/register-session-data.ts`: registro da limpeza, feito em
  `src/app/bootstrap.tsx`. Nunca registre num componente: o fim da sessão o desmonta antes de a limpeza rodar.

O modo Torres usa o mesmo `StorageContext`, com a empresa no nome, e controlador próprio (`docs/frontend-torres-api.md`).
Criptografia em repouso: avaliação em `docs/local-data-encryption-evaluation.md` e especificação, só para o modo Torres,
em `docs/local-data-encryption-spec.md`.

## Quarentena dos dados sem dono

Antes da separação por conta havia um espaço único: o banco `torres-vistoria-offline` e as chaves
`torres:active-draft-id` e `torres_active_draft_service_id`, sem o sufixo da conta
(`QUARANTINED_LEGACY_STORAGE`, em `draft/lib/constants.ts`).

- Nenhuma conta os lê, envia, altera ou apaga, qualquer que seja a forma de entrar: sessão já aberta, link de
  e-mail ou login. O aplicativo não tem caminho de código que produza esses nomes.
- Eles ficam no aparelho até uma decisão sobre recuperação e descarte. Não há descarte automático.
- **Consequência:** quem tinha trabalho não enviado no momento da atualização deixa de vê-lo no aplicativo.

**Recuperação futura (não implementada).** Só com confirmação do servidor, nunca por "é quem está logado":

1. Fotos: candidatas apenas se `uploadedBy` for a conta autenticada e `tenantId` for a empresa dela.
2. Vistorias e rascunhos: o registro só tem o id da vistoria. Consultar o servidor e exigir que o responsável
   por ela seja a conta autenticada.
3. Mostrar o que foi encontrado e copiar só com a confirmação do usuário. Nunca sobrescrever versão mais nova.
4. O que não puder ser confirmado continua em quarentena.

Testes: `supabase-logout.test.ts` e `supabase-session-tabs.test.ts` (`tests/unit/core/auth/`);
`supabase-session-bound-fetch.test.ts` e `supabase-session-long-operations.test.ts` (`tests/unit/infra/`).
