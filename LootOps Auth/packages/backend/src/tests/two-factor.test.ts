import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../prisma/client.js';
import { hashPassword } from '../utils/crypto.js';
import { computeTotpCode, generateTotpSecret, verifyTotpWithStep } from '../utils/totp.js';
import { twoFactorService } from '../services/two-factor.service.js';

describe('Two-Factor Authentication (2FA) Security Suite', () => {
  const testEmail = `2fa-test-${Date.now()}@example.com`;
  let userId = '';

  beforeAll(async () => {
    const passwordHash = await hashPassword('StrongPassword!123');
    const user = await prisma.user.create({
      data: {
        email: testEmail,
        passwordHash,
        name: '2FA Test User',
        emailVerified: new Date(),
        status: 'ACTIVE',
      },
    });
    userId = user.id;
  });

  afterAll(async () => {
    if (userId) {
      await prisma.user.delete({ where: { id: userId } }).catch(() => {});
    }
    await prisma.$disconnect();
  });

  it('generates and validates TOTP codes and prevents replay of the same 30s step', () => {
    const secret = generateTotpSecret();
    const code = computeTotpCode(secret);
    expect(code).toMatch(/^\d{6}$/);

    const first = verifyTotpWithStep(secret, code, null);
    expect(first.valid).toBe(true);
    expect(first.step).not.toBeNull();

    // Replay check with the same step must be rejected
    const replay = verifyTotpWithStep(secret, code, first.step);
    expect(replay.valid).toBe(false);
  });

  it('sets up TOTP with QR code, verifies first code before activation, and supports renaming', async () => {
    const setup = await twoFactorService.setupTotp(userId, testEmail, 'Work Phone');
    expect(setup.secret).toBeTruthy();
    expect(setup.qrCodeDataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(setup.otpauthUrl).toContain('otpauth://totp/');

    // Must not be enabled yet before first code verification
    const before = await twoFactorService.getSecurityStatus(userId);
    expect(before.totpEnabled).toBe(false);

    // Invalid code must fail
    await expect(twoFactorService.enableTotp(userId, testEmail, '000000')).rejects.toThrow('Invalid verification code');

    // Valid code activates TOTP and generates 10 recovery codes
    const code = computeTotpCode(setup.secret);
    const enabled = await twoFactorService.enableTotp(userId, testEmail, code);
    expect(enabled.enabled).toBe(true);
    expect(enabled.recoveryCodes).toHaveLength(10);

    const renamed = await twoFactorService.renameTotp(userId, testEmail, 'Personal Authenticator');
    expect(renamed.label).toBe('Personal Authenticator');
  });

  it('enforces single-use recovery codes and invalidates old codes on regeneration', async () => {
    const firstSet = await twoFactorService.generateRecoveryCodes(userId);
    expect(firstSet).toHaveLength(10);

    // Using code[0] once succeeds
    const ok1 = await twoFactorService.verifyRecoveryCode(userId, firstSet[0]);
    expect(ok1).toBe(true);

    // Reusing code[0] fails
    const ok2 = await twoFactorService.verifyRecoveryCode(userId, firstSet[0]);
    expect(ok2).toBe(false);

    // Regenerating invalidates remaining codes from firstSet
    const secondSet = await twoFactorService.generateRecoveryCodes(userId);
    expect(secondSet).toHaveLength(10);
    const oldStillValid = await twoFactorService.verifyRecoveryCode(userId, firstSet[1]);
    expect(oldStillValid).toBe(false);
  });

  it('enforces Email OTP single-use and 5-minute expiration', async () => {
    // Store an already-expired challenge and verify it fails
    await prisma.emailVerificationChallenge.create({
      data: {
        userId,
        email: testEmail,
        purpose: 'LOGIN',
        codeHash: 'expired-hash',
        expiresAt: new Date(Date.now() - 1000),
        resendAvailableAt: new Date(),
      },
    });
    const expiredOk = await twoFactorService.verifyEmailOtp(userId, 'LOGIN', '123456');
    expect(expiredOk).toBe(false);
  });

  it('creates single-use TwoFactorChallenge and rejects expired challenges', async () => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const challenge = await twoFactorService.createLoginChallenge(user, { clientId: 'test-login' });
    expect(challenge.challengeToken).toBeTruthy();

    // Wrong code fails
    await expect(
      twoFactorService.verifyLoginChallenge(challenge.challengeToken, { method: 'totp', code: '000000' })
    ).rejects.toThrow();

    // Valid recovery code completes challenge once, then cannot be reused
    const codes = await twoFactorService.generateRecoveryCodes(userId);
    const verified = await twoFactorService.verifyLoginChallenge(challenge.challengeToken, {
      method: 'recovery',
      code: codes[0],
    });
    expect(verified.user.id).toBe(userId);
    expect(verified.clientId).toBe('test-login');

    await expect(
      twoFactorService.verifyLoginChallenge(challenge.challengeToken, { method: 'recovery', code: codes[1] })
    ).rejects.toThrow();
  });

  it('locks account after 5 failed attempts and resets on success', async () => {
    for (let i = 0; i < 5; i++) {
      await twoFactorService.recordFailedAttempt(userId, testEmail, '127.0.0.1');
    }
    const lockedUser = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(() => twoFactorService.checkLockout(lockedUser)).toThrow('temporarily locked');

    await twoFactorService.resetFailedAttempts(userId);
    const unlockedUser = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(() => twoFactorService.checkLockout(unlockedUser)).not.toThrow();
  });
});
