import cors from "@fastify/cors";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { SERVICE_NAME, type ApiConfig } from "./config/env.ts";
import { registerErrorHandling } from "./http/error-handler.ts";
import { errorResponseSchema } from "./http/error-response.ts";
import { registerOpenApi } from "./http/openapi.ts";
import { registerRateLimit, registerSecurityHeaders } from "./http/security.ts";
import {
  buildLoggerOptions,
  logPath,
  resolveRequestId,
  type LogDestination,
} from "./infra/logging/logger.ts";
import { createTrustedPeerMatcher } from "./infra/http/trusted-proxy.ts";
import { registerDatabase } from "./infra/database/database-plugin.ts";
import type { Database } from "./infra/database/postgres.ts";
import { healthRoutes } from "./modules/health/health.routes.ts";
import { registerAuth } from "./modules/auth/auth-plugin.ts";
import { createAttemptKeys, ephemeralAttemptKey } from "./modules/auth/login/attempt-keys.ts";
import { authRoutes } from "./modules/auth/login/auth.routes.ts";
import { createLoginService, type LoginService } from "./modules/auth/login/login-service.ts";
import { createPasswordReauthenticator } from "./modules/auth/login/password-reauth.ts";
import { createBootstrapRevocationService, type BootstrapRevocationService } from "./modules/auth/mfa/mfa-bootstrap-revocation-service.ts";
import { createBootstrapEnrollmentService, type BootstrapEnrollmentService } from "./modules/auth/mfa/mfa-bootstrap-enrollment-service.ts";
import { mfaBootstrapEnrollmentRoutes } from "./modules/auth/mfa/mfa-bootstrap-enrollment.routes.ts";
import { mfaBootstrapRoutes } from "./modules/auth/mfa/mfa-bootstrap.routes.ts";
import { createMfaElevationService, type MfaElevationService } from "./modules/auth/mfa/mfa-elevation-service.ts";
import { createMfaLoginService, type MfaLoginService } from "./modules/auth/mfa/mfa-login-service.ts";
import { createPasswordHasher } from "./modules/auth/password/password-hasher.ts";
import { corsOptionsFor, hasCorsOrigins } from "./modules/auth/http/cors-policy.ts";
import { createPrincipalLoader, type PrincipalLoader } from "./modules/auth/principal/load-principal.ts";
import { registerRouteAuthValidation } from "./modules/auth/route-auth-policy.ts";
import { activeTenantRoutes } from "./modules/auth/session/active-tenant.routes.ts";
import { createRecentMfaService, type RecentMfaService } from "./modules/auth/session/recent-mfa.ts";
import { createSessionIdentityService, type SessionIdentityService } from "./modules/auth/session/session-identity.ts";
import { sessionIdentityRoutes } from "./modules/auth/session/session-identity.routes.ts";
import { createSessionManagementService, type SessionManagementService } from "./modules/auth/session/session-management-service.ts";
import { sessionManagementRoutes } from "./modules/auth/session/session-management.routes.ts";
import { createSessionService, type SessionService } from "./modules/auth/session/session-service.ts";
import { createR2PhotoStorage } from "./infra/storage/r2-photo-storage.ts";
import type { PhotoStorage } from "./infra/storage/photo-storage.ts";
import { checklistRoutes } from "./modules/vistoria/checklist/checklist.routes.ts";
import { createChecklistService } from "./modules/vistoria/checklist/checklist-service.ts";
import { dashboardRoutes } from "./modules/vistoria/dashboard/dashboard.routes.ts";
import { createDashboardService } from "./modules/vistoria/dashboard/dashboard-service.ts";
import { createInspectionTypeService } from "./modules/vistoria/inspection-types/inspection-type-service.ts";
import { inspectionTypeRoutes } from "./modules/vistoria/inspection-types/inspection-types.routes.ts";
import { createInspectionService } from "./modules/vistoria/inspections/inspection-service.ts";
import { inspectionRoutes } from "./modules/vistoria/inspections/inspections.routes.ts";
import { createPhotoService } from "./modules/vistoria/photos/photo-service.ts";
import { photoRoutes } from "./modules/vistoria/photos/photos.routes.ts";
import { createInspectionReportService, type InspectionReportServiceOptions } from "./modules/vistoria/reports/report-service.ts";
import { REPORT_TIMEOUT_MS, reportRoutes } from "./modules/vistoria/reports/report.routes.ts";
import { createLaudoService, type LaudoServiceOptions } from "./modules/vistoria/laudos/laudo-service.ts";
import { laudoRoutes } from "./modules/vistoria/laudos/laudo.routes.ts";
import { createLaudoVerificationService, type LaudoVerificationServiceOptions } from "./modules/laudo-verification/laudo-verification-service.ts";
import { laudoVerificationRoutes } from "./modules/laudo-verification/laudo-verification.routes.ts";
import { localDataKeyRoutes } from "./modules/local-data/local-data-key.routes.ts";
import type { LocalDataKeyService } from "./modules/local-data/local-data-key-service.ts";

