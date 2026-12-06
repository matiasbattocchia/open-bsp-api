import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { config } from '../config/index.js';
import { prisma } from '../prisma/client.js';
import { decryptAtRest, encryptAtRest, generateSecureToken, hashToken, verifyPassword } from '../utils/crypto.js';
import { buildOtpAuthUri, generateTotpSecret, verifyTotpWithStep } from '../utils/totp.js';
import { emailService } from './email.service.js';

const EMAIL_OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const EMAIL_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CHALLENGE_ATTEMPTS = 5;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
const RECOVERY_CODE_COUNT = 10;

function hashOtp(userId: string, purpose: string, code: string): string {
  return hashToken(`otp:${userId}:${purpose}:${code.trim()}`);
}

function normalizeRecoveryCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashRecovery(userId: string, rawCode: string): string {
  return hashToken(`recovery:${userId}:${normalizeRecoveryCode(rawCode)}`);
}

function brandedSecurityHtml(title: string, bodyText: string, highlight?: string, footer?: string): string {
  return `
    <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; border: 1px solid #dbe5e5; border-radius: 14px; overflow: hidden; background: #ffffff;">
      <div style="background: #0c163e; color: #ffffff; padding: 16px 24px; border-top: 4px solid #60edb9; font-weight: bold; font-size: 16px;">
        LootOps Auth
      </div>
      <div style="padding: 24px;">
        <h2 style="margin: 0 0 12px; color: #0c163e; font-size: 20px;">${title}</h2>
        <p style="margin: 0 0 16px; color: #25334a; font-size: 15px; line-height: 1.6;">${bodyText}</p>
        ${
          highlight
            ? `<div style="font-size: 30px; font-weight: bold; letter-spacing: 6px; color: #076550; background: #effbf6; padding: 16px; text-align: center; border-radius: 8px; margin: 18px 0;">${highlight}</div>`
            : ''
        }
        <p style="margin: 16px 0 0; color: #526170; font-size: 13px; line-height: 1.5;">
          ${footer || 'If you did not perform this action, please change your password immediately and contact your administrator.'}
        </p>
      </div>
    </div>
  `;
}

export class TwoFactorService {
  public async getSecurityStatus(userId: string) {
    const [userTwoFactor, totpConfig, user, remainingRecoveryCodes] = await Promise.all([
      prisma.userTwoFactor.findUnique({ where: { userId } }),
      prisma.totpConfiguration.findUnique({
        where: { userId },
        select: { label: true, isVerified: true, updatedAt: true },
      }),
      prisma.user.findUnique({
        where: { id: userId },
        select: { twoFactorEnabled: true, emailOtpEnabled: true },
      }),
      prisma.recoveryCode.count({
        where: { userId, usedAt: null },
      }),
    ]);

    const totpEnabled = Boolean(userTwoFactor?.totpEnabled ?? user?.twoFactorEnabled);
    const emailOtpEnabled = Boolean(userTwoFactor?.emailOtpEnabled ?? user?.emailOtpEnabled);

    return {
      totpEnabled,
      emailOtpEnabled,
      enabled: totpEnabled || emailOtpEnabled,
      totpLabel: totpConfig?.label || 'Authenticator App',
      totpConfigured: Boolean(totpConfig?.isVerified),
      remainingRecoveryCodes,
      lastVerifiedAt: userTwoFactor?.lastVerifiedAt ?? null,
    };
  }

  public async isRequiredForUser(user: { id: string; isSuperAdmin: boolean }, clientId?: string): Promise<boolean> {
    const [userTf, adminSetting, app] = await Promise.all([
      prisma.userTwoFactor.findUnique({ where: { userId: user.id }, select: { enforceRequired: true } }),
      prisma.systemSetting.findUnique({ where: { key: 'require_admin_2fa' } }),
      clientId
        ? prisma.application.findUnique({ where: { clientId }, select: { requireTwoFactor: true } })
        : Promise.resolve(null),
    ]);

    if (userTf?.enforceRequired) return true;
    if (app?.requireTwoFactor) return true;
    if (user.isSuperAdmin && adminSetting?.value === 'true') return true;
    return false;
  }

