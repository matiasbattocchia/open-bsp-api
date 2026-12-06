import express, { type Request, type Response, type NextFunction } from 'express';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { config } from './config/index.js';
import { logger } from './utils/logger.js';
import { prisma } from './prisma/client.js';
import { generalLimiter } from './middleware/rate-limit.middleware.js';
import { requireAuth } from './middleware/auth.middleware.js';
import { getOidcInstance, initOidcRuntime, isOidcEnabled } from './oidc/runtime.js';
import { authRouter } from './routes/auth.routes.js';
import { userRouter } from './routes/user.routes.js';
import { invitationRouter } from './routes/invitation.routes.js';
import { applicationRouter } from './routes/application.routes.js';
import { roleRouter } from './routes/role.routes.js';
import { emailRouter } from './routes/email.routes.js';
import { auditRouter } from './routes/audit.routes.js';
import { statsRouter } from './routes/stats.routes.js';
import { sessionRouter } from './routes/session.routes.js';
import { docsRouter } from './routes/docs.routes.js';
import { providerRouter } from './routes/provider.routes.js';
import { settingsRouter } from './routes/settings.routes.js';
import { simpleAdminRouter, simpleAuthRouter } from './routes/simple-auth.routes.js';
import { authService } from './services/auth.service.js';
import { seedDefaultData } from './services/seed.service.js';
import { isOriginAllowed } from './utils/origins.js';

const execFileAsync = promisify(execFile);

function wrapAsyncRouter(router: express.Router): express.Router {
  const stack = (router as unknown as { stack?: Array<{ handle?: Function; route?: { stack?: Array<{ handle?: Function }> } }> }).stack;
  if (!Array.isArray(stack)) return router;

  const wrapFn = (fn: Function) => {
    if (fn.length >= 4) return fn;
    return function (req: Request, res: Response, next: NextFunction) {
      Promise.resolve(fn(req, res, next)).catch(next);
    };
  };

  for (const layer of stack) {
    if (layer.route?.stack) {
      for (const routeLayer of layer.route.stack) {
        if (typeof routeLayer.handle === 'function') {
          routeLayer.handle = wrapFn(routeLayer.handle);
        }
      }
    } else if (typeof layer.handle === 'function') {
      layer.handle = wrapFn(layer.handle);
    }
  }
  return router;
}

async function backupSqliteBeforeSync(backendDir: string) {
  const dbUrl = config.DATABASE_URL;
  if (!dbUrl.startsWith('file:')) return;
  const rawPath = dbUrl.slice(5);
  const dbPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(backendDir, 'prisma', rawPath);
  if (!fs.existsSync(dbPath)) return;

  try {
    const backupDir = path.join(os.homedir(), '.lootops-auth', 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(backupDir, `auth-${stamp}.db`);
    fs.copyFileSync(dbPath, dest);

    // Keep only the 5 most recent automatic backups
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith('auth-') && f.endsWith('.db'))
      .sort()
      .reverse();
    for (const old of files.slice(5)) {
      fs.unlinkSync(path.join(backupDir, old));
    }
    logger.info({ backup: dest }, 'Created pre-sync SQLite safety backup');
  } catch (err) {
    logger.warn({ err }, 'Pre-sync SQLite safety backup skipped');
  }
}

async function syncDatabaseSchema() {
  const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  await backupSqliteBeforeSync(backendDir);
  try {
    await execFileAsync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
      cwd: backendDir,
      timeout: 15000,
      shell: process.platform === 'win32',
    });
    logger.info('Prisma schema synced with SQLite database');
  } catch (err) {
    logger.warn({ err }, 'Automatic Prisma schema sync skipped');
  }

  try {
    await seedDefaultData({ overwrite: false });
  } catch (err) {
    logger.warn({ err }, 'Automatic default data seed skipped');
  }
}