export interface BuildAppOptions {
  config: ApiConfig;
  /** Destino alternativo dos logs (testes). Padrão: stdout. */
  logDestination?: LogDestination;
  /** Banco injetado (testes). Ausente: pool real a partir de `config.database`. */
  database?: Database | null;
  /** Serviço de sessão injetado (testes). Ausente: criado sobre `app.db` (ou nenhum, sem banco). */
  sessions?: SessionService | null;
  /** Resolução de identidade injetada (testes). Ausente: criada sobre `app.db` (ou nenhuma, sem banco). */
  principals?: PrincipalLoader | null;
  /** Login/logout injetados (testes). Ausente: criados sobre `app.db` (ou nenhum, sem banco). */
  login?: LoginService | null;
  /** Segundo fator do login injetado (testes, P1.5.2.4). Ausente: criado sobre `app.db` (ou nenhum, sem banco). */
  mfaLogin?: MfaLoginService | null;
  /** N4 (P1.5.2.5.3) injetado (testes). Ausente: criado sobre `app.db` (ou nenhum, sem banco). */
  recentMfa?: RecentMfaService | null;
  /** Gerenciamento de sessões injetado (testes, P1.5.2.5.3). Ausente: criado sobre `app.db`. */
  sessionManagement?: SessionManagementService | null;
  /** Elevação MFA injetada (testes, P1.5.2.5.3). Ausente: criada sobre `app.db`. */
  mfaElevation?: MfaElevationService | null;
  /** Autorizações de bootstrap do MFA injetadas (testes, P1.5.2.5.6). Ausente: criado sobre `app.db`. */
  bootstrapRevocation?: BootstrapRevocationService | null;
  /** Primeiro acesso com autorização de bootstrap injetado (testes). Ausente: criado sobre `app.db`. */
  bootstrapEnrollment?: BootstrapEnrollmentService | null;
  /** Dados da conta autenticada injetados (testes, P1.5.3.1). Ausente: criado sobre `app.db`. */
  sessionIdentity?: SessionIdentityService | null;
  /**
   * Chaves dos dados locais, injetadas SÓ em testes. Não há padrão: `main.ts` não a informa, porque ainda não
   * existe KMS nem armazenamento das chaves protegidas, e a rota responde 503.
   */
  localDataKeys?: LocalDataKeyService | null;
  /**
   * Armazenamento das fotos injetado (testes: adaptador em memória). Ausente: R2 a partir de `config.photoStorage`
   * (ou nenhum, sem configuração: rotas de fotos em 503).
   */
  photoStorage?: PhotoStorage | null;
  /** Relatório em PDF (P1.6.9): impressão e limites substituíveis nos testes. Ausente: os de produção. */
  reportOptions?: Pick<InspectionReportServiceOptions, "render" | "prepareImage" | "limits">;
  /** Laudo (P1.6.10): impressão, código e limites substituíveis nos testes. Ausente: os de produção. */
  laudoOptions?: Pick<LaudoServiceOptions, "render" | "prepareImage" | "verificationCode" | "limits" | "outcomeCheckDelaysMs">;
  /** Validação pública do laudo (P1.7.4): limites substituíveis nos testes. Ausente: os de produção. */
  laudoVerificationOptions?: Pick<LaudoVerificationServiceOptions, "limits">;
}

/**
 * Monta a aplicação sem abrir porta. `main.ts` chama `listen`; testes usam `inject`.
 *
 * Novos domínios (auth, vistorias, laudos, pagamentos, webhooks...) entram como
 * plugins em `modules/<dominio>/` registrados abaixo, de preferência sob `/api/v1`.
 */
