# Decisões de autenticação do backend próprio (P1.4.0)

Registro das decisões arquiteturais aprovadas antes de implementar login,
logout e sessão atual na API própria (`server/`), com a verificação de
compatibilidade contra o código e as migrations existentes (HEAD `2567ea4`).

Situação de partida (diagnóstico P1.4): o backend já tem sessões opacas,
cookie, CSRF, rotação e revogação, `loadPrincipal`, papéis, `TenantScope`,
troca de empresa e rate limit, mas nenhuma rota de login, logout ou sessão
atual. O frontend autentica só pelo Supabase.

Legenda de compatibilidade: **Compatível** · **Compatível com ajuste**
(exige código ou migration em etapa futura, sem contradizer nada) ·
**Pendente de confirmação** (ponto ambíguo; há uma alternativa recomendada).

---

## D1. Transição Supabase → API própria

**Decisão.**
- O Supabase continua funcionando durante o desenvolvimento.
- A API própria é validada em ambiente separado antes do corte.
- A ativação é controlada por configuração.
- Não pode haver duas sessões independentes e simultâneas para a mesma
  identidade durante a operação normal.
- O procedimento de migração e de volta (rollback) precisa estar planejado.

**Compatibilidade.**
- Compatível: o banco próprio é separado do Supabase, e o frontend ainda não
  chama `/api/v1`. Nada no código atual força o corte.
- Compatível: `iam.accounts.id` e `tenancy.tenants.id` não têm valor padrão e
  preservam `auth.users.id` e `public.companies.id` na importação. As contas
  importadas continuam reconhecíveis nos dois lados.
- Pendente de confirmação (**C1**): o significado de "duas sessões
  concorrentes".

**Regras derivadas.**
- A chave de ativação vale **por ambiente**, nunca por usuário. Em um mesmo
  ambiente, todos os usuários usam a mesma pilha de autenticação, Supabase ou
  API própria.
- No frontend, a chave é de build (variável `VITE_*`): trocar de pilha exige
  publicar uma nova versão do frontend.
- No corte:
  - o frontend encerra localmente a sessão do Supabase;
  - as sessões do Supabase são revogadas;
  - só depois disso a API própria passa a ser a única pilha aceita.
- Na volta para o Supabase:
  - todas as sessões da API própria são revogadas (motivo `admin`) antes de
    reativar o Supabase;
  - **alterações feitas só no banco próprio não voltam sozinhas ao Supabase**
    (senha trocada, conta criada, vínculo alterado). O plano de volta precisa
    dizer o que acontece com elas.

---

## D2. MFA

**Decisão.**
- `PLATFORM_ADMIN` não autentica em produção enquanto o MFA não estiver
  implementado e validado.
- Nenhum bypass temporário.
- Usuários comuns podem entrar só com senha, conforme as políticas de
  segurança.

**Compatibilidade.**
- Compatível: `iam.sessions.mfa_verified_at` já existe e é preservado na
  rotação. Não há tabela de fatores; ela será criada na etapa de MFA.
- Compatível: uma conta que é administradora ativa da plataforma **não**
  consegue entrar como membro de empresa:
  - `decidePrincipal` recusa com `identity_conflict` ou `principal_type_mismatch`;
  - `LIST_SELECTABLE_TENANTS_SQL` exclui administradores ativos.

  Bloquear o administrador, portanto, não abre um caminho alternativo pelo
  vínculo com empresa.
- Compatível com ajuste: hoje `decidePrincipal` aceita uma sessão
  `PLATFORM_ADMIN` sem olhar `mfa_verified_at`. Bloquear só na rota de login
  não basta, porque uma sessão criada por script ou importação passaria. A
  recusa precisa existir **também** no carregamento do principal (P1.4.1).
- Pendente de confirmação (**C2**): como a API reconhece "produção".
- Pendente de confirmação (**C5**): usuários que já usam MFA no Supabase.

**Regras derivadas.**
- A regra depende só de `NODE_ENV=production` (`config.env`). Não existe
  variável para desligá-la: uma variável assim seria exatamente o bypass
  proibido.
- Em produção, `PLATFORM_ADMIN` sem `mfa_verified_at` é recusado:
  - no login, nenhuma sessão é criada;
  - no carregamento do principal, a sessão não vale como identidade.

**Atualização:** o MFA próprio existe, e o primeiro fator é cadastrado sem sessão, com a senha da conta e uma
autorização de bootstrap (`docs/backend-mfa.md`, "Primeiro acesso com autorização de bootstrap"). A regra não mudou: só o
login com o autenticador cria a sessão.

---

## D3. Senhas bcrypt legadas

**Decisão.**
- Os usuários importados não precisam redefinir a senha.
- Na etapa de importação, a verificação de bcrypt é feita com uma dependência
  mantida e auditada.
- Depois de um login bem-sucedido, o hash migra para Argon2id.
- A dependência não é instalada agora.

**Compatibilidade.**
- Compatível: o CHECK `accounts_password_algo_check` já aceita `bcrypt`, e o
  limite de tamanho do hash (20 a 512) comporta os hashes `$2a$`/`$2b$`.