async function bootstrap() {
  await syncDatabaseSchema();
  const app = express();
  app.set('trust proxy', 1);

  // Basic security headers with relaxed CSP for swagger and local development
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      hsts: config.NODE_ENV === 'production' && config.COOKIE_SECURE,
    })
  );

  // CORS configuration: allow Auth Portal and origins registered on ACTIVE applications
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        isOriginAllowed(origin)
          .then((allowed) => callback(null, allowed))
          .catch(() => callback(null, false));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    })
  );

  app.use(cookieParser(config.SESSION_SECRET));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  // General rate limiting
  app.use('/api/', generalLimiter);

  // Health check endpoints
  const healthHandler = (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      issuer: config.ISSUER_URL,
    });
  };
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  // REST Management API Routes
  app.use('/api/auth', wrapAsyncRouter(authRouter));
  app.use('/api/v1/auth', wrapAsyncRouter(authRouter));
  app.use('/api/v1/users', wrapAsyncRouter(userRouter));
  app.use('/api/v1/invitations', wrapAsyncRouter(invitationRouter));
  app.use('/api/v1/applications', wrapAsyncRouter(applicationRouter));
  app.use('/api/v1/roles', wrapAsyncRouter(roleRouter));
  app.use('/api/v1/email', wrapAsyncRouter(emailRouter));
  app.use('/api/v1/audit-logs', wrapAsyncRouter(auditRouter));
  app.use('/api/v1/stats', wrapAsyncRouter(statsRouter));
  app.use('/api/v1/sessions', wrapAsyncRouter(sessionRouter));
  app.use('/api/v1/providers', wrapAsyncRouter(providerRouter));
  app.use('/api/v1/settings', wrapAsyncRouter(settingsRouter));
  app.use('/api/v1/docs', docsRouter);

  // Drop-in JWT User Auth & Admin User APIs (/auth/* and /admin/users/*)
  app.use('/auth', wrapAsyncRouter(simpleAuthRouter));
  app.use('/admin/users', wrapAsyncRouter(simpleAdminRouter));

  await initOidcRuntime();

  const requireOidcEnabled = (_req: Request, res: Response, next: NextFunction) => {
    if (!isOidcEnabled()) {
      res.status(404).json({ error: 'OIDC is currently disabled' });
      return;
    }
    next();
  };

  const buildInteractionResult = async (
    oidc: Awaited<ReturnType<typeof getOidcInstance>>['provider'],
    interaction: Awaited<ReturnType<Awaited<ReturnType<typeof getOidcInstance>>['provider']['interactionDetails']>>,
    accountId: string
  ) => {
    const { prompt, params } = interaction;
    let grant = interaction.grantId ? await oidc.Grant.find(interaction.grantId) : undefined;
    if (!grant) {
      grant = new oidc.Grant({
        accountId,
        clientId: String(params.client_id),
      });
    }

    if (Array.isArray(prompt.details?.missingOIDCScope) && prompt.details.missingOIDCScope.length > 0) {
      grant.addOIDCScope((prompt.details.missingOIDCScope as string[]).join(' '));
    } else if (typeof params.scope === 'string' && params.scope.trim()) {
      grant.addOIDCScope(params.scope);
    }

    if (Array.isArray(prompt.details?.missingOIDCClaims) && prompt.details.missingOIDCClaims.length > 0) {
      grant.addOIDCClaims(prompt.details.missingOIDCClaims as string[]);
    }

    if (prompt.details?.missingResourceScopes && typeof prompt.details.missingResourceScopes === 'object') {
      for (const [indicator, scopes] of Object.entries(prompt.details.missingResourceScopes as Record<string, string[]>)) {
        if (Array.isArray(scopes) && scopes.length > 0) {
          grant.addResourceScope(indicator, scopes.join(' '));
        }
      }
    }

    const grantId = await grant.save();
    return {
      login: { accountId },
      consent: { grantId },
    };
  };

  // Handle OIDC interaction routes
  app.get('/auth/interaction/:uid', requireOidcEnabled, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { provider: oidc } = await getOidcInstance();
      const interaction = await oidc.interactionDetails(req, res);
      const sessionCookie = req.cookies?.['auth_session'];

      if (sessionCookie) {
        const sessionValidation = await authService.validateSession(sessionCookie);
        if (sessionValidation) {
          const user = sessionValidation.user;

          const clientId = interaction.params.client_id as string;
          if (clientId && !user.isSuperAdmin) {
            const appRecord = await prisma.application.findUnique({ where: { clientId } });
            if (appRecord) {
              const membership = await prisma.applicationMembership.findUnique({
                where: {
                  userId_applicationId: { userId: user.id, applicationId: appRecord.id },
                },
              });
              if (!membership || membership.status !== 'ACTIVE') {
                res.redirect(`${config.FRONTEND_URL}/access-denied?app=${encodeURIComponent(appRecord.name)}`);
                return;
              }
            }
          }

          const result = await buildInteractionResult(oidc, interaction, user.id);
          await oidc.interactionFinished(req, res, result, { mergeWithLastSubmission: false });
          return;
        }
      }

      const returnUrl = encodeURIComponent(`/auth/interaction/${req.params.uid}`);
      res.redirect(`${config.FRONTEND_URL}/login?interaction=${req.params.uid}&return_to=${returnUrl}`);
    } catch (err) {
      next(err);
    }
  });

  // Finish interaction endpoint called after frontend login (supports auth_session cookie & Bearer token)
  app.post('/auth/interaction/:uid/finish', requireOidcEnabled, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { provider: oidc } = await getOidcInstance();
      const user = req.user!;
      const interaction = await oidc.interactionDetails(req, res);
      if (!user.isSuperAdmin) {
        const membership = await prisma.applicationMembership.findFirst({
          where: { userId: user.id, status: 'ACTIVE', application: { clientId: String(interaction.params.client_id) } },
        });
        if (!membership) {
          res.status(403).json({ error: 'This account does not have access to this website' });
          return;
        }
      }

      const result = await buildInteractionResult(oidc, interaction, user.id);
      const redirectTo = await oidc.interactionResult(req, res, result);
      res.json({ redirectTo });
    } catch (err) {
      next(err);
    }
  });

  // Handle OIDC RP-initiated logout directly: clear sessions and redirect to post_logout_redirect_uri
  app.all('/oidc/session/end', requireOidcEnabled, async (req: Request, res: Response) => {
    const sessionCookie = req.cookies?.['auth_session'];
    if (sessionCookie) {
      await authService.revokeSession(sessionCookie).catch(() => {});
    }

    const cookieOpts = {
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax' as const,
      domain: config.COOKIE_DOMAIN,
      path: '/',
    };
    res.clearCookie('auth_session', cookieOpts);
    res.clearCookie('_session', { path: '/' });
    res.clearCookie('_session.sig', { path: '/' });

    const rawRedirect =
      (typeof req.query.post_logout_redirect_uri === 'string' && req.query.post_logout_redirect_uri) ||
      (typeof req.body?.post_logout_redirect_uri === 'string' && req.body.post_logout_redirect_uri) ||
      '';
    const rawState =
      (typeof req.query.state === 'string' && req.query.state) ||
      (typeof req.body?.state === 'string' && req.body.state) ||
      '';

    if (rawRedirect) {
      try {
        const target = new URL(rawRedirect);
        if (target.protocol === 'https:' || target.protocol === 'http:') {
          if (rawState) target.searchParams.set('state', rawState);
          res.redirect(target.toString());
          return;
        }
      } catch {
        // Fall through to client_id / referer lookup
      }
    }

    const clientId =
      (typeof req.query.client_id === 'string' && req.query.client_id) ||
      (typeof req.body?.client_id === 'string' && req.body.client_id) ||
      '';

    if (clientId) {
      const appRecord = await prisma.application
        .findUnique({
          where: { clientId },
          select: { allowedPostLogoutRedirectUris: true, allowedWebOrigins: true, allowedRedirectUris: true },
        })
        .catch(() => null);

      const candidates: string[] = [];
      for (const list of [appRecord?.allowedPostLogoutRedirectUris, appRecord?.allowedWebOrigins]) {
        if (Array.isArray(list)) {
          candidates.push(...list.filter((v): v is string => typeof v === 'string'));
        }
      }
      if (Array.isArray(appRecord?.allowedRedirectUris)) {
        for (const uri of appRecord.allowedRedirectUris) {
          if (typeof uri === 'string') {
            try {
              candidates.push(new URL(uri).origin);
            } catch {
              // ignore
            }
          }
        }
      }

      for (const candidate of candidates) {
        try {
          const target = new URL(candidate);
          if (target.protocol === 'https:' || target.protocol === 'http:') {
            if (rawState) target.searchParams.set('state', rawState);
            res.redirect(target.toString());
            return;
          }
        } catch {
          // try next candidate
        }
      }
    }

    const referer = req.headers.referer;
    if (referer) {
      try {
        const refUrl = new URL(referer);
        const portalOrigin = new URL(config.FRONTEND_URL).origin;
        if ((refUrl.protocol === 'https:' || refUrl.protocol === 'http:') && refUrl.origin !== portalOrigin) {
          res.redirect(refUrl.origin);
          return;
        }
      } catch {
        // ignore
      }
    }

    res.redirect(`${config.FRONTEND_URL}/login`);
  });

  // Mount OIDC Provider Callback (handles /.well-known/openid-configuration, /oidc/auth, /oidc/token, etc.)
  app.use('/oidc', requireOidcEnabled, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { callback } = await getOidcInstance();
      return callback(req, res);
    } catch (err) {
      next(err);
    }
  });
  app.get('/.well-known/openid-configuration', requireOidcEnabled, (_req, res) => {
    res.redirect(307, '/oidc/.well-known/openid-configuration');
  });

  const withFrontend = !process.argv.includes('--no-frontend') && process.env.SERVE_FRONTEND !== 'false';

  if (withFrontend) {
    const nextMod = (await import('next')) as unknown as {
      default: (opts: { dev?: boolean; dir?: string }) => {
        prepare(): Promise<void>;
        getRequestHandler(): (req: Request, res: Response) => unknown;
      };
    };
    const next = typeof nextMod.default === 'function' ? nextMod.default : (nextMod as unknown as typeof nextMod.default);
    const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend');
    process.chdir(frontendDir);
    const nextApp = next({ dev: config.NODE_ENV !== 'production', dir: frontendDir });
    await nextApp.prepare();
    const nextHandler = nextApp.getRequestHandler();

    app.use('/api', (_req: Request, res: Response) => {
      res.status(404).json({ error: 'Endpoint not found' });
    });

    app.all('*', (req: Request, res: Response) => {
      void nextHandler(req, res);
    });
  } else {
    // Global 404 handler
    app.use((req: Request, res: Response) => {
      res.status(404).json({ error: 'Endpoint not found' });
    });
  }

  // Global error handler
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    logger.error({ err }, 'Unhandled application error');
    res.status(err.status || 500).json({
      error: err.message || 'Internal Server Error',
    });
  });

  const listenPort = Number(process.env.PORT) || config.PORT;
  const listenHost = process.env.BACKEND_HOST || (withFrontend ? undefined : config.BACKEND_HOST);
  const onListen = () => {
    const displayHost = listenHost || 'localhost';
    logger.info(`🚀 Server running at http://${displayHost}:${listenPort}${withFrontend ? ' (Frontend + Backend combined)' : ''}`);
    logger.info(`📖 API Documentation available at ${new URL('/api/v1/docs', config.FRONTEND_URL)}`);
    if (isOidcEnabled()) {
      logger.info(`🔑 OpenID Connect Discovery: ${new URL('/.well-known/openid-configuration', config.FRONTEND_URL)}`);
    }
  };
  const server = listenHost ? app.listen(listenPort, listenHost, onListen) : app.listen(listenPort, onListen);

  server.on('error', (err: NodeJS.ErrnoException) => {
    logger.error({ err, port: listenPort, host: config.BACKEND_HOST }, 'Server failed to bind port');
    process.exit(1);
  });

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Shutting down gracefully...`);
    server.close(async () => {
      await prisma.$disconnect();
      logger.info('Closed all connections. Process exiting.');
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return app;
}

bootstrap().catch((err) => {
  logger.error({ err }, 'Failed to start authentication server');
  process.exit(1);
});