export async function buildApp({
  config,
  logDestination,
  database,
  sessions,
  principals,
  login,
  mfaLogin,
  recentMfa,
  sessionManagement,
  mfaElevation,
  bootstrapRevocation,
  bootstrapEnrollment,
  sessionIdentity,
  localDataKeys = null,
  photoStorage,
  reportOptions,
  laudoOptions,
  laudoVerificationOptions,
}: BuildAppOptions): Promise<FastifyInstance> {
  const startedAt = Date.now();
  const isTrustedPeer = createTrustedPeerMatcher(config.trustProxy);

  const app = Fastify({
    logger: buildLoggerOptions(config, logDestination),
    // Log padrão por requisição desligado: o hook onResponse emite uma linha enxuta.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: "requestId" }),
    requestIdHeader: false,
    // x-request-id externo só de proxy confiável: o par imediato do socket precisa estar na faixa.
    genReqId: (request) =>
      resolveRequestId(
        request.headers["x-request-id"],
        config.trustRequestId && isTrustedPeer(request.socket?.remoteAddress),
      ),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    return503OnClosing: true,
    // Timeouts: ver TimeoutConfig em config/env.ts e server/.env.example.
    requestTimeout: config.timeouts.requestMs,
    handlerTimeout: config.timeouts.handlerMs,
    keepAliveTimeout: config.timeouts.keepAliveMs,
    connectionTimeout: config.timeouts.connectionMs,
    // Em "idle", close() derruba conexões keep-alive ociosas; as ativas terminam.
    forceCloseConnections: "idle",
  });

  // PRIMEIRO de tudo: validação de autenticação de toda rota registrada depois
  // daqui (CORS, documentação, saúde, produtos). Ver route-auth-policy.ts.
  registerRouteAuthValidation(app, { environment: config.env });

  // Node exige headersTimeout <= requestTimeout; o padrão (60s) excederia 30s.
  app.server.headersTimeout = Math.min(60_000, config.timeouts.requestMs);

  app.addSchema(errorResponseSchema);

  // Antes dos plugins de segurança: até respostas 429 levam o x-request-id.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  await registerSecurityHeaders(app);
  // Limite geral como hook `onRequest` da aplicação, ANTES de CORS e autenticação
  // (P1.3.6.3): cobre também 404, então o 404 não precisa de preHandler próprio.
  await registerRateLimit(app, config.rateLimit);

  registerErrorHandling(app, { exposeInternalMessages: config.exposeInternalErrors });

  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        path: logPath(request.url),
        statusCode: reply.statusCode,
        responseTimeMs: Math.round(reply.elapsedTime),
      },
      "request completed",
    );
  });

  // CORS por produto, coerente com as allowlists do CSRF (ver modules/auth/http/cors-policy.ts).
  // `await`: o hook do CORS fica registrado ANTES do de sessão/CSRF, então respostas
  // 401/403 para uma origem liberada também levam os cabeçalhos CORS (o front
  // consegue ler o status) e o preflight é respondido antes da autenticação.
  if (hasCorsOrigins(config)) {
    await app.register(cors, {
      delegator: (request, callback) => callback(null, corsOptionsFor(config, request)),
    });
  }

  registerOpenApi(app, config);
  registerDatabase(app, { config, ...(database !== undefined ? { database } : {}) });

  // Sessões e CSRF: antes das rotas, para validar a configuração de cada uma no registro.
  // Mesma instância do serviço de sessão para o plugin e para as rotas de sessão.
  const sessionService =
    sessions !== undefined ? sessions : app.db ? createSessionService({ db: app.db, config: config.session, environment: config.env }) : null;
  // Regra de MFA de PLATFORM_ADMIN conforme o ambiente (P1.4.1, D2).
  const principalLoader =
    principals !== undefined ? principals : app.db ? createPrincipalLoader({ db: app.db, environment: config.env }) : null;
  // N4 (P1.5.2.5.3): elevação MFA recente, conferida pelo plugin e reconferida na transação da operação.
  const recentMfaService = recentMfa !== undefined ? recentMfa : app.db ? createRecentMfaService({ db: app.db }) : null;
  registerAuth(app, {
    config: config.session,
    environment: config.env,
    sessions: sessionService,
    principals: principalLoader,
    recentMfa: recentMfaService,
  });

  // Login, logout e sessão atual do Vistoria (P1.4.1); segundo fator do login (P1.5.2.4); gerenciamento de
  // sessões e elevação MFA (P1.5.2.5.3).
  const needsDefaults = [login, mfaLogin, sessionManagement, mfaElevation, bootstrapRevocation, bootstrapEnrollment].some((service) => service === undefined);
  const defaults = app.db && needsDefaults ? createDefaultAuthServices(app, config) : null;
  const loginService = login !== undefined ? login : (defaults?.login ?? null);
  const mfaLoginService = mfaLogin !== undefined ? mfaLogin : (defaults?.mfa ?? null);
  void app.register(authRoutes, {
    login: loginService,
    sessions: sessionService,
    principals: principalLoader,
    sessionConfig: config.session,
    mfa: mfaLoginService,
  });

  // Seleção da empresa ativa (P1.3.6.2): GET/PUT sob /api/v1/vistoria/session.
  void app.register(activeTenantRoutes, { sessions: sessionService, sessionConfig: config.session });

  // Dados da conta autenticada e da empresa ativa (P1.5.3.1): GET /api/v1/vistoria/session/identity.
  void app.register(sessionIdentityRoutes, {
    service:
      sessionIdentity !== undefined
        ? sessionIdentity
        : app.db && principalLoader
          ? createSessionIdentityService({ db: app.db, principals: principalLoader })
          : null,
  });

  // Sessões da própria conta e elevação MFA (P1.5.2.5.3): sob /api/v1/vistoria/session.
  void app.register(sessionManagementRoutes, {
    management: sessionManagement !== undefined ? sessionManagement : (defaults?.sessionManagement ?? null),
    elevation: mfaElevation !== undefined ? mfaElevation : (defaults?.mfaElevation ?? null),
  });

  // Autorizações de bootstrap do MFA (P1.5.2.5.6): administração da plataforma; a revogação é a primeira operação N5.
  void app.register(mfaBootstrapRoutes, {
    service: bootstrapRevocation !== undefined ? bootstrapRevocation : (defaults?.bootstrapRevocation ?? null),
  });

  // Primeiro acesso administrativo: cadastro obrigatório do MFA com senha + autorização de bootstrap. Não cria sessão.
  void app.register(mfaBootstrapEnrollmentRoutes, {
    service: bootstrapEnrollment !== undefined ? bootstrapEnrollment : (defaults?.bootstrapEnrollment ?? null),
    sessionConfig: config.session,
  });

  // Catálogo de tipos de vistoria (P1.4.4.2): primeira rota de negócio, sempre no escopo da empresa da sessão.
  void app.register(inspectionTypeRoutes, { service: app.db ? createInspectionTypeService({ db: app.db }) : null });

  // Vistorias (P1.4.4.3): rascunho, consulta e listagem no escopo da sessão (empresa + responsável).
  void app.register(inspectionRoutes, { service: app.db ? createInspectionService({ db: app.db }) : null });

  // Checklist da vistoria (P1.6.5): respostas por item, com versão própria, no mesmo escopo das vistorias.
  void app.register(checklistRoutes, { service: app.db ? createChecklistService({ db: app.db }) : null });

  // Dashboard (P1.7.1): indicadores operacionais agregados no PostgreSQL, no mesmo escopo das vistorias (sem receita).
  void app.register(dashboardRoutes, { service: app.db ? createDashboardService({ db: app.db }) : null });

  // Fotos da vistoria (P1.6.7): metadados no PostgreSQL, arquivos no R2 privado, sempre pela API.
  const storage = photoStorage !== undefined ? photoStorage : config.photoStorage ? createR2PhotoStorage({ config: config.photoStorage }) : null;
  void app.register(photoRoutes, {
    service:
      app.db && storage
        ? createPhotoService({ db: app.db, storage, logger: { warn: (object, message) => app.log.warn(object, message) } })
        : null,
  });

  // Relatório em PDF da vistoria (P1.6.9): gerado na hora pela API, no escopo da sessão; fotos pelo mesmo
  // armazenamento privado (sem ele, o relatório sai com as fotos marcadas como indisponíveis). Prazo próprio, maior
  // que o das demais rotas e sempre abaixo do tempo de inatividade da conexão.
  void app.register(reportRoutes, {
    service: app.db
      ? createInspectionReportService({
          ...reportOptions,
          db: app.db,
          storage,
          logger: { warn: (object, message) => app.log.warn(object, message), error: (object, message) => app.log.error(object, message) },
        })
      : null,
    timeoutMs: Math.max(config.timeouts.handlerMs, Math.min(REPORT_TIMEOUT_MS, config.timeouts.connectionMs - 10_000)),
  });

  // Laudo e conclusão (P1.6.10): emissão tudo ou nada, PDF no mesmo armazenamento privado (sem ele, 503).
  void app.register(laudoRoutes, {
    service: app.db
      ? createLaudoService({
          ...laudoOptions,
          db: app.db,
          storage,
          logger: { warn: (object, message) => app.log.warn(object, message), error: (object, message) => app.log.error(object, message) },
        })
      : null,
    timeoutMs: Math.max(config.timeouts.handlerMs, Math.min(REPORT_TIMEOUT_MS, config.timeouts.connectionMs - 10_000)),
  });

  // Validação pública do laudo (P1.7.4): única rota pública do Vistoria; busca pelo código na função do banco e
  // conferência do PDF gravado no mesmo armazenamento privado (sem ele, integridade INDISPONIVEL).
  void app.register(laudoVerificationRoutes, {
    service: app.db
      ? createLaudoVerificationService({
          ...laudoVerificationOptions,
          db: app.db,
          storage,
          logger: { warn: (object, message) => app.log.warn(object, message), error: (object, message) => app.log.error(object, message) },
        })
      : null,
  });

  // Chaves dos dados locais do navegador: contrato pronto, entrega desligada até haver KMS.
  void app.register(localDataKeyRoutes, { service: localDataKeys });

  void app.register(healthRoutes, {
    serviceName: SERVICE_NAME,
    version: config.version,
    databaseConfigured: config.database !== null,
    startedAt,
    rateLimitMax: config.rateLimit.healthMax,
  });

  return app;
}

