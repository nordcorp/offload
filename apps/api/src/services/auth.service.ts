import { hash, compare } from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';
import { randomBytes } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import type { RegisterInput, LoginInput } from '@offload/shared';

const SALT_ROUNDS = 12;
const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Expired-token cleanup runs at most this often per process, off the request path.
export const EXPIRED_TOKEN_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
// bcrypt hash of a random password; login compares against it when the email
// is unknown so response time does not reveal whether an account exists.
const DUMMY_PASSWORD_HASH = '$2b$12$DzTVsLj0RuTDV.V5/QHt6u9ijau6JMCD06WmRiBILJqJERInq3ks.';

export class AuthService {
  private lastExpiredTokenCleanupAt = 0;

  constructor(
    private prisma: PrismaClient,
    private jwtSecret: Uint8Array,
  ) {}

  async register(input: RegisterInput) {
    const passwordHash = await hash(input.password, SALT_ROUNDS);
    const user = await this.prisma.user.create({
      data: { email: input.email, passwordHash, name: input.name },
    });
    const tokens = await this.generateTokens(user.id);
    return { user: this.sanitizeUser(user), ...tokens };
  }

  async login(input: LoginInput) {
    const user = await this.prisma.user.findUnique({ where: { email: input.email } });
    const passwordValid = await compare(input.password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !passwordValid) {
      throw Object.assign(new Error('Invalid credentials'), { statusCode: 401 });
    }
    const tokens = await this.generateTokens(user.id);
    return { user: this.sanitizeUser(user), ...tokens };
  }

  async refresh(refreshToken: string) {
    const stored = await this.prisma.refreshToken.findUnique({
      where: { token: refreshToken },
      include: { user: true },
    });
    if (!stored || stored.expiresAt < new Date()) {
      throw Object.assign(new Error('Invalid refresh token'), { statusCode: 401 });
    }

    // Precompute the replacement outside the transaction so signing cost is
    // not held inside it. Cleanup stays outside the rotation transaction too.
    void this.cleanupExpiredTokens();
    const accessToken = await this.signAccessToken(stored.userId);
    const replacementToken = randomBytes(64).toString('hex');
    const replacementExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

    // Atomic rotation with a single winner: the conditional delete inside the
    // interactive transaction lets exactly one concurrent caller through. If
    // anything fails (or the process dies), the transaction rolls back and the
    // original token survives; a token already deleted by logout can never be
    // resurrected because consume and insert share one transaction.
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.refreshToken.deleteMany({ where: { id: stored.id } });
      if (count === 0) {
        throw Object.assign(new Error('Invalid refresh token'), { statusCode: 401 });
      }
      await tx.refreshToken.create({
        data: { token: replacementToken, userId: stored.userId, expiresAt: replacementExpiresAt },
      });
    });

    return { user: this.sanitizeUser(stored.user), accessToken, refreshToken: replacementToken };
  }

  async logout(refreshToken: string) {
    await this.prisma.refreshToken.deleteMany({ where: { token: refreshToken } });
  }

  async verifySession(refreshToken: string, userId: string): Promise<boolean> {
    const stored = await this.prisma.refreshToken.findUnique({
      where: { token: refreshToken },
      select: { userId: true, expiresAt: true },
    });

    return Boolean(
      stored &&
      stored.userId === userId &&
      stored.expiresAt >= new Date(),
    );
  }

  /**
   * Deletes expired refresh tokens so they do not accumulate forever.
   * Best-effort and rate-limited: failures are swallowed and the next attempt
   * happens at the following interval. Never awaited on the issuance path.
   */
  async cleanupExpiredTokens(): Promise<void> {
    const now = Date.now();
    if (now - this.lastExpiredTokenCleanupAt < EXPIRED_TOKEN_CLEANUP_INTERVAL_MS) return;
    this.lastExpiredTokenCleanupAt = now;
    try {
      await this.prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date(now) } } });
    } catch {
      // Cleanup is opportunistic; a failed attempt simply retries later.
    }
  }

  async generateTokens(userId: string) {
    // Fire-and-forget: keeps recurring cleanup out of the issuance critical path.
    void this.cleanupExpiredTokens();
    const accessToken = await this.signAccessToken(userId);
    const refreshToken = randomBytes(64).toString('hex');
    await this.prisma.refreshToken.create({
      data: { token: refreshToken, userId, expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS) },
    });
    return { accessToken, refreshToken };
  }

  private async signAccessToken(userId: string): Promise<string> {
    return new SignJWT({ userId })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime(ACCESS_TOKEN_TTL)
      .setIssuedAt()
      .sign(this.jwtSecret);
  }

  async verifyAccessToken(token: string): Promise<{ userId: string }> {
    const { payload } = await jwtVerify(token, this.jwtSecret);
    return { userId: payload.userId as string };
  }

  private sanitizeUser(user: { id: string; email: string; name: string; createdAt: Date }) {
    return { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt.toISOString() };
  }
}