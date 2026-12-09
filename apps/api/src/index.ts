import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import prismaPlugin from './plugins/prisma.js';
import errorHandler from './plugins/error-handler.js';
import { AuthService } from './services/auth.service.js';
import authRoutes from './routes/auth.js';
import projectRoutes from './routes/projects.js';
import taskRoutes from './routes/tasks.js';
import tagRoutes from './routes/tags.js';

declare module 'fastify' {
  interface FastifyInstance {
    authService: AuthService;
  }
}

const DEV_JWT_FALLBACK = 'dev-secret-at-least-32-characters-long!!';
const MIN_SECRET_LENGTH = 32;
// The dev fallback, the values shipped in .env.example / .env.production.example,
// and documentation samples (e.g. the README quick start) must never be accepted
// in production, even when they are long enough.
const PLACEHOLDER_SECRETS = new Set([
  DEV_JWT_FALLBACK,
  'change-me-in-production-at-least-32-chars-long',
  'replace-with-at-least-32-random-characters',
]);
const PLACEHOLDER_PREFIX = /^(change-me|replace-with|generate-at-least)/i;

/**
 * Resolve the Fastify trustProxy setting from TRUST_PROXY.
 *
 * The restrictive default (unset, empty, or "false") never trusts forwarding
 * headers, so the rate-limit identity is the direct peer address. That is
 * correct for the supported localhost/dev path and for direct API exposure.
 *
 * Any other value is a comma-separated IP/CIDR allowlist of trusted proxies
 * (the built-in private-range alias "uniquelocal" is supported), e.g. the
 * Docker private pool when the API is only reachable from an internal
 * reverse-proxy container. Trust assumes only configured internal ingress can
 * reach the API. Unrestricted "true" is rejected, as are numeric hop counts:
 * Fastify 5 fails closed on the latter, which would silently disable proxy
 * trust.
 */
function resolveTrustProxy(env: NodeJS.ProcessEnv = process.env): boolean | string {
  const raw = env.TRUST_PROXY?.trim() ?? '';
  if (raw === '' || raw === 'false') return false;
  if (raw === 'true') {
    throw new Error(
      'TRUST_PROXY=true (unrestricted trust of every hop) is not supported; use the built-in private-range alias or a comma-separated IP/CIDR allowlist',
    );
  }
  if (/^\d+$/.test(raw)) {
    throw new Error(
      'TRUST_PROXY numeric hop counts are not supported by Fastify 5 (it fails closed); use the built-in private-range alias or a comma-separated IP/CIDR allowlist',
    );
  }
  return raw;
}

/**
 * Reject missing, placeholder, or short JWT secrets in production. Runs before
 * any plugin registration so a misconfigured process never reaches the database.
 */
function validateProductionSecrets(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const secret = env.JWT_SECRET?.trim() ?? '';
  if (
    !secret ||
    secret.length < MIN_SECRET_LENGTH ||
    PLACEHOLDER_SECRETS.has(secret) ||
    PLACEHOLDER_PREFIX.test(secret)
  ) {
    throw new Error(
      `JWT_SECRET must be set in production to a unique value of at least ${MIN_SECRET_LENGTH} characters (generate one, e.g. with: openssl rand -base64 32)`,
    );
  }
}

export async function buildApp() {
  // Fail on unsafe production configuration before registering the database plugin.
  validateProductionSecrets();
  const trustProxy = resolveTrustProxy();

  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test',
    trustProxy,
  });

  await app.register(cors, {
    origin: process.env.CORS_ORIGIN || 'http://localhost:3000',
    credentials: true,
  });
  await app.register(cookie, { secret: process.env.COOKIE_SECRET || 'dev-secret' });
  await app.register(rateLimit, {
    max: 100,
    timeWindow: '1 minute',
    allowList: (req) => req.url === '/health',
  });
  await app.register(prismaPlugin);
  await app.register(errorHandler);

  app.get('/health', async () => ({ status: 'ok' }));

  const jwtSecret = new TextEncoder().encode(process.env.JWT_SECRET || DEV_JWT_FALLBACK);
  app.decorate('authService', new AuthService(app.prisma, jwtSecret));

  await app.register(authRoutes);
  await app.register(projectRoutes);
  await app.register(taskRoutes);
  await app.register(tagRoutes);

  return app;
}

// Start server if run directly
if (process.env.START_SERVER === 'true') {
  const app = await buildApp();
  await app.listen({ port: Number(process.env.PORT) || 3001, host: '0.0.0.0' });
}