- Compatível: `createPasswordHasher` aceita um `LegacyPasswordVerifier`
  injetado e trata bcrypt sem verificador como **falha segura**, sem exceção
  nem erro 500. `rehashPasswordIfNeeded` já existe e tem teste de integração.
- Sem contradição: até a importação, nenhuma conta tem bcrypt, porque o banco
  próprio nasce vazio.

**Regras derivadas.**
- Na P1.4.1, uma conta com `password_algo = 'bcrypt'` recebe a mesma resposta
  genérica de credencial inválida. O log registra só o código do motivo.
- Pontos para a etapa de importação:
  - o bcrypt ignora o que passa de 72 bytes da senha;
  - variantes de prefixo;
  - de onde vêm os hashes do Supabase;
  - a volta ao Supabase: o hash original continua lá, mas uma senha trocada
    no banco próprio não volta.

---

## D4. Dados da empresa

**Decisão.**
- A empresa (tenant) passa a ter nome de exibição e os dados mínimos de
  identificação.
- Nenhum campo entra sem necessidade demonstrada.

**Compatibilidade.**
- Pendente de confirmação (**C7**): `tenancy.tenants` hoje tem só `id`,
  `status` e datas. O comentário do esquema diz: "Só identidade e status;
  dados cadastrais ficam fora deste esquema."
- Não é necessário na P1.4.1: o login e a sessão atual devolvem apenas
  identificadores. O nome passa a ser necessário na tela de seleção de
  empresa (P1.4.3).

---

## D5. Dados do usuário

**Decisão.**
- `iam.accounts` continua separado dos dados pessoais.
- Uma entidade de perfil para o nome de exibição será avaliada.
- Nenhum dado pessoal desnecessário é guardado.

**Compatibilidade.**
- Compatível: `iam.accounts` guarda só o e-mail de login, e
  `tests/server/migrations.integration.test.ts` proíbe colunas como `name`,
  `cpf`, `role` e `tenant_id` nela.
- Uma tabela separada (por exemplo `iam.account_profiles`, com `account_id`
  como chave e `display_name`) respeita essa regra.
- Não é necessário na P1.4.1. A sessão atual não devolve nome nem e-mail.

---

## D6. Administradores da plataforma

**Decisão.**
- Não há cadastro público de `PLATFORM_ADMIN`.
- O provisionamento é feito por um procedimento controlado e auditável.

**Compatibilidade.**
- Compatível: não há endpoint de promoção. `iam.platform_admins` registra
  `granted_by`, onde NULL significa "fora da aplicação", e um CHECK impede a
  autoconcessão.
- Compatível com ajuste (**C9**): ainda não existe uma forma auditável de
  conceder ou revogar.
  - `iam.auth_events` não tem eventos para isso.
  - `platform_admins` não registra quem revogou.

  Uma migration desse tipo é necessária **antes do primeiro administrador em
  produção**. Na prática isso fica depois do MFA (D2) e não afeta a P1.4.1.
- **Atualização:** a migration `add-admin-provisioning-audit` traz os eventos e `revoked_by`, e
  `admin:remote create-platform-admin` concede o primeiro acesso. A revogação ainda não tem comando.

---

## Pontos que exigem esclarecimento

Nenhum deles foi resolvido em silêncio. A alternativa recomendada vale até
uma decisão contrária.

### C1. "Duas sessões concorrentes para a mesma identidade"

**Ambiguidade.** O texto admite duas leituras:
- (a) nunca há uma sessão no Supabase e outra na API própria ao mesmo tempo
  para a mesma pessoa;
- (b) cada conta tem no máximo uma sessão.

O modelo atual permite várias sessões por conta, uma por dispositivo
(`sessions_account_active_idx`, `revokeAllSessions`). A leitura (b) mudaria
esse modelo.

**Recomendado:** (a). A chave por ambiente (D1) já garante isso. Várias
sessões da API própria por conta continuam permitidas.

### C2. O que é "produção" para o bloqueio de `PLATFORM_ADMIN`

**Contexto.** A API conhece só `development`, `test` e `production`. Um
ambiente separado de validação (staging) precisa rodar como `production`,
porque exige cookie `__Host-` e origens HTTPS. Por isso, também bloqueia o
administrador.

**Recomendado:** aceitar o bloqueio no staging. O fluxo do administrador é
validado em `development` e `test` até a etapa de MFA. A alternativa, uma
variável "nível do ambiente" para liberar o staging, funcionaria na prática
como bypass e não é recomendada.

### C3. Auditoria de login recusado por falta de MFA

**Contexto.** `iam.auth_events` não tem coluna de motivo nem evento próprio
para essa recusa.

**Recomendado:**
- gravar `login_failed`, com `account_id` e sem motivo;
- registrar o motivo só no log estruturado (`PLATFORM_ADMIN_MFA_REQUIRED`);
- nenhuma migration na P1.4.1.

**Alternativa**, se o motivo precisar ficar no banco: uma migration aditiva
com a coluna `reason`, restrita a uma lista fechada.