  public checkLockout(user: { lockedUntil?: Date | null }, userTwoFactor?: { lockedUntil?: Date | null } | null) {
    const lockedUntil = userTwoFactor?.lockedUntil ?? user.lockedUntil;
    if (lockedUntil && new Date() < lockedUntil) {
      throw new Error('Too many failed attempts. Account temporarily locked for 15 minutes.');
    }
  }

  public async recordFailedAttempt(userId: string, email?: string, ipAddress?: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { failedLoginAttempts: true, email: true },
    });
    const nextAttempts = (user?.failedLoginAttempts ?? 0) + 1;
    const lockedUntil = nextAttempts >= MAX_FAILED_ATTEMPTS ? new Date(Date.now() + LOCKOUT_MS) : null;

    await Promise.all([
      prisma.user.update({
        where: { id: userId },
        data: {
          failedLoginAttempts: nextAttempts,
          ...(lockedUntil ? { lockedUntil } : {}),
        },
      }),
      prisma.userTwoFactor.upsert({
        where: { userId },
        update: {
          failedAttempts: nextAttempts,
          ...(lockedUntil ? { lockedUntil } : {}),
        },
        create: {
          userId,
          failedAttempts: nextAttempts,
          ...(lockedUntil ? { lockedUntil } : {}),
        },
      }),
    ]);

    if (nextAttempts >= 3) {
      await prisma.securityEvent.create({
        data: {
          userId,
          type: lockedUntil ? 'LOGIN_LOCKOUT' : 'SUSPICIOUS_2FA_ATTEMPTS',
          severity: lockedUntil ? 'HIGH' : 'MEDIUM',
          ipAddress,
          details: { userId, attempts: nextAttempts },
        },
      });

      const targetEmail = email || user?.email;
      if (targetEmail && (nextAttempts === 3 || lockedUntil)) {
        void emailService.sendCustomEmail({
          to: targetEmail,
          subject: 'Security Alert: Suspicious sign-in attempts on your LootOps Auth account',
          html: brandedSecurityHtml(
            'Suspicious verification attempts detected',
            `We detected ${nextAttempts} failed verification attempts on your account${ipAddress ? ` from IP ${ipAddress}` : ''}.${lockedUntil ? ' Your account has been temporarily locked for 15 minutes for your protection.' : ''}`
          ),
          text: `We detected ${nextAttempts} failed verification attempts on your LootOps Auth account.`,
          templateType: 'SECURITY_ALERT',
        });
      }
    }
  }

  public async resetFailedAttempts(userId: string) {
    await Promise.all([
      prisma.user.update({
        where: { id: userId },
        data: { failedLoginAttempts: 0, lockedUntil: null },
      }),
      prisma.userTwoFactor.updateMany({
        where: { userId },
        data: { failedAttempts: 0, lockedUntil: null, lastVerifiedAt: new Date() },
      }),
    ]);
  }

  public async generateRecoveryCodes(userId: string, email?: string): Promise<string[]> {
    const plainCodes: string[] = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
      const part1 = crypto.randomBytes(2).toString('hex').toUpperCase();
      const part2 = crypto.randomBytes(2).toString('hex').toUpperCase();
      plainCodes.push(`${part1}-${part2}`);
    }

    await prisma.$transaction(async (tx) => {
      await tx.recoveryCode.deleteMany({ where: { userId } });
      await tx.recoveryCode.createMany({
        data: plainCodes.map((code) => ({
          userId,
          codeHash: hashRecovery(userId, code),
        })),
      });
    });

    if (email) {
      void emailService.sendCustomEmail({
        to: email,
        subject: 'LootOps Auth: Recovery codes regenerated',
        html: brandedSecurityHtml(
          'Recovery codes regenerated',
          'A new set of 10 single-use recovery codes was generated for your account. All previous recovery codes have been invalidated.'
        ),
        text: 'New recovery codes were generated for your LootOps Auth account. Previous codes are now invalid.',
        templateType: 'SECURITY_ALERT',
      });
    }

    return plainCodes;
  }

  public async verifyStrongAccountAuth(
    userId: string,
    input: { password?: string; totpCode?: string; emailOtpCode?: string }
  ): Promise<boolean> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true },
    });

    if (input.password && user?.passwordHash) {
      if (await verifyPassword(user.passwordHash, input.password)) return true;
    }

    if (input.totpCode) {
      const totp = await prisma.totpConfiguration.findUnique({ where: { userId } });
      if (totp?.isVerified) {
        const secret = decryptAtRest(totp.secretEnc, config.APP_ENCRYPTION_KEY);
        const check = verifyTotpWithStep(secret, input.totpCode, totp.lastUsedStep);
        if (check.valid && check.step !== null) {
          await prisma.totpConfiguration.update({ where: { userId }, data: { lastUsedStep: check.step } });
          return true;
        }
      }
    }

    if (input.emailOtpCode) {
      if (await this.verifyEmailOtp(userId, 'SENSITIVE_ACTION', input.emailOtpCode)) return true;
    }

    return false;
  }

  public async verifyRecoveryCode(userId: string, rawCode: string): Promise<boolean> {
    const normalized = normalizeRecoveryCode(rawCode);
    if (normalized.length < 6) return false;

    const codeHash = hashRecovery(userId, normalized);
    const now = new Date();
    const record = await prisma.recoveryCode.findFirst({
      where: { userId, codeHash, usedAt: null },
      select: { id: true },
    });
    if (!record) return false;

    const claimed = await prisma.recoveryCode.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: now },
    });
    return claimed.count === 1;
  }

  public async setupTotp(userId: string, email: string, label = 'Authenticator App') {
    const cleanLabel = label.trim().slice(0, 60) || 'Authenticator App';
    const secret = generateTotpSecret();
    const otpauthUrl = buildOtpAuthUri(email, secret, 'LootOps Auth', cleanLabel);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl, { width: 220, margin: 1 });
    const encrypted = encryptAtRest(secret, config.APP_ENCRYPTION_KEY);

    await prisma.$transaction(async (tx) => {
      await tx.totpConfiguration.upsert({
        where: { userId },
        update: { label: cleanLabel, secretEnc: encrypted, isVerified: false, lastUsedStep: null },
        create: { userId, label: cleanLabel, secretEnc: encrypted, isVerified: false },
      });
      await tx.user.update({
        where: { id: userId },
        data: { twoFactorSecretEnc: encrypted, twoFactorEnabled: false },
      });
      await tx.userTwoFactor.upsert({
        where: { userId },
        update: { totpEnabled: false },
        create: { userId, totpEnabled: false },
      });
    });

    return { secret, otpauthUrl, qrCodeDataUrl, label: cleanLabel };
  }

  public async renameTotp(userId: string, email: string, label: string) {
    const cleanLabel = label.trim().slice(0, 60);
    if (!cleanLabel) throw new Error('Label cannot be empty');

    const existing = await prisma.totpConfiguration.findUnique({ where: { userId } });
    if (!existing) throw new Error('Authenticator app is not configured');

    await prisma.totpConfiguration.update({
      where: { userId },
      data: { label: cleanLabel },
    });

    await prisma.auditLog.create({
      data: { userId, userEmail: email, action: 'user.2fa_totp_renamed', details: { label: cleanLabel } },
    });

    return { label: cleanLabel };
  }

  public async enableTotp(userId: string, email: string, code: string) {
    const totpConfig = await prisma.totpConfiguration.findUnique({ where: { userId } });
    if (!totpConfig?.secretEnc) {
      throw new Error('2FA setup has not been started');
    }

    const secret = decryptAtRest(totpConfig.secretEnc, config.APP_ENCRYPTION_KEY);
    const check = verifyTotpWithStep(secret, code, totpConfig.lastUsedStep);
    if (!check.valid || check.step === null) {
      throw new Error('Invalid verification code');
    }

    await prisma.$transaction(async (tx) => {
      await tx.totpConfiguration.update({
        where: { userId },
        data: { isVerified: true, lastUsedStep: check.step },
      });
      await tx.user.update({
        where: { id: userId },
        data: { twoFactorEnabled: true },
      });
      await tx.userTwoFactor.upsert({
        where: { userId },
        update: { totpEnabled: true, lastVerifiedAt: new Date() },
        create: { userId, totpEnabled: true, lastVerifiedAt: new Date() },
      });
    });

    const existingRecoveryCount = await prisma.recoveryCode.count({
      where: { userId, usedAt: null },
    });
    const recoveryCodes = existingRecoveryCount === 0 ? await this.generateRecoveryCodes(userId) : undefined;

    await prisma.auditLog.create({
      data: { userId, userEmail: email, action: 'user.2fa_totp_enabled' },
    });

    void emailService.sendCustomEmail({
      to: email,
      subject: 'LootOps Auth: Authenticator App (TOTP) 2FA enabled',
      html: brandedSecurityHtml(
        'Authenticator App 2FA enabled',
        `Two-factor authentication via your Authenticator App (${totpConfig.label}) is now active on your account.`
      ),
      text: 'Authenticator App (TOTP) 2FA has been enabled on your LootOps Auth account.',
      templateType: 'SECURITY_ALERT',
    });

    return { enabled: true, recoveryCodes };
  }

  public async disableTotp(userId: string, email: string, code: string) {
    const totpConfig = await prisma.totpConfiguration.findUnique({ where: { userId } });
    if (!totpConfig?.isVerified) {
      throw new Error('Authenticator 2FA is not enabled');
    }

    const secret = decryptAtRest(totpConfig.secretEnc, config.APP_ENCRYPTION_KEY);
    const check = verifyTotpWithStep(secret, code, totpConfig.lastUsedStep);
    const valid = check.valid || (await this.verifyRecoveryCode(userId, code));
    if (!valid) {
      throw new Error('Invalid verification code');
    }

    await prisma.$transaction(async (tx) => {
      await tx.totpConfiguration.deleteMany({ where: { userId } });
      await tx.user.update({
        where: { id: userId },
        data: { twoFactorEnabled: false, twoFactorSecretEnc: null },
      });
      await tx.userTwoFactor.upsert({
        where: { userId },
        update: { totpEnabled: false },
        create: { userId, totpEnabled: false },
      });
    });

    await prisma.auditLog.create({
      data: { userId, userEmail: email, action: 'user.2fa_totp_disabled' },
    });

    void emailService.sendCustomEmail({
      to: email,
      subject: 'LootOps Auth: Authenticator App (TOTP) 2FA disabled',
      html: brandedSecurityHtml(
        'Authenticator App 2FA disabled',
        'Two-factor authentication via Authenticator App has been disabled on your account.'
      ),
      text: 'Authenticator App (TOTP) 2FA has been disabled on your LootOps Auth account.',
      templateType: 'SECURITY_ALERT',
    });

    return { enabled: false };
  }

  public async sendEmailOtp(
    userId: string,
    email: string,
    purpose: 'LOGIN' | 'ENABLE_EMAIL_OTP' | 'EMAIL_CHANGE' | 'SENSITIVE_ACTION' = 'LOGIN'
  ) {
    const now = new Date();
    const latest = await prisma.emailVerificationChallenge.findFirst({
      where: { userId, purpose, usedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      select: { resendAvailableAt: true },
    });

    if (latest && now < latest.resendAvailableAt) {
      const waitSec = Math.ceil((latest.resendAvailableAt.getTime() - now.getTime()) / 1000);
      throw new Error(`Please wait ${waitSec}s before requesting another code.`);
    }

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = hashOtp(userId, purpose, code);
    const expiresAt = new Date(Date.now() + EMAIL_OTP_TTL_MS);
    const resendAvailableAt = new Date(Date.now() + EMAIL_RESEND_COOLDOWN_MS);

    await prisma.$transaction(async (tx) => {
      await tx.emailVerificationChallenge.updateMany({
        where: { userId, purpose, usedAt: null },
        data: { usedAt: now },
      });
      await tx.emailVerificationChallenge.create({
        data: { userId, email, purpose, codeHash, expiresAt, resendAvailableAt },
      });
    });

    const subject = 'Your LootOps Auth 6-digit verification code';
    const html = brandedSecurityHtml(
      'Verification Code',
      'Use this 6-digit code to verify your identity. It expires in <strong>5 minutes</strong> and can only be used once.',
      code,
      "If you didn't request this code, you can safely ignore this email."
    );
    const text = `Your LootOps Auth verification code is: ${code}\n\nThis code expires in 5 minutes and can only be used once.`;

    await emailService.sendCustomEmail({ to: email, subject, html, text, templateType: 'EMAIL_OTP' });
    return { sent: true, expiresInSeconds: 300, resendCooldownSeconds: 60 };
  }

  public async verifyEmailOtp(
    userId: string,
    purpose: 'LOGIN' | 'ENABLE_EMAIL_OTP' | 'EMAIL_CHANGE' | 'SENSITIVE_ACTION',
    code: string
  ): Promise<boolean> {
    const normalized = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(normalized)) return false;

    const now = new Date();
    const active = await prisma.emailVerificationChallenge.findFirst({
      where: { userId, purpose, usedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    });
    if (!active || active.attempts >= MAX_CHALLENGE_ATTEMPTS) return false;

    const expectedHash = hashOtp(userId, purpose, normalized);
    if (active.codeHash !== expectedHash) {
      await prisma.emailVerificationChallenge.update({
        where: { id: active.id },
        data: { attempts: { increment: 1 } },
      });
      return false;
    }

    const claimed = await prisma.emailVerificationChallenge.updateMany({
      where: { id: active.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    return claimed.count === 1;
  }

  public async confirmEnableEmailOtp(userId: string, email: string, code: string) {
    const ok = await this.verifyEmailOtp(userId, 'ENABLE_EMAIL_OTP', code);
    if (!ok) {
      throw new Error('Invalid or expired email verification code');
    }

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { emailOtpEnabled: true },
      });
      await tx.userTwoFactor.upsert({
        where: { userId },
        update: { emailOtpEnabled: true, lastVerifiedAt: new Date() },
        create: { userId, emailOtpEnabled: true, lastVerifiedAt: new Date() },
      });
    });

    const existingRecoveryCount = await prisma.recoveryCode.count({
      where: { userId, usedAt: null },
    });
    const recoveryCodes = existingRecoveryCount === 0 ? await this.generateRecoveryCodes(userId) : undefined;

    await prisma.auditLog.create({
      data: { userId, userEmail: email, action: 'user.2fa_email_enabled' },
    });

    void emailService.sendCustomEmail({
      to: email,
      subject: 'LootOps Auth: Email OTP 2FA enabled',
      html: brandedSecurityHtml(
        'Email OTP 2FA enabled',
        'Two-factor authentication via 6-digit Email OTP is now active on your account.'
      ),
      text: 'Email OTP 2FA has been enabled on your LootOps Auth account.',
      templateType: 'SECURITY_ALERT',
    });

    return { enabled: true, recoveryCodes };
  }

  public async disableEmailOtp(userId: string, email: string) {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { emailOtpEnabled: false },
      });
      await tx.userTwoFactor.upsert({
        where: { userId },
        update: { emailOtpEnabled: false },
        create: { userId, emailOtpEnabled: false },
      });
    });

    await prisma.auditLog.create({
      data: { userId, userEmail: email, action: 'user.2fa_email_disabled' },
    });

    void emailService.sendCustomEmail({
      to: email,
      subject: 'LootOps Auth: Email OTP 2FA disabled',
      html: brandedSecurityHtml(
        'Email OTP 2FA disabled',
        'Two-factor authentication via Email OTP has been disabled on your account.'
      ),
      text: 'Email OTP 2FA has been disabled on your LootOps Auth account.',
      templateType: 'SECURITY_ALERT',
    });

    return { enabled: false };
  }

  public async startEmailChange(userId: string, newEmailRaw: string) {
    const newEmail = newEmailRaw.trim().toLowerCase();
    const existing = await prisma.user.findUnique({ where: { email: newEmail }, select: { id: true } });
    if (existing && existing.id !== userId) {
      throw new Error('Unable to use this email address');
    }

    return this.sendEmailOtp(userId, newEmail, 'EMAIL_CHANGE');
  }

  public async confirmEmailChange(userId: string, currentEmail: string, newEmailRaw: string, code: string) {
    const newEmail = newEmailRaw.trim().toLowerCase();
    const ok = await this.verifyEmailOtp(userId, 'EMAIL_CHANGE', code);
    if (!ok) {
      throw new Error('Invalid or expired verification code');
    }

    await prisma.user.update({
      where: { id: userId },
      data: { email: newEmail, emailVerified: new Date() },
    });

    await prisma.auditLog.create({
      data: { userId, userEmail: newEmail, action: 'user.email_changed', details: { previousEmail: currentEmail, newEmail } },
    });

    void emailService.sendCustomEmail({
      to: currentEmail,
      subject: 'LootOps Auth: Your account email was changed',
      html: brandedSecurityHtml(
        'Account email changed',
        `Your LootOps Auth email address was updated to <strong>${newEmail}</strong>.`
      ),
      text: `Your LootOps Auth email address was updated to ${newEmail}.`,
      templateType: 'SECURITY_ALERT',
    });

    return { email: newEmail };
  }

  public async createLoginChallenge(
    user: { id: string; email: string; twoFactorEnabled: boolean; emailOtpEnabled: boolean },
    options: { clientId?: string; ipAddress?: string; userAgent?: string }
  ) {
    const status = await this.getSecurityStatus(user.id);
    const methods = {
      totp: status.totpEnabled,
      email: status.emailOtpEnabled,
      recovery: true,
    };

    const rawToken = generateSecureToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);

    await prisma.twoFactorChallenge.create({
      data: {
        userId: user.id,
        tokenHash,
        clientId: options.clientId ?? null,
        methodsJson: methods,
        expiresAt,
        ipAddress: options.ipAddress ?? null,
        userAgent: options.userAgent ?? null,
      },
    });

    let emailSent = false;
    if (methods.email) {
      try {
        await this.sendEmailOtp(user.id, user.email, 'LOGIN');
        emailSent = true;
      } catch {
        // Cooldown active; existing valid OTP can still be used
      }
    }

    return {
      challengeToken: rawToken,
      expiresInSeconds: 300,
      methods,
      emailSent,
    };
  }

  public async resendChallengeEmailOtp(challengeToken: string) {
    const tokenHash = hashToken(challengeToken);
    const now = new Date();
    const challenge = await prisma.twoFactorChallenge.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, email: true } } },
    });

    if (!challenge || challenge.usedAt || now > challenge.expiresAt) {
      throw new Error('Authentication challenge is invalid or expired');
    }

    return this.sendEmailOtp(challenge.user.id, challenge.user.email, 'LOGIN');
  }

  public async verifyLoginChallenge(
    challengeToken: string,
    input: { method?: 'totp' | 'email' | 'recovery'; code: string },
    ipAddress?: string
  ) {
    const tokenHash = hashToken(challengeToken);
    const now = new Date();
    const challenge = await prisma.twoFactorChallenge.findUnique({
      where: { tokenHash },
      include: {
        user: {
          include: {
            memberships: { include: { application: true } },
            roles: { include: { role: true } },
          },
        },
      },
    });

    if (!challenge || challenge.usedAt || now > challenge.expiresAt) {
      throw new Error('Authentication challenge has expired. Please sign in again.');
    }

    if (challenge.attempts >= challenge.maxAttempts) {
      throw new Error('Too many failed verification attempts. Please sign in again.');
    }

    const user = challenge.user;
    this.checkLockout(user);

    const check = await this.verifyLoginSecondFactor(
      {
        id: user.id,
        email: user.email,
        twoFactorEnabled: user.twoFactorEnabled,
        twoFactorSecretEnc: user.twoFactorSecretEnc,
        emailOtpEnabled: user.emailOtpEnabled,
      },
      { twoFactorCode: input.code, twoFactorMethod: input.method },
      ipAddress
    );

    if (!check.verified) {
      await prisma.twoFactorChallenge.update({
        where: { id: challenge.id },
        data: { attempts: { increment: 1 } },
      });
      throw new Error('Invalid verification code');
    }

    const claimed = await prisma.twoFactorChallenge.updateMany({
      where: { id: challenge.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) {
      throw new Error('Authentication challenge has already been used');
    }

    await this.resetFailedAttempts(user.id);
    return { user, clientId: challenge.clientId || undefined };
  }

  public async verifyLoginSecondFactor(
    user: {
      id: string;
      email: string;
      twoFactorEnabled: boolean;
      twoFactorSecretEnc: string | null;
      emailOtpEnabled: boolean;
    },
    input: {
      totpCode?: string;
      emailOtpCode?: string;
      recoveryCode?: string;
      twoFactorCode?: string;
      twoFactorMethod?: 'totp' | 'email' | 'recovery';
    },
    ipAddress?: string
  ): Promise<{ verified: true } | { verified: false; methods: { totp: boolean; email: boolean }; emailSent: boolean }> {
    const status = await this.getSecurityStatus(user.id);
    const hasTotp = status.totpEnabled;
    const hasEmail = status.emailOtpEnabled;

    if (!hasTotp && !hasEmail) {
      return { verified: true };
    }

    const code = input.totpCode || input.emailOtpCode || input.recoveryCode || input.twoFactorCode;
    if (!code) {
      let emailSent = false;
      if (hasEmail) {
        try {
          await this.sendEmailOtp(user.id, user.email, 'LOGIN');
          emailSent = true;
        } catch {
          // Cooldown active
        }
      }
      return { verified: false, methods: { totp: hasTotp, email: hasEmail }, emailSent };
    }

    let valid = false;
    const method = input.twoFactorMethod;

    if ((method === 'totp' || input.totpCode || (!method && hasTotp)) && hasTotp) {
      const totpConfig = await prisma.totpConfiguration.findUnique({ where: { userId: user.id } });
      const enc = totpConfig?.secretEnc || user.twoFactorSecretEnc;
      if (enc) {
        const secret = decryptAtRest(enc, config.APP_ENCRYPTION_KEY);
        const check = verifyTotpWithStep(secret, code, totpConfig?.lastUsedStep);
        if (check.valid && check.step !== null) {
          valid = true;
          if (totpConfig) {
            await prisma.totpConfiguration.update({
              where: { userId: user.id },
              data: { lastUsedStep: check.step },
            });
          }
        }
      }
    }

    if (!valid && (method === 'email' || input.emailOtpCode || (!method && hasEmail)) && hasEmail) {
      if (await this.verifyEmailOtp(user.id, 'LOGIN', code)) valid = true;
    }

    if (!valid && (method === 'recovery' || input.recoveryCode || !method)) {
      if (await this.verifyRecoveryCode(user.id, code)) valid = true;
    }

    if (!valid) {
      await this.recordFailedAttempt(user.id, user.email, ipAddress);
      throw new Error('Invalid 2FA verification code');
    }

    return { verified: true };
  }
}

export const twoFactorService = new TwoFactorService();
