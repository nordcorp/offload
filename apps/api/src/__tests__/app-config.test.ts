import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../index.js';

// Rejection tests point DATABASE_URL at an unreachable address: the secret
// guard must fire before the database plugin registers, so the rejection is
// always the guard's message. (Prisma connects lazily, so registration itself
// does not dial the URL.)
const UNREACHABLE_DATABASE_URL = 'postgresql://invalid:invalid@127.0.0.1:1/offload';
const VALID_SECRET = 'a-generated-secret-with-at-least-32-chars!!';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('production startup secret validation', () => {
  it.each([
    ['missing or empty', ''],
    ['the hard-coded dev fallback', 'dev-secret-at-least-32-characters-long!!'],
    ['the .env.example placeholder', 'change-me-in-production-at-least-32-chars-long'],
    ['the .env.production.example placeholder', 'replace-with-at-least-32-random-characters'],
    ['the README quick-start sample', 'generate-at-least-32-random-characters'],
    ['a slightly edited placeholder', 'change-me-in-production-at-least-32-chars-long!!'],
    ['a too-short value', 'short-secret'],
  ])('rejects buildApp in production when JWT_SECRET is %s', async (_name, secret) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', secret);
    vi.stubEnv('DATABASE_URL', UNREACHABLE_DATABASE_URL);

    await expect(buildApp()).rejects.toThrow(/JWT_SECRET must be set in production/);
  });

  it('accepts a generated secret and builds the app', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', VALID_SECRET);

    const app = await buildApp();
    expect(app).toBeDefined();
    await app.close();
  });

  it('keeps development behavior when no secret is configured', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('JWT_SECRET', '');
    vi.stubEnv('DATABASE_URL', UNREACHABLE_DATABASE_URL);

    // Outside production the guard does not run: the same empty secret that
    // rejects in production builds fine in dev/test.
    const app = await buildApp();
    expect(app).toBeDefined();
    await app.close();
  });
});

describe('TRUST_PROXY configuration', () => {
  it('rejects the unrestricted true mode', async () => {
    vi.stubEnv('TRUST_PROXY', 'true');
    vi.stubEnv('DATABASE_URL', UNREACHABLE_DATABASE_URL);

    await expect(buildApp()).rejects.toThrow(/unrestricted trust of every hop/);
  });

  it('rejects numeric hop counts instead of silently failing closed', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    vi.stubEnv('DATABASE_URL', UNREACHABLE_DATABASE_URL);

    await expect(buildApp()).rejects.toThrow(/numeric hop counts are not supported/);
  });

  it('rejects an invalid allowlist entry loudly', async () => {
    vi.stubEnv('TRUST_PROXY', 'not-an-ip');
    vi.stubEnv('DATABASE_URL', UNREACHABLE_DATABASE_URL);

    await expect(buildApp()).rejects.toThrow(/invalid IP address/);
  });

  it('accepts the built-in private-range alias used by the Compose default', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('TRUST_PROXY', 'uniquelocal');

    // DATABASE_URL comes from the environment (the throwaway test database);
    // registration connecting proves the alias compiled into a valid trust list.
    const app = await buildApp();
    expect(app).toBeDefined();
    await app.close();
  });
});

describe('rate-limit client identity', () => {
  const RATE_LIMIT_MAX = 100;

  async function injectRepeatedly(app: Awaited<ReturnType<typeof buildApp>>, xff: string[]): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < RATE_LIMIT_MAX + 1; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { 'x-forwarded-for': xff[i % xff.length] },
      });
      statuses.push(res.statusCode);
    }
    return statuses;
  }

  it('keys on the direct peer by default and ignores client-supplied forwarding headers', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    // TRUST_PROXY unset: the restrictive default. Every request carries a
    // different client-supplied X-Forwarded-For but shares the direct peer's bucket.
    const app = await buildApp();
    try {
      const statuses = await injectRepeatedly(
        app,
        Array.from({ length: RATE_LIMIT_MAX + 1 }, (_, i) => `203.0.113.${i + 1}`),
      );
      expect(statuses.slice(0, RATE_LIMIT_MAX).every((s) => s === 401)).toBe(true);
      expect(statuses[RATE_LIMIT_MAX]).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('keys on the sanitized proxy-forwarded client IP when the proxy hop is trusted', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    // Shipped-chain shape: Caddy (the trusted hop) replaces client-supplied
    // forwarding headers, so the API sees one sanitized entry. Repeating the
    // same client IP exhausts that client's bucket.
    vi.stubEnv('TRUST_PROXY', '127.0.0.1');
    const app = await buildApp();
    try {
      const statuses = await injectRepeatedly(app, Array(RATE_LIMIT_MAX + 1).fill('203.0.113.9'));
      expect(statuses.slice(0, RATE_LIMIT_MAX).every((s) => s === 401)).toBe(true);
      expect(statuses[RATE_LIMIT_MAX]).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('exempts /health from the rate limit', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const app = await buildApp();
    try {
      for (let i = 0; i < RATE_LIMIT_MAX + 5; i++) {
        const res = await app.inject({ method: 'GET', url: '/health' });
        expect(res.statusCode).toBe(200);
      }
    } finally {
      await app.close();
    }
  });
});