**Observação.** `auth_events_tenant_switch_check` proíbe `tenant_id` em
eventos que não sejam `tenant_switched`. Logo, `login_succeeded` registra o
`session_id`, mas não a empresa escolhida automaticamente. A empresa pode ser
consultada pela sessão.

### C4. Chave dos hashes de IP e e-mail

**Contexto.**
- `iam.auth_attempts.key_hash` e `auth_events.ip_hash` foram projetados como
  HMAC.
- A configuração da API não tem nenhum segredo para isso.
- Um SHA-256 sem chave de e-mails é revertido por dicionário.

**Recomendado:** a P1.4.1 cria um segredo próprio, obrigatório em produção e
com tamanho mínimo validado. Ele é documentado em `server/.env.example` só com
o nome, sem valor.

### C5. Usuários comuns que já têm MFA no Supabase

**Contexto.** Depois do corte, quem tem TOTP ativo no Supabase entraria só com
senha. Isso respeita D2 ("usuários comuns podem usar senha"), mas reduz a
proteção que esses usuários escolheram.

**Recomendado:** a etapa de MFA (P1.4.6) é pré-requisito do **corte**, não da
P1.4.1. A alternativa é aceitar a regressão de forma explícita no plano de
corte.

### C6. Bloqueio de conta

**Contexto.** `iam.accounts` tem `failed_login_count` e `locked_until`.
Bloquear a conta após falhas permite que qualquer pessoa bloqueie a conta de
outra só sabendo o e-mail.

**Recomendado:**
- a P1.4.1 limita tentativas por janela em `iam.auth_attempts`, por e-mail e
  por IP;
- não bloqueia a conta;
- respeita `status` (`locked`/`disabled`) e `locked_until` quando
  preenchidos por um administrador.

### C7. Nome da empresa e o comentário do esquema `tenancy`

**Recomendado:**
- `display_name` como coluna de `tenancy.tenants`: nome de exibição é
  identidade, não dado cadastral;
- a migration atualiza o comentário do esquema;
- CNPJ, endereço e outros dados cadastrais continuam fora, até haver
  necessidade demonstrada.

Etapa: antes da P1.4.3.

### C8. Comentário desatualizado em `iam.sessions.family_id`

**Contexto.** O comentário da coluna diz que reutilizar um token rotacionado
revoga a família inteira. Desde a P1.3.3B.2, a requisição é só recusada, como
explica o cabeçalho da própria migration.

**Recomendado:** corrigir com `COMMENT ON COLUMN` na próxima migration do
esquema `iam`. Esta etapa não cria migrations.

### C9. Concessão auditável de administrador

Ver D6. Recomendado: uma migration aditiva com eventos de concessão e
revogação, e quem revogou, antes do primeiro administrador em produção.

**Atualização:** resolvido pela migration `add-admin-provisioning-audit` (criada, ainda não aplicada).

**Atualização:** o uso da autorização de MFA também é auditado (`mfa_bootstrap_consumed`), por gatilho, na migration
`audit-mfa-bootstrap-consumption` (criada, ainda não aplicada).

---

## P1.4.1 — Escopo e critérios de aceitação

**Objetivo:** login por senha, logout e sessão atual no produto Torres
Vistoria, só no backend.

### Fora do escopo

- Frontend.
- Cadastro, recuperação ou redefinição de senha, verificação de e-mail.
- MFA, convites.
- Nome da empresa e perfil do usuário.
- bcrypt.
- Torres Consulta (`CUSTOMER`) e cadastro de vistoriador (`PENDING_INSPECTOR`).
- Importação do Supabase.
- RLS e papel de banco da API.

### Banco

- Nenhuma migration é esperada: as tabelas e os eventos necessários já
  existem.
- Exceção possível só se a alternativa de C3 for escolhida.

### Rotas

| Rota | Política | Resposta |
|---|---|---|
| `POST /api/v1/vistoria/auth/login` | `public` (com motivo); CSRF obrigatório | 200 com a sessão (sem token) e cookie emitido |
| `POST /api/v1/vistoria/auth/logout` | `requireSession`; CSRF obrigatório | 204 e cookie expirado |
| `GET /api/v1/vistoria/session` | `requireSession` | 200 com o estado da sessão atual |

### Critérios de aceitação

**Entrada e resposta do login**

1. O corpo aceita só `email` e `password`.
   - Campos extras são recusados com 400 (`propertyNames`, como no PUT de
     empresa ativa).
   - Tamanhos máximos são validados.
   - O e-mail é normalizado com `lower(btrim)`, igual ao CHECK do banco.
2. Toda falha de credencial recebe a **mesma** resposta 401
   (`INVALID_CREDENTIALS`, mensagem genérica). Isso vale para:
   - conta inexistente;
   - conta sem senha;
   - senha errada;
   - hash bcrypt;
   - conta `locked`/`disabled` ou com `locked_until` no futuro;
   - conta sem vínculo elegível;
   - conflito de identidade;
   - administrador bloqueado por D2.

   O motivo aparece só no log, como código, sem e-mail, senha ou hash.