/**
 * Serviço de login real: hasher Argon2id da configuração e chave HMAC dos
 * limites. Sem `AUTH_RATE_LIMIT_HMAC_KEY` (só fora de production: a
 * configuração recusa a ausência em production), chave aleatória do processo.
 */
function createDefaultAuthServices(
  app: FastifyInstance,
  config: ApiConfig,
): {
  login: LoginService;
  mfa: MfaLoginService;
  sessionManagement: SessionManagementService;
  mfaElevation: MfaElevationService;
  bootstrapRevocation: BootstrapRevocationService;
  bootstrapEnrollment: BootstrapEnrollmentService;
} {
  if (!app.db) throw new Error("createDefaultAuthServices exige banco.");
  const key = config.login.rateLimitHmacKey;
  if (!key && config.env === "production") throw new Error("AUTH_RATE_LIMIT_HMAC_KEY é obrigatória em production.");
  if (!key) app.log.warn({ code: "LOGIN_HMAC_KEY_EPHEMERAL" }, "AUTH_RATE_LIMIT_HMAC_KEY ausente: chave aleatória por processo");
  const logger = { warn: (object: Record<string, unknown>, message: string) => app.log.warn(object, message) };
  // Mesmas subchaves HMAC para login e MFA (finalidades separadas por HKDF em attempt-keys.ts).
  const keys = createAttemptKeys(key ?? ephemeralAttemptKey());
  // Sem chaves do MFA: conta com MFA ativo não entra (503), nunca entra sem o segundo fator.
  const mfa = createMfaLoginService({ db: app.db, keys: config.mfa, attemptKeys: keys, sessionConfig: config.session, logger });
  // Um hasher por processo (o semáforo do Argon2id vale para login e reautenticação juntos).
  const hasher = createPasswordHasher({ config: config.passwordHashing, logger });
  const login = createLoginService({
    db: app.db,
    hasher,
    keys,
    sessionConfig: config.session,
    limits: config.login,
    environment: config.env,
    logger,
    mfa,
  });
  // P1.5.2.5.3: reautenticação com os MESMOS limites do login; elevação com os mesmos limites do MFA.
  const passwords = createPasswordReauthenticator({ db: app.db, hasher, keys, limits: config.login });
  const sessionManagement = createSessionManagementService({ db: app.db, passwords, attemptKeys: keys });
  const mfaElevation = createMfaElevationService({ db: app.db, keys: config.mfa, attemptKeys: keys, logger });
  // P1.5.2.5.6: operação N5, com os mesmos limites de falha do MFA.
  const bootstrapRevocation = createBootstrapRevocationService({ db: app.db, keys: config.mfa, attemptKeys: keys, logger });
  // Primeiro acesso: os mesmos limites do login (senha) e do MFA (código), e o mesmo hasher.
  const bootstrapEnrollment = createBootstrapEnrollmentService({ db: app.db, hasher, keys: config.mfa, attemptKeys: keys, loginLimits: config.login, logger });
  return { login, mfa, sessionManagement, mfaElevation, bootstrapRevocation, bootstrapEnrollment };
}
