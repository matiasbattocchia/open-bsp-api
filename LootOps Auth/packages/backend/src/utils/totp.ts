import * as OTPAuth from 'otpauth';

export function generateTotpSecret(bytes = 20): string {
  return new OTPAuth.Secret({ size: bytes }).base32;
}

export function buildOtpAuthUri(
  email: string,
  secretBase32: string,
  issuer = 'LootOps Auth',
  label?: string
): string {
  const totp = new OTPAuth.TOTP({
    issuer,
    label: label ? `${email} (${label})` : email,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.toString();
}

export function computeTotpCode(secretBase32: string): string {
  const totp = new OTPAuth.TOTP({
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.generate();
}

export function verifyTotpWithStep(
  secretBase32: string,
  code: string,
  lastUsedStep?: number | null,
  window = 1
): { valid: boolean; step: number | null } {
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false, step: null };
  }

  const totp = new OTPAuth.TOTP({
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });

  const delta = totp.validate({ token: normalized, window });
  if (delta === null) {
    return { valid: false, step: null };
  }

  const currentStep = Math.floor(Date.now() / 1000 / 30);
  const matchedStep = currentStep + delta;

  // Replay prevention: reject if this 30-second step (or a newer one) was already used
  if (typeof lastUsedStep === 'number' && matchedStep <= lastUsedStep) {
    return { valid: false, step: null };
  }

  return { valid: true, step: matchedStep };
}

export function verifyTotpCode(secretBase32: string, code: string, window = 1): boolean {
  return verifyTotpWithStep(secretBase32, code, null, window).valid;
}