3. Tempo equivalente: quando não existe hash Argon2id para verificar, um
   hash Argon2id fictício é verificado. Isso vale para conta inexistente, sem
   senha e bcrypt, porque o hasher devolve `reset_required` sem calcular
   nada. Um teste comprova que cada caminho de falha de credencial faz
   exatamente uma verificação Argon2id, real ou fictícia.

**Tipo de sessão criada**

4. O tipo do principal é decidido pelos dados do banco, nunca pelo cliente:
   - administrador ativo da plataforma → `PLATFORM_ADMIN`. **Em produção,
     recusado** (D2), sem criar sessão;
   - nenhum administrador e exatamente 1 vínculo elegível (vínculo `active`,
     empresa `trial`/`active`) → `TENANT_MEMBER` com essa empresa ativa,
     criada na mesma instrução que a sessão;
   - 2 ou mais vínculos elegíveis → `TENANT_MEMBER` sem empresa ativa e
     `tenantSelectionRequired: true`. A escolha usa as rotas existentes
     `GET /session/tenants` e `PUT /session/active-tenant`;
   - administrador e vínculo ao mesmo tempo → recusado.
5. Uma sessão presente no cookie no momento do login é revogada (`logout`).
   O novo token é sempre gerado pelo servidor.
6. Se `needsRehash`, o hash é atualizado com `rehashPasswordIfNeeded`. Uma
   falha nesse passo não impede o login e é registrada no log.

**Limites e auditoria**

7. Limites por janela em `iam.auth_attempts`:
   - escopos `login_email` e `login_ip`;
   - `key_hash` = HMAC com o segredo de C4;
   - contagem **antes** de verificar a senha;
   - excedido → 429 `RATE_LIMITED` com `Retry-After`, sem verificar a senha.

   Os valores iniciais ficam configuráveis, por exemplo 5 por 15 min por
   e-mail e 20 por 15 min por IP. O limite geral por IP continua antes de
   tudo.
8. Auditoria:
   - `login_succeeded` grava `account_id`, `session_id` e `ip_hash`;
   - `login_failed` grava `account_id` quando a conta existe, e `ip_hash`;
   - `logout` grava `account_id` e `session_id`.

   Nenhum evento guarda e-mail digitado, senha ou token.

**Logout e sessão atual**

9. Logout:
   - revoga a sessão com `logout` e expira o cookie;
   - um token já revogado ou ausente recebe o comportamento atual do plugin
     (401 com o cookie expirado);
   - o logout não revoga as outras sessões da conta.
10. `GET /session` devolve só:
    - `principalType`;
    - `activeTenantId` e `role` (ou `null`);
    - `tenantSelectionRequired`;
    - `mfaVerified` (booleano);
    - `idleExpiresAt`, `absoluteExpiresAt`.

    Não devolve token, hash, `familyId`, e-mail nem identificadores
    internos.

**Recusa de administrador sem MFA**

11. Em produção, `decidePrincipal` (ou `loadPrincipal`) recusa uma sessão
    `PLATFORM_ADMIN` sem `mfa_verified_at`, com um motivo próprio. Isso vale
    também para uma sessão inserida diretamente no banco. Fora de produção, o
    comportamento atual se mantém. Nenhuma variável desliga essa regra.

**Configuração e testes**

12. Configuração:
    - o segredo de C4 é obrigatório em produção e validado no início da
      aplicação;
    - nenhum valor real é escrito no repositório.
13. Testes verdes:
    - unidade (decisão do principal, normalização, respostas genéricas);
    - HTTP com `inject` (CSRF, 400, 401, 429, cookie, esquemas de
      resposta, política das rotas no inventário);
    - integração PostgreSQL em banco temporário, com novo prefixo em
      `TEMP_DATABASE_PREFIXES`;
    - os testes de arquitetura existentes (entrada de tenant vinda do
      cliente, cobertura de rotas) passam **sem novas exceções**;
    - typecheck e lint sem novos erros.
14. Documentação:
    - `docs/backend-rate-limit.md` ganha a camada de login;
    - este documento registra o resultado da P1.4.1.

---

## P1.4.1 — Resultado da implementação

Implementada só no backend, sem migration (o esquema existente comportou
tudo). Código em `server/src/modules/auth/login/` e na regra de MFA de
`server/src/modules/auth/principal/load-principal.ts`.

### Contratos

| Rota | Política | Corpo | Respostas |
|---|---|---|---|
| `POST /api/v1/vistoria/auth/login` | `public`, CSRF obrigatório | `{ email, password }` (nenhum outro campo) | 200 estado da sessão + cookie · 400 `VALIDATION_ERROR` · 401 `INVALID_CREDENTIALS` · 403 CSRF · 429 `RATE_LIMITED` · 503 |
| `POST /api/v1/vistoria/auth/logout` | `public`, CSRF obrigatório | `{}` (nenhum campo) | 204 sempre, com o cookie expirado · 400 · 403 · 503 (cookie presente sem banco) |
| `GET /api/v1/vistoria/session` | `public` | — | 200 `{ authenticated: false }` ou o estado da sessão · 503 |

Estado da sessão (login e sessão atual): `authenticated`, `principalType`,
`activeTenantId`, `role`, `tenantSelectionRequired`, `mfaVerified`,
`idleExpiresAt`, `absoluteExpiresAt`. Todas as respostas levam
`Cache-Control: no-store`.

