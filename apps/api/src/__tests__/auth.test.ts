import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { buildApp } from '../index.js';
import { AuthService, EXPIRED_TOKEN_CLEANUP_INTERVAL_MS } from '../services/auth.service.js';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await app.prisma.taskTag.deleteMany();
  await app.prisma.task.deleteMany();
  await app.prisma.tag.deleteMany();
  await app.prisma.project.deleteMany();
  await app.prisma.refreshToken.deleteMany();
  await app.prisma.user.deleteMany();
});

describe('POST /api/auth/register', () => {
  it('creates user and returns tokens', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'test@test.com', password: 'password123', name: 'Test User' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.accessToken).toBeDefined();
    expect(body.user.email).toBe('test@test.com');
    expect(body.user.name).toBe('Test User');
    expect(body.user).not.toHaveProperty('passwordHash');
    expect(res.cookies.find(c => c.name === 'refreshToken')).toBeDefined();
  });

  it('rejects duplicate email', async () => {
    const payload = { email: 'dup@test.com', password: 'password123', name: 'Dup' };
    await app.inject({ method: 'POST', url: '/api/auth/register', payload });
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload });
    expect(res.statusCode).toBe(409);
  });

  it('rejects invalid input', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'bad', password: '123', name: '' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /api/auth/login', () => {
  beforeEach(async () => {
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'login@test.com', password: 'password123', name: 'Login' },
    });
  });

  it('returns tokens for valid credentials', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'login@test.com', password: 'password123' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().accessToken).toBeDefined();
  });

  it('rejects wrong password', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'login@test.com', password: 'wrong' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /api/auth/refresh', () => {
  it('issues new access token with valid refresh cookie', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'ref@test.com', password: 'password123', name: 'Ref' },
    });
    const cookie = reg.cookies.find(c => c.name === 'refreshToken');
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      cookies: { refreshToken: cookie!.value },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.accessToken).toBeDefined();
    expect(body.user).toEqual(expect.objectContaining({
      email: 'ref@test.com',
      name: 'Ref',
    }));
    expect(body.user).not.toHaveProperty('passwordHash');
  });
});

describe('GET /api/auth/session', () => {
  async function register(email: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password123', name: 'Session User' },
    });

    return {
      accessToken: response.json().accessToken as string,
      refreshToken: response.cookies.find(cookie => cookie.name === 'refreshToken')!.value,
    };
  }

  function checkSession(accessToken: string, refreshToken?: string) {
    return app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { authorization: `Bearer ${accessToken}` },
      cookies: refreshToken ? { refreshToken } : undefined,
    });
  }

  it('returns 204 for a valid access and refresh token pair without rotating it', async () => {
    const session = await register('session-valid@test.com');
    const tokensBefore = await app.prisma.refreshToken.findMany();

    const first = await checkSession(session.accessToken, session.refreshToken);
    const second = await checkSession(session.accessToken, session.refreshToken);
    const tokensAfter = await app.prisma.refreshToken.findMany();

    expect(first.statusCode).toBe(204);
    expect(second.statusCode).toBe(204);
    expect(first.cookies).toEqual([]);
    expect(tokensAfter).toEqual(tokensBefore);
  });

  it('returns 401 UNAUTHORIZED when the refresh cookie is missing', async () => {
    const session = await register('session-missing@test.com');

    const response = await checkSession(session.accessToken);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('UNAUTHORIZED');
  });

  it('returns 401 UNAUTHORIZED for an expired refresh token', async () => {
    const session = await register('session-expired@test.com');
    await app.prisma.refreshToken.update({
      where: { token: session.refreshToken },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });

    const response = await checkSession(session.accessToken, session.refreshToken);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('UNAUTHORIZED');
  });

  it('returns 401 UNAUTHORIZED for a deleted refresh token', async () => {
    const session = await register('session-deleted@test.com');
    await app.prisma.refreshToken.delete({ where: { token: session.refreshToken } });

    const response = await checkSession(session.accessToken, session.refreshToken);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('UNAUTHORIZED');
  });

  it('returns 401 UNAUTHORIZED when the tokens belong to different users', async () => {
    const first = await register('session-first@test.com');
    const second = await register('session-second@test.com');

    const response = await checkSession(first.accessToken, second.refreshToken);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('UNAUTHORIZED');
  });

  it('returns 401 UNAUTHORIZED for an invalid access token', async () => {
    const session = await register('session-access@test.com');

    const response = await checkSession('invalid-access-token', session.refreshToken);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('UNAUTHORIZED');
  });
});

