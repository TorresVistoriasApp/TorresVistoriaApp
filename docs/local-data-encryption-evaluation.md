# Criptografia dos dados locais (R2): avaliação

Nada aqui está implementado. O documento compara alternativas para decidir. O suporte dos navegadores citado deve ser
conferido nos aparelhos reais dos vistoriadores antes da decisão.

## O que protege e o que não protege

| Ameaça | Criptografia no navegador resolve? |
|---|---|
| Aparelho perdido, com a sessão encerrada | Sim, se a chave não estiver no aparelho |
| Aparelho perdido, desbloqueado e com a sessão aberta | Não. Só revogar a sessão e bloquear o aparelho |
| Outra pessoa no mesmo usuário do sistema | Sim, com a sessão encerrada |
| Script malicioso na página (XSS) | Não. Ele usa a chave como o aplicativo usa |
| Programa malicioso no aparelho | Não |

A criptografia de disco do sistema (BitLocker, FileVault, Android e iOS) já cobre o aparelho desligado ou bloqueado. É a
medida mais barata e deveria ser exigida de qualquer forma.

## Onde guardar a chave

| Alternativa | Protege em repouso | Abre sem internet | Recuperação | Risco de perda |
|---|---|---|---|---|
| A. Chave não exportável no IndexedDB | Pouco: a chave fica no mesmo perfil de navegador que os dados | Sim | Nenhuma | Médio: limpar o site perde a chave |
| B. Chave do servidor, só em memória | Sim, com a sessão encerrada | **Não**, depois de recarregar | O servidor entrega de novo | Baixo |
| C. Chave derivada de senha ou PIN | Depende do segredo: PIN curto cai por força bruta fora do aparelho | Sim | Nenhuma sozinha | Alto: esqueceu, perdeu |
| D. Passkey (extensão PRF do WebAuthn) | Sim, presa ao hardware | Sim | Nenhuma sozinha | Médio: suporte desigual |
| E. Envelope: chave de dados aleatória, protegida por B e, opcionalmente, por D ou C | Sim | Só com a opção | Pelo servidor | Baixo |

**Recomendação: E, começando só com a proteção do servidor (B).** D entra depois, se abrir sem internet for necessário.
C só como último recurso.

## Como ficaria

- **Cifra:** AES-GCM 256 pela Web Crypto, sem dependência nova. Um IV aleatório por gravação, nunca reutilizado.
  Provedor, conta, empresa, tipo e id do registro entram como dados autenticados: um registro copiado para outro espaço
  não abre.
- **Chave:** uma por conta e empresa, entregue pela API só com sessão válida e mantida apenas em memória.
- **Servidor:** decidido o envelope com KMS/HSM: chave de dados aleatória, guardada só protegida. Exige uma tabela e,
  portanto, migration. Derivar de um segredo mestre dispensaria a tabela, mas poria o segredo na aplicação.
- **Rotação:** cada registro guarda a versão da chave. O servidor entrega a atual e as anteriores ainda em uso, e o
  registro é regravado com a nova quando for alterado.
- **Logout:** continua apagando os dados e, além disso, esquece a chave.
- **Várias abas:** cada aba pede a chave ao servidor. Não deve ser enviada por `BroadcastChannel` nem gravada. Criação e
  rotação ficam sob `navigator.locks`.
- **Perda de dados:** falha ao abrir um registro nunca pode apagá-lo. Ele fica guardado, e o usuário é avisado.

## Por tipo de dado

| Dado | Avaliação |
|---|---|
| Rascunhos | Cifrar o registro inteiro. O id da vistoria fica legível, porque é a chave de busca |
| Fotos | Cifrar o arquivo e os metadados (GPS e categoria). Custa memória: o arquivo inteiro passa pela cifra |
| Dados pessoais e documentos | Estão dentro dos rascunhos; o mesmo tratamento |
| Token do Supabase | **Não adianta cifrar:** ele é lido antes de haver chave. A solução é o cookie `HttpOnly` do modo Torres |
| Identificadores de sessão | Não são segredos. Não precisam |
| Quarentena | **Não cifrar.** Não há dono conhecido, logo não há chave certa, e mexer nela arrisca o que se quer preservar. Primeiro decidir recuperação e descarte |

## Decisões

1. Abrir rascunhos sem internet depois de fechar o navegador: **não**, na primeira versão. Fica a alternativa B, detalhada
   em `docs/local-data-encryption-spec.md`.
2. Trabalho não enviado: 90 dias desde a última atividade, com aviso a partir do 75º. Nunca apagado sem confirmação.
3. Pendente: criptografia de disco será exigida nos aparelhos?

XSS continua sendo o maior risco com a sessão aberta. A política de conteúdo (CSP) e a revisão de dependências reduzem
mais risco nesse ponto do que a criptografia.