### Ajustes em relação aos critérios desta página

Decididos na implementação, todos mais restritivos ou exigidos pelo
mecanismo existente:

- **Critério 5, motivo da revogação da sessão anterior.** Usa `rotated`, não
  `logout`, e só quando a sessão do cookie é da **mesma conta** e a nova
  sessão foi criada, na mesma instrução. Com `logout`, uma requisição
  paralela levando o token antigo receberia 401 com o cookie apagado e poderia
  apagar o cookie novo (o problema resolvido na P1.3.3B.2). Com `rotated`, o
  token antigo é só recusado.
- **Critério 9, logout.** É `public`, não `requireSession`, e responde sempre
  204 com o cookie expirado, inclusive sem cookie, com sessão já revogada ou
  com cookie malformado. Isso torna o logout idempotente, como pedido na
  P1.4.1. Só um token bem formado e ativo do produto é revogado e auditado.
- **Corpo do logout é `{}`.** O CSRF existente exige `Content-Type:
  application/json` em todo método mutável, e o Fastify recusa um corpo JSON
  vazio.
- **Sessão atual.** É `public` e responde `{ authenticated: false }` em vez de
  401. Uma sessão válida sem identidade (por exemplo, administrador sem MFA em
  production, ou vínculo suspenso) também responde `authenticated: false`,
  sem apagar o cookie, como o plugin faz.
- **Limites (C4/C6).** Valores iniciais de 10 por e-mail e 50 por IP a cada
  15 min, contando todas as tentativas, inclusive as bem-sucedidas. Os
  identificadores usam HMAC com subchaves HKDF por finalidade (ver
  `docs/backend-rate-limit.md`).
- **Auditoria de IP.** `ip_hash` de `login_succeeded` e `login_failed` usa a
  finalidade `audit_ip`, distinta das chaves de contagem. O `logout` não grava
  IP.

### MFA de `PLATFORM_ADMIN` (D2)

- **Login.** Em production, um administrador ativo com a senha **correta** é
  recusado com o mesmo 401 genérico, sem criar sessão, e `login_failed` é
  gravado. Com a senha errada, a recusa é por senha: a regra de MFA nunca
  revela que a conta é de administrador.
- **Carregamento do principal.** `decidePrincipal` relê `mfa_verified_at` na
  mesma instrução do principal e recusa com `mfa_required` em production.
  Sem política informada, vale a regra mais restritiva.
  `createPrincipalLoader` exige o ambiente.
- Nenhuma variável de ambiente desliga a regra.

### Pendências antes da P1.4.2

- Executar `tests/server/login.integration.test.ts` contra o PostgreSQL local
  com a credencial de teste. A suíte não foi executada nesta etapa porque a
  variável de ambiente não estava disponível.
- Limpeza periódica de `iam.auth_attempts` expirados: comando `auth-cleanup` criado; falta agendar.
- Medir o tempo de resposta das falhas no ambiente real. A equivalência de
  tempo é garantida pela estrutura (uma verificação Argon2id por tentativa),
  não por medição.
- Contrato para o frontend (P1.4.2):
  - enviar `Origin`, `X-Torres-Request: 1` e `Content-Type:
    application/json` em login e logout;
  - corpo `{}` no logout;
  - tratar 401 `INVALID_CREDENTIALS`, 429 com `Retry-After` e 503.
- Os itens C7 e C8 continuam pendentes para as etapas indicadas.

---

## P1.4.2.1 — C7 e C8 resolvidos

Migration `20261206120000000_add-tenant-display-name`. Aditiva, transacional,
reversível; nenhuma migration histórica foi editada.

**Tabela.** A decisão C7 e o pedido da P1.4.2.1 citam `iam.tenants`, mas essa
tabela não existe. A empresa é `tenancy.tenants`, criada em
`create-tenancy-memberships-platform-admins`, e é nela que a coluna foi
adicionada.

### C7 — `tenancy.tenants.display_name`

- **Tipo:** `text`, nulável, sem `DEFAULT`.
- **Empresas existentes:** ficam com `NULL`. Não se inventa nome.
- **Restrição** `tenants_display_name_check`, quando preenchido:
  - sem espaços nas pontas;
  - sem caracteres de controle;
  - de 1 a 200 caracteres. O limite de 200 é o mesmo do frontend legado.
- **Comentários:** o esquema `tenancy` passa a descrever "identidade, status
  e nome de exibição". CNPJ, razão social, endereço e contatos continuam fora.
- **Down:** é interrompido se alguma empresa tiver nome gravado, para não
  apagar dados.

### C8 — comentário de `iam.sessions.family_id`

Corrigido com `COMMENT ON COLUMN` na mesma migration. Agora diz que
apresentar um token substituído **não** revoga a família. O Down restaura o
texto original.

### Pendências

- **Importação do Supabase.** `public.companies.trade_name` não tem limite no
  banco legado. A importação precisa:
  - aparar espaços;
  - tratar valores acima de 200 caracteres ou com quebras de linha, que a
    restrição recusa (relatar, não truncar em silêncio);
  - mapear `trade_name` → `display_name`.