describe('POST /api/auth/logout', () => {
  it('clears refresh token', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'out@test.com', password: 'password123', name: 'Out' },
    });
    const cookie = reg.cookies.find(c => c.name === 'refreshToken');
    const accessToken = reg.json().accessToken;
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${accessToken}` },
      cookies: { refreshToken: cookie!.value },
    });
    expect(res.statusCode).toBe(204);
  });
});

describe('AuthService.refresh rotation', () => {
  function storedToken() {
    return {
      id: 'tok-1',
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60_000),
      user: { id: 'user-1', email: 'r@test.com', name: 'R', createdAt: new Date() },
    };
  }

  // Simulates two tabs refreshing with the same token: the second transaction's
  // conditional delete finds the row already consumed by the first, so rotation
  // must degrade to 401 instead of issuing a second replacement.
  it('returns 401 when the token was concurrently consumed', async () => {
    const service = new AuthService(
      {
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({ refreshToken: { deleteMany: async () => ({ count: 0 }) } }),
        refreshToken: {
          findUnique: async () => storedToken(),
          deleteMany: async () => ({ count: 0 }),
        },
      } as unknown as PrismaClient,
      new TextEncoder().encode('test-secret-at-least-32-characters-long!!'),
    );
    await expect(service.refresh('tok-1')).rejects.toMatchObject({ statusCode: 401 });
  });

  it('consumes and issues the replacement inside one transaction', async () => {
    const operations: string[] = [];
    const service = new AuthService(
      {
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
          operations.push('transaction:begin');
          const result = await fn({
            refreshToken: {
              deleteMany: async () => {
                operations.push('transaction:deleteMany');
                return { count: 1 };
              },
              create: async () => {
                operations.push('transaction:create');
                return {};
              },
            },
          });
          operations.push('transaction:commit');
          return result;
        },
        refreshToken: {
          findUnique: async () => {
            operations.push('findUnique');
            return storedToken();
          },
          deleteMany: async () => {
            operations.push('cleanup');
            return { count: 0 };
          },
        },
      } as unknown as PrismaClient,
      new TextEncoder().encode('test-secret-at-least-32-characters-long!!'),
    );

    const result = await service.refresh('tok-1');

    expect(result.refreshToken).toHaveLength(128);
    expect(operations).toEqual([
      'findUnique',
      'cleanup',
      'transaction:begin',
      'transaction:deleteMany',
      'transaction:create',
      'transaction:commit',
    ]);
  });
});

describe('AuthService.refresh transaction rollback', () => {
  async function register(email: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password123', name: 'Rollback User' },
    });
    return {
      userId: response.json().user.id as string,
      refreshToken: response.cookies.find(cookie => cookie.name === 'refreshToken')!.value,
    };
  }

  it('keeps the original token when issuing the replacement fails at the database', async () => {
    const session = await register('rollback@test.com');
    // Force the replacement INSERT to fail at the database level with a probe
    // trigger (a REVOKE cannot: the connecting role owns the table, and owner
    // privileges are implicit). The interactive transaction must roll the
    // consumption back instead of destroying the session.
    await app.prisma.$executeRawUnsafe(
      `CREATE FUNCTION probe_block_refresh_insert() RETURNS trigger AS $fn$
       BEGIN
         RAISE EXCEPTION 'probe: refresh insert blocked';
       END
       $fn$ LANGUAGE plpgsql`,
    );
    await app.prisma.$executeRawUnsafe(
      `CREATE TRIGGER probe_refresh_insert BEFORE INSERT ON "RefreshToken"
       FOR EACH ROW EXECUTE FUNCTION probe_block_refresh_insert()`,
    );
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        cookies: { refreshToken: session.refreshToken },
      });
      expect(res.statusCode).toBe(500);
    } finally {
      await app.prisma.$executeRawUnsafe('DROP TRIGGER probe_refresh_insert ON "RefreshToken"');
      await app.prisma.$executeRawUnsafe('DROP FUNCTION probe_block_refresh_insert()');
    }

    const original = await app.prisma.refreshToken.findUnique({
      where: { token: session.refreshToken },
    });
    expect(original).not.toBeNull();

    // The rolled-back token still rotates the session normally.
    const retry = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      cookies: { refreshToken: session.refreshToken },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().accessToken).toBeDefined();
  });

  it('rotates with a single winner under concurrent refresh', async () => {
    const session = await register('concurrent@test.com');
    const [first, second] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        cookies: { refreshToken: session.refreshToken },
      }),
      app.inject({
        method: 'POST',
        url: '/api/auth/refresh',
        cookies: { refreshToken: session.refreshToken },
      }),
    ]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 401]);
    const tokens = await app.prisma.refreshToken.findMany({ where: { userId: session.userId } });
    expect(tokens).toHaveLength(1);
    expect(tokens[0].token).not.toBe(session.refreshToken);
  });
});

describe('refresh token cleanup', () => {
  it('removes expired tokens', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'cleanup@test.com', password: 'password123', name: 'Cleanup' },
    });
    await app.prisma.refreshToken.create({
      data: {
        token: 'expired-token',
        userId: reg.json().user.id,
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    // A fresh instance has no recent cleanup, so running it explicitly deletes
    // the expired row; the app instance schedules the same work off the
    // issuance path and rate-limits it to the configured interval.
    const service = new AuthService(
      app.prisma,
      new TextEncoder().encode('test-secret-at-least-32-characters-long!!'),
    );
    await service.cleanupExpiredTokens();

    const expired = await app.prisma.refreshToken.findUnique({ where: { token: 'expired-token' } });
    expect(expired).toBeNull();
  });

  it('rate-limits cleanup and never blocks token issuance', async () => {
    vi.useFakeTimers();
    try {
      let cleanupCalls = 0;
      const service = new AuthService(
        {
          refreshToken: {
            // Never settles: issuance must not wait for cleanup to finish.
            deleteMany: () => {
              cleanupCalls += 1;
              return new Promise(() => {});
            },
            create: async () => ({}),
          },
        } as unknown as PrismaClient,
        new TextEncoder().encode('test-secret-at-least-32-characters-long!!'),
      );

      const tokens = await service.generateTokens('user-1');
      expect(tokens.accessToken).toBeDefined();
      expect(tokens.refreshToken).toHaveLength(128);
      expect(cleanupCalls).toBe(1);

      await service.generateTokens('user-2');
      expect(cleanupCalls).toBe(1); // within the interval: skipped

      vi.setSystemTime(Date.now() + EXPIRED_TOKEN_CLEANUP_INTERVAL_MS + 1000);
      await service.generateTokens('user-3');
      expect(cleanupCalls).toBe(2); // interval elapsed: runs again
    } finally {
      vi.useRealTimers();
    }
  });
});
