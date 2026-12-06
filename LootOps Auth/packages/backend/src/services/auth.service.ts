import { prisma } from '../prisma/client.js';
import { hashPassword, verifyPassword, generateSecureToken, hashToken } from '../utils/crypto.js';
import { twoFactorService } from './two-factor.service.js';
import { emailService } from './email.service.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { UserStatus } from '@prisma/client';

export class TwoFactorRequiredError extends Error {
  public challengeToken: string;
  public methods: { totp: boolean; email: boolean; recovery?: boolean };
  public emailSent: boolean;
  constructor(challengeToken: string, methods: { totp: boolean; email: boolean; recovery?: boolean }, emailSent: boolean) {
    super('2FA_REQUIRED');
    this.challengeToken = challengeToken;
    this.methods = methods;
    this.emailSent = emailSent;
  }
}

export interface LoginOptions {
  email: string;
  password: string;
  totpCode?: string;
  emailOtpCode?: string;
  recoveryCode?: string;
  twoFactorCode?: string;
  twoFactorMethod?: 'totp' | 'email' | 'recovery';
  ipAddress?: string;
  userAgent?: string;
  clientId?: string;
}

export class AuthService {
  /**
   * Authenticate user with email and password
   */
  public async login(options: LoginOptions) {
    const email = options.email.trim().toLowerCase();

    const user = await prisma.user.findUnique({
      where: { email },
      include: {
        memberships: {
          include: { application: true },
        },
        roles: {
          include: { role: true },
        },
      },
    });

    // Timing attack mitigation: if user not found, perform dummy argon2 verify
    if (!user || !user.passwordHash) {
      await verifyPassword('$argon2id$v=19$m=65536,t=3,p=1$c29tZXNhbHQ$abcdefghijklmnopqrstuvwxyz1234567890', 'dummy');
      await this.logSecurityEvent('FAILED_LOGIN_UNKNOWN_USER', 'MEDIUM', { email, ip: options.ipAddress });
      throw new Error('Invalid email or password');
    }

    // Verify status
    if (user.status === UserStatus.SUSPENDED) {
      await this.logSecurityEvent('SUSPENDED_LOGIN_ATTEMPT', 'HIGH', { userId: user.id, email });
      throw new Error('This account has been suspended. Please contact support.');
    }

    if (user.status === UserStatus.DISABLED) {
      throw new Error('This account has been disabled.');
    }

    twoFactorService.checkLockout(user);

    const passwordValid = await verifyPassword(user.passwordHash, options.password);
    if (!passwordValid) {
      await twoFactorService.recordFailedAttempt(user.id);
      await this.logSecurityEvent('FAILED_LOGIN_BAD_PASSWORD', 'MEDIUM', { userId: user.id, email, ip: options.ipAddress });
      await prisma.auditLog.create({
        data: {
          userId: user.id,
          userEmail: email,
          action: 'user.login_failed',
          ipAddress: options.ipAddress,
          userAgent: options.userAgent,
        },
      });
      throw new Error('Invalid email or password');
    }

    if (!user.emailVerified && !user.isSuperAdmin) {
      throw new Error('Please verify your email address before signing in. Check your inbox for the verification link.');
    }

    const secondFactor = await twoFactorService.verifyLoginSecondFactor(
      user,
      {
        totpCode: options.totpCode,
        emailOtpCode: options.emailOtpCode,
        recoveryCode: options.recoveryCode,
        twoFactorCode: options.twoFactorCode,
        twoFactorMethod: options.twoFactorMethod,
      },
      options.ipAddress
    );
    if (!secondFactor.verified) {
      const challenge = await twoFactorService.createLoginChallenge(user, {
        clientId: options.clientId,
        ipAddress: options.ipAddress,
        userAgent: options.userAgent,
      });
      throw new TwoFactorRequiredError(challenge.challengeToken, challenge.methods, challenge.emailSent);
    }

    if (user.failedLoginAttempts > 0 || user.lockedUntil) {
      await twoFactorService.resetFailedAttempts(user.id);
    }

    // If specific client application is requested, verify user is authorized for this app
    if (options.clientId) {
      const app = await prisma.application.findUnique({
        where: { clientId: options.clientId },
      });

      if (!app) {
        throw new Error(`Application ${options.clientId} not found`);
      }

      // Super Admins have universal platform access
      if (!user.isSuperAdmin) {
        const membership = user.memberships.find((m) => m.applicationId === app.id);
        if (!membership || membership.status !== 'ACTIVE') {
          await this.logSecurityEvent('UNAUTHORIZED_APP_ACCESS_ATTEMPT', 'HIGH', {
            userId: user.id,
            clientId: options.clientId,
          });
          throw new Error('You are not authorized to access this application. Please request an invitation.');
        }
      }
    }

    // Create session
    const rawSessionToken = generateSecureToken(32);
    const tokenHash = hashToken(rawSessionToken);
    const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

    const session = await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash,
        ipAddress: options.ipAddress,
        userAgent: options.userAgent,
        expiresAt: sessionExpiresAt,
      },
    });

    const now = new Date();
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: now },
    });

    // Record login audit log
    await prisma.auditLog.create({
      data: {
        userId: user.id,
        userEmail: user.email,
        action: 'user.login_success',
        ipAddress: options.ipAddress,
        userAgent: options.userAgent,
        details: { clientId: options.clientId, sessionId: session.id },
      },
    });

    const allowedApps = user.memberships
      .filter((m) => m.status === 'ACTIVE' && m.application.status === 'ACTIVE')
      .map((m) => ({
        id: m.application.id,
        clientId: m.application.clientId,
        name: m.application.name,
      }));

    const matchedApp = options.clientId ? allowedApps.find((a) => a.clientId === options.clientId) : undefined;
    void emailService.sendLoginNotification({
      to: user.email,
      appName: matchedApp?.name || 'LootOps Auth',
      ipAddress: options.ipAddress,
      userAgent: options.userAgent,
    });

    return {
      sessionToken: rawSessionToken,
      session,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        status: user.status,
        isSuperAdmin: user.isSuperAdmin,
        twoFactorEnabled: user.twoFactorEnabled,
        emailOtpEnabled: user.emailOtpEnabled,
        twoFactorSetupRequired: !user.twoFactorEnabled && !user.emailOtpEnabled && (await twoFactorService.isRequiredForUser(user, options.clientId)),
        avatarUrl: user.avatarUrl,
        picture: user.avatarUrl,
        emailVerified: user.emailVerified,
        email_verified: Boolean(user.emailVerified),
        allowed: true,
        allowedApps,
        roles: user.roles.map((r) => r.role.slug),
        createdAt: user.createdAt,
        lastLoginAt: now,
      },
    };
  }

  /**
   * Complete a 2FA login challenge and issue an authenticated session
   */
  public async completeLoginChallenge(
    challengeToken: string,
    input: { method?: 'totp' | 'email' | 'recovery'; code: string },
    ipAddress?: string,
    userAgent?: string
  ) {
    const { user, clientId } = await twoFactorService.verifyLoginChallenge(challengeToken, input, ipAddress);

    const rawSessionToken = generateSecureToken(32);
    const tokenHash = hashToken(rawSessionToken);
    const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const session = await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash,
        ipAddress,
        userAgent,
        expiresAt: sessionExpiresAt,
      },
    });

    const now = new Date();
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: now },
    });

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        userEmail: user.email,
        action: 'user.login_success_2fa',
        ipAddress,
        userAgent,
        details: { clientId, method: input.method || 'auto', sessionId: session.id },
      },
    });

    const allowedApps = user.memberships
      .filter((m) => m.status === 'ACTIVE' && m.application.status === 'ACTIVE')
      .map((m) => ({
        id: m.application.id,
        clientId: m.application.clientId,
        name: m.application.name,
      }));

    const matchedApp = clientId ? allowedApps.find((a) => a.clientId === clientId) : undefined;
    void emailService.sendLoginNotification({
      to: user.email,
      appName: matchedApp?.name || 'LootOps Auth',
      ipAddress,
      userAgent,
    });

    return {
      sessionToken: rawSessionToken,
      session,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        status: user.status,
        isSuperAdmin: user.isSuperAdmin,
        twoFactorEnabled: user.twoFactorEnabled,
        emailOtpEnabled: user.emailOtpEnabled,
        avatarUrl: user.avatarUrl,
        picture: user.avatarUrl,
        emailVerified: user.emailVerified,
        email_verified: Boolean(user.emailVerified),
        allowed: true,
        allowedApps,
        roles: user.roles.map((r) => r.role.slug),
        createdAt: user.createdAt,
        lastLoginAt: now,
      },
    };
  }

  /**
   * Validate session token from cookie or header
   */
  public async validateSession(rawSessionToken: string) {
    if (!rawSessionToken) return null;

    const tokenHash = hashToken(rawSessionToken);
    const session = await prisma.session.findUnique({
      where: { tokenHash },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            status: true,
            isSuperAdmin: true,
            twoFactorEnabled: true,
            avatarUrl: true,
            emailVerified: true,
            createdAt: true,
            lastLoginAt: true,
            memberships: {
              where: { status: 'ACTIVE' },
              select: {
                application: {
                  select: { id: true, clientId: true, name: true, status: true },
                },
              },
            },
          },
        },
      },
    });

    if (!session || session.isRevoked) {
      return null;
    }

    if (new Date() > session.expiresAt) {
      return null;
    }

    if (session.user.status !== UserStatus.ACTIVE) {
      return null;
    }

    // Update last activity periodically (e.g. if older than 5 mins)
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
    if (session.lastActivityAt < fiveMinutesAgo) {
      prisma.session
        .update({
          where: { id: session.id },
          data: { lastActivityAt: new Date() },
        })
        .catch(() => {});
    }

    return { session, user: session.user };
  }

  /**
   * Revoke a single session (Logout)
   */
  public async revokeSession(rawSessionToken: string): Promise<void> {
    const tokenHash = hashToken(rawSessionToken);
    await prisma.session.updateMany({
      where: { tokenHash },
      data: { isRevoked: true },
    });
  }

  /**
   * Revoke all sessions for a user (Logout from all devices)
   */
  public async revokeAllUserSessions(userId: string): Promise<void> {
    await prisma.session.updateMany({
      where: { userId, isRevoked: false },
      data: { isRevoked: true },
    });

    // Also revoke all refresh tokens
    await prisma.refreshToken.updateMany({
      where: { userId, isRevoked: false },
      data: { isRevoked: true },
    });

    await prisma.auditLog.create({
      data: {
        userId,
        action: 'user.sessions_revoked_all',
      },
    });
  }

  /**
   * Initiate forgot password flow
   * MUST return generic message to prevent account enumeration!
   */
  public async requestPasswordReset(emailInput: string, ipAddress?: string): Promise<{ success: boolean; message: string }> {
    const email = emailInput.trim().toLowerCase();
    const genericResponse = {
      success: true,
      message: 'If an account exists with this email address, you will receive password reset instructions.',
    };

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || user.status !== UserStatus.ACTIVE) {
      // Generic return - do not disclose whether user exists
      return genericResponse;
    }

    // Invalidate existing reset tokens
    await prisma.passwordResetToken.deleteMany({
      where: { userId: user.id },
    });

    // Generate single-use token (1 hour expiration)
    const rawToken = generateSecureToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    const resetUrl = `${config.FRONTEND_URL}/reset-password?token=${rawToken}`;

    // Send email asynchronously
    emailService
      .sendTemplatedEmail({
        to: email,
        templateType: 'PASSWORD_RESET',
        variables: {
          appName: 'Authentication System',
          resetUrl,
          expiresInMinutes: '60',
        },
      })
      .catch((err) => {
        logger.error({ err, userId: user.id }, 'Failed to dispatch password reset email');
      });

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        userEmail: email,
        action: 'user.password_reset_requested',
        ipAddress,
      },
    });

    return genericResponse;
  }

  /**
   * Complete password reset using token
   */
  public async resetPassword(rawToken: string, newPassword: string, ipAddress?: string) {
    if (!newPassword || newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters long');
    }

    const tokenHash = hashToken(rawToken);

    return await prisma.$transaction(async (tx) => {
      const resetToken = await tx.passwordResetToken.findUnique({
        where: { tokenHash },
        include: { user: true },
      });

      if (!resetToken || resetToken.usedAt || resetToken.user.status !== UserStatus.ACTIVE) {
        throw new Error('Password reset token is invalid or has already been used');
      }

      if (new Date() > resetToken.expiresAt) {
        throw new Error('Password reset token has expired. Please request a new one.');
      }

      const claimedAt = new Date();
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: resetToken.id, usedAt: null, expiresAt: { gt: claimedAt } },
        data: { usedAt: claimedAt },
      });
      if (claimed.count !== 1) {
        throw new Error('Password reset token is invalid or has already been used');
      }

      const passwordHash = await hashPassword(newPassword);

      // Update password
      await tx.user.update({
        where: { id: resetToken.userId },
        data: { passwordHash },
      });

      // Revoke all existing sessions for security
      await tx.session.updateMany({
        where: { userId: resetToken.userId, isRevoked: false },
        data: { isRevoked: true },
      });

      // Audit log
      await tx.auditLog.create({
        data: {
          userId: resetToken.userId,
          userEmail: resetToken.user.email,
          action: 'user.password_reset_completed',
          ipAddress,
        },
      });

      // Dispatch security notification email
      emailService
        .sendTemplatedEmail({
          to: resetToken.user.email,
          templateType: 'PASSWORD_CHANGED',
          variables: {
            appName: 'Authentication System',
            changedAt: new Date().toUTCString(),
            ipAddress: ipAddress || 'Unknown',
          },
        })
        .catch(() => {});

      return { success: true };
    });
  }

  /**
   * Verify user email using a single-use verification token
   */
  public async verifyEmailToken(rawToken: string, ipAddress?: string) {
    const tokenHash = hashToken(rawToken);

    return await prisma.$transaction(async (tx) => {
      const tokenRecord = await tx.emailVerificationToken.findUnique({
        where: { tokenHash },
        include: { user: true },
      });

      if (!tokenRecord || tokenRecord.usedAt || tokenRecord.user.status !== UserStatus.ACTIVE) {
        throw new Error('Verification link is invalid or has already been used');
      }

      const claimedAt = new Date();
      if (claimedAt > tokenRecord.expiresAt) {
        throw new Error('Verification link has expired. Please request a new one.');
      }

      const claimed = await tx.emailVerificationToken.updateMany({
        where: { id: tokenRecord.id, usedAt: null, expiresAt: { gt: claimedAt } },
        data: { usedAt: claimedAt },
      });
      if (claimed.count !== 1) {
        throw new Error('Verification link is invalid or has already been used');
      }

      await tx.user.update({
        where: { id: tokenRecord.userId },
        data: { emailVerified: tokenRecord.user.emailVerified ?? claimedAt },
      });

      await tx.auditLog.create({
        data: {
          userId: tokenRecord.userId,
          userEmail: tokenRecord.user.email,
          action: 'user.email_verified',
          ipAddress,
        },
      });

      return { success: true, email: tokenRecord.email };
    });
  }

  /**
   * Change password for logged-in user
   */
  public async changePassword(userId: string, currentPassword: string, newPassword: string, ipAddress?: string) {
    if (!newPassword || newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters long');
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.passwordHash) {
      throw new Error('User not found or account has no password set');
    }

    const valid = await verifyPassword(user.passwordHash, currentPassword);
    if (!valid) {
      throw new Error('Current password is incorrect');
    }

    const newHash = await hashPassword(newPassword);
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash: newHash },
    });

    await prisma.auditLog.create({
      data: {
        userId,
        userEmail: user.email,
        action: 'user.password_changed',
        ipAddress,
      },
    });

    // Notify user of security change
    emailService
      .sendTemplatedEmail({
        to: user.email,
        templateType: 'PASSWORD_CHANGED',
        variables: {
          appName: 'Authentication System',
          changedAt: new Date().toUTCString(),
          ipAddress: ipAddress || 'Unknown',
        },
      })
      .catch(() => {});

    return { success: true };
  }

  /**
   * Log security event
   */
  public async logSecurityEvent(type: string, severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL', details?: Record<string, unknown>) {
    try {
      await prisma.securityEvent.create({
        data: {
          type,
          severity,
          details: details as any,
          ipAddress: details?.ip as string | undefined,
        },
      });
    } catch (err) {
      logger.error({ err }, 'Failed to record security event');
    }
  }
}

export const authService = new AuthService();