- **Nome obrigatório.** Torná-lo obrigatório (`NOT NULL`) só depois que todas
  as empresas tiverem nome. Decisão futura, numa migration própria.
- **API.** Nenhuma rota devolve o nome ainda. A exposição em
  `GET /session/tenants` é da P1.4.3 ou de uma etapa de API combinada antes
  dela.

---

## P1.4.3.0 — Escopo do modo Torres e MFA de contas privilegiadas

Decisões aprovadas antes da integração da autenticação Torres ao frontend,
com base na auditoria da P1.4.3. As seções anteriores continuam valendo, salvo
o esclarecimento de D2 registrado em B2.

### Contexto

A auditoria da P1.4.3 mostrou dois bloqueios:

- **Dados de negócio presos ao Supabase.** Empresas, configurações,
  permissões, vistorias, laudos, Storage e Edge Functions são lidos pelo
  cliente Supabase (37 arquivos do frontend). Eles são protegidos por RLS
  (136 políticas e 141 usos de `auth.uid()`), que depende da sessão do
  Supabase Auth. Sem essa sessão, essas telas param de funcionar.
- **MFA do SUPER_ADMIN.** O frontend atual exige MFA (TOTP) também do
  `SUPER_ADMIN` da empresa, e não só do administrador da plataforma
  (`isPrivilegedAccount` e `RequirePrivilegedMfa`).

### B1 — Escopo do modo Torres

**Decisão.** O modo de autenticação Torres será usado exclusivamente em
ambiente isolado de validação até que os dados de negócio sejam migrados para
a Torres API.

Regras:

1. O produto atual continua usando o Supabase enquanto a migração dos dados de
   negócio não for concluída.
2. O modo Torres não monta os providers de autenticação do Supabase.
3. Não pode haver duas autoridades de autenticação simultâneas para a mesma
   sessão (reforça D1 e C1).
4. O modo Torres tem uma área restrita às funcionalidades efetivamente
   disponíveis na Torres API.
5. Nenhuma tela do modo Torres pode depender de consultas às tabelas de
   negócio do Supabase.
6. O build de produção recusa a ativação do modo Torres enquanto o corte
   definitivo não for formalmente autorizado.
7. A migração dos dados de negócio é uma etapa independente, com testes
   próprios de segurança e de isolamento por tenant.
8. O funcionamento atual do produto não pode ser interrompido por esta etapa.

**Revisão (P1.5.3, 2026-12-15).** A regra 4 foi revista: o modo Torres pode usar
o roteador, os layouts, os guards, os componentes e os módulos do aplicativo
completo. Continua proibido importar, inicializar ou chamar o cliente Supabase
(regras 2, 3 e 5), o que o teste do grafo de imports verifica. Módulos ainda não
migrados ficam visíveis, com indisponibilidade explícita, sem carregar as páginas
antigas nem simular dados. A regra 6 (recusa no build) não mudou.

**Consequência para a P1.4.3.** As subetapas seguintes validam o fluxo de
autenticação Torres (login, sessão atual, seleção e troca de empresa, logout,
guards) nesse ambiente isolado. Elas **não** fazem o corte do produto.

### B2 — MFA obrigatório para contas privilegiadas

**Decisão.** `PLATFORM_ADMIN` e `SUPER_ADMIN` têm MFA obrigatório em
produção.

Regras:

1. A política atual de MFA do `SUPER_ADMIN` não é flexibilizada.
2. Até a implementação e validação da P1.4.6, contas privilegiadas sem MFA
   disponível no novo backend não podem usar o novo fluxo em produção.
3. A validação local pode usar contas específicas de teste. Isso não
   representa autorização para produção.
4. A exigência é aplicada no **backend**, com falha fechada.
5. O frontend não é autoridade para validar MFA: ele apenas reflete o que o
   backend decide.

**Esclarecimento de D2 e C5.** "Usuários comuns", que podem entrar só com
senha, passam a significar apenas contas sem papel privilegiado: hoje, o
`INSPECTOR`. O `SUPER_ADMIN` deixa de estar nesse grupo.

**Lacuna em relação à P1.4.1.** O backend implementado na P1.4.1 recusa sem
MFA, em `NODE_ENV=production`, **apenas** o `PLATFORM_ADMIN`, no login
(`decideLoginIdentity`) e no carregamento do principal (`decidePrincipal`).
Um `SUPER_ADMIN` ainda autentica só com senha em produção. Isso descumpre a
regra B2.4 e precisa ser corrigido **antes de qualquer exposição da Torres
API em produção**, numa subetapa própria de backend.

Pontos que essa correção precisa cobrir:

- **O papel é por vínculo, não por conta.** Uma conta pode ser `SUPER_ADMIN`
  numa empresa e `INSPECTOR` em outra. A verificação precisa considerar o
  papel na empresa **ativa**, no carregamento do principal (a cada
  requisição, com falha fechada), e também:
  - no login com uma única empresa elegível em que o papel é `SUPER_ADMIN`;
  - na troca para uma empresa em que o papel é `SUPER_ADMIN`.
- **Listagem de empresas.** Falta decidir se a lista de empresas
  selecionáveis mostra as empresas em que a conta é `SUPER_ADMIN` sem MFA
  verificado, ou se as omite.
- **Ambiente.** A regra segue o mesmo critério de D2/C2: só
  `NODE_ENV=production` e nenhuma variável que a desligue.
- **Mitigação até lá.** Enquanto a correção não existe, a mitigação é o B1.6
  (o build de produção não ativa o modo Torres). Isso protege só o frontend:
  a API em si não deve ficar acessível em produção até a correção.

**Atualização:** `SUPER_ADMIN` cadastra o primeiro MFA na Torres API pelo mesmo fluxo de bootstrap do administrador da
plataforma. A tela existe só no modo Torres, que o build de produção continua recusando (B1.6).

### Pré-requisitos do corte definitivo

O corte definitivo da autenticação do produto para a Torres API depende, no
mínimo, de:

1. **Migração dos dados de negócio** para a Torres API (B1.7), com testes de
   segurança e de isolamento por tenant. Inclui o RLS e o papel de banco da
   API previstos na trilha P1.3.7.x.
2. **MFA no novo backend** (P1.4.6), aplicado a `PLATFORM_ADMIN` e
   `SUPER_ADMIN` com falha fechada (B2), incluindo a lacuna acima.
3. **Importação das contas** do Supabase (P1.4.7): contas, hashes bcrypt com
   rehash para Argon2id, empresas, vínculos e `trade_name` → `display_name`.
4. **Autorização formal do corte** (B1.6), com o procedimento de volta
   definido em D1.

### Pendências para decisão antes do corte

- **Turnstile.** Integrar a verificação ao backend. O login da Torres API
  hoje só tem os limites por e-mail e IP; o Turnstile do formulário atual é
  verificado pelo Supabase.
- **Perfil e dados de exibição do usuário** (D5). Definir a entidade de
  perfil (nome de exibição, avatar) e quais dados pessoais são realmente
  necessários. A sessão atual (`GET /session`) não devolve nome nem e-mail.
- **Migração dos dados de negócio.** Definir a estratégia completa: ordem dos
  domínios, convivência ou corte por domínio, volta atrás, e verificação de
  contagens e de isolamento.

---

## P1.4.3.0.1 — Proteção de SUPER_ADMIN sem MFA (lacuna B2 fechada)

**Estado:** a lacuna registrada em P1.4.3.0 ("Lacuna em relação à P1.4.1")
está **corrigida no backend**.

**Até a P1.4.6, não existe MFA próprio no backend.** Nenhum código grava
`iam.sessions.mfa_verified_at`; a rotação e a troca de empresa só copiam o
valor. Em produção, portanto, nenhuma sessão criada pela aplicação pode usar
vínculos `SUPER_ADMIN`, assim como já não podia ser `PLATFORM_ADMIN` (D2).

**Atualização:** o login com MFA grava `mfa_verified_at` desde a P1.5.2.4, e o primeiro cadastro usa a autorização de
bootstrap (`docs/backend-mfa.md`). A regra abaixo continua valendo.

### Regra única

Em `NODE_ENV=production`, um vínculo com papel `SUPER_ADMIN` só pode ser usado
por uma sessão cujo `iam.sessions.mfa_verified_at` seja uma data válida.

- O papel vem de `iam.memberships.role`, ou seja, do vínculo com a empresa
  ativa, não da conta.
- O MFA vem do banco, relido na mesma instrução. Nunca vem do cliente nem do
  objeto de sessão em memória.
- O ambiente vem só de `NODE_ENV`. Nenhuma variável desliga a regra, e a
  política padrão (sem ambiente informado) é a restritiva.
- O `INSPECTOR` não muda. Fora de produção, o comportamento anterior é
  preservado.

### Onde a regra é aplicada

| Ponto | Aplicação |
|---|---|
| Carregamento do principal (`decidePrincipal`) | A cada requisição protegida e em `GET /session`: recusa `mfa_required` |
| Login (`decideLoginIdentity`) | Só empresas utilizáveis contam |
| Login, SQL (`FIND_LOGIN_ACCOUNT_SQL`) | Marca `usable` por vínculo, com parâmetro booleano |
| Login, SQL (`CREATE_LOGIN_SESSION_SQL`) | Reconferência atômica no CTE `eligible`, para a empresa pedida e para a contagem de 2+ empresas. Também recusa `PLATFORM_ADMIN` em produção (D2) quando o repositório é chamado diretamente |
| Listagem (`LIST_SELECTABLE_TENANTS_SQL`) | Parte da sessão (`id` e conta); omite o `SUPER_ADMIN` sem MFA |
| Troca (`SWITCH_ACTIVE_TENANT_SQL`) | A condição é avaliada sobre a própria sessão atualizada. Recusa com o mesmo `404 TENANT_NOT_SELECTABLE`, sem rotação e sem `tenant_switched` |
| Serviço de sessão | `createSessionService` exige `environment`, sem padrão |

Os repositórios recusam a chamada (erro de programação) se o booleano da
política não for informado.

### D1 — Contas mistas (decisão aprovada)

Em produção, as empresas `SUPER_ADMIN` sem MFA não são consideradas
utilizáveis no login:

- **Só vínculos `SUPER_ADMIN`:** login recusado com o motivo interno
  `super_admin_mfa_required`. Para o cliente, é o mesmo 401
  `INVALID_CREDENTIALS` de qualquer falha, e `login_failed` é gravado.
- **Exatamente uma empresa utilizável** (por exemplo, o único `INSPECTOR` de
  uma conta mista): selecionada automaticamente.
- **Duas ou mais utilizáveis:** seleção exigida, só entre elas.

A senha é verificada antes de qualquer decisão sobre os vínculos, e nada sobre
empresas `SUPER_ADMIN` bloqueadas chega ao cliente.

### Pendente

- **P1.4.6 (MFA próprio):** é ela que passa a gravar `mfa_verified_at`. Até
  lá, o `SUPER_ADMIN` não usa a Torres API em produção.
- **Execução da integração PostgreSQL** de
  `tests/server/super-admin-mfa.integration.test.ts`, com a credencial
  `torres_test` (prefixo temporário `mfa`).

---

## P1.4.3.1 — `displayName` na listagem de empresas da sessão

Resolve a pendência "API" da P1.4.2.1.

**Contrato.** `GET /api/v1/vistoria/session/tenants` agora devolve:

```json
{ "tenants": [{ "tenantId": "<uuid>", "role": "INSPECTOR | SUPER_ADMIN", "displayName": "<texto> | null" }] }
```

- **Origem:** `tenancy.tenants.display_name`, lido pelo mesmo
  `LIST_SELECTABLE_TENANTS_SQL` (só acrescentou `t.display_name`). Nada vem do
  Supabase. Não houve migration.
- **`null` explícito:** quando a empresa ainda não tem nome. O campo está
  sempre presente. O servidor não inventa nome; quem exibe decide o texto
  alternativo.
- **Mesmas regras de antes:**
  - só vínculos ativos da conta da sessão, em empresas `trial`/`active`;
  - sem conflito com administração da plataforma;
  - em produção, `SUPER_ADMIN` sem MFA continua omitido (P1.4.3.0.1), inclusive
    o nome.
- **Nenhum dado interno novo:** nada de `membershipId`, `accountId` ou status.
- **Compatibilidade:** campo aditivo. Hoje o frontend não consome esta rota;
  isso fica para a P1.4.3.2.

---

## P1.5.3 — Identificador público da sessão e sessão esperada

**Identificador.** `iam.sessions.id` (UUID aleatório do banco), que já existia e já era devolvido ao dono em
`GET /session/sessions`. Agora também em `GET /session/identity`, como `session.id`. As alternativas foram descartadas:

- `family_id`: continua igual na troca de empresa, então não separa empresas.
- Hash do token: é derivado do segredo e muda em qualquer rotação.
- Coluna nova: exigiria migration sem ganho.

**Quando muda:** login, troca de empresa e `rotateSession`. Esta última não é chamada por nenhum fluxo hoje. Se um dia for
usada como renovação normal, o id mudaria nela, e esta decisão precisa ser revista.

**Sessão esperada.** Cabeçalho `X-Torres-Session`, obrigatório nas escritas de vistoria desde a P1.5.3.4 (ausência →
`400 EXPECTED_SESSION_REQUIRED`) e opcional nas demais rotas, conferido contra a sessão do cookie depois do CSRF e antes da
identidade e do handler. Divergência → `409 SESSION_MISMATCH`, sem apagar o cookie, que é da outra aba. O 401 foi evitado
porque significa "sem sessão", e o cliente encerraria a tela. Detalhes em `docs/frontend-torres-api.md`.

**Migration:** nenhuma.

**Pendente de PostgreSQL:** o teste de integração de `GET /session/identity`
(`session-tenants-display-name.integration.test.ts`) foi atualizado para o campo novo e ainda não foi executado.

---

## P1.5.3.5 — Chave dos dados locais (contrato, entrega desligada)

`POST /api/v1/vistoria/local-data/key` está registrada e protegida, mas responde `503 LOCAL_DATA_KEY_UNAVAILABLE`: não há
KMS nem tabela de chaves. `buildApp` só recebe o serviço em testes, e `main.ts` não o informa. Não existe variável de
ambiente para ligar a entrega. Contrato, envelope e proposta de migration em `docs/local-data-encryption-spec.md`.

**Numeração oficial:**

- P1.5.3.4: preservação de dados e vínculo obrigatório de sessão.
- P1.5.3.5: contrato da chave local, retenção e segurança da saída.
- P1.5.3.6: MFA no frontend Torres (TOTP e código de recuperação no login, e elevação); ver
  "Verificação em duas etapas" em `docs/frontend-torres-api.md`. As rotas HTTP de cadastro, consulta
  de situação e desativação ficam para uma etapa posterior.
  **Atualização:** o primeiro cadastro, com autorização de bootstrap, já tem rotas e tela. Consulta de situação,
  troca e desativação do autenticador continuam pendentes.

Registros anteriores não foram renumerados.
