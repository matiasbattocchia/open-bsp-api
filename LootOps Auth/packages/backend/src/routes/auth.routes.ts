import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authService, TwoFactorRequiredError } from '../services/auth.service.js';
import { twoFactorService } from '../services/two-factor.service.js';
import { invitationService } from '../services/invitation.service.js';
import { socialAuthService } from '../services/social.service.js';
import { rbacService } from '../services/rbac.service.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { authLimiter } from '../middleware/rate-limit.middleware.js';
import { config } from '../config/index.js';
import { prisma } from '../prisma/client.js';
import { hashToken } from '../utils/crypto.js';
import { isOriginAllowed, resolveApplicationForRequest } from '../utils/origins.js';

export const authRouter = Router();

// GET /api/v1/auth/providers (Public endpoint for login UI button rendering)
authRouter.get('/providers', async (req: Request, res: Response) => {
  const providers = await socialAuthService.getEnabledProviders();
  res.json({ providers });
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  totpCode: z.string().optional(),
  emailOtpCode: z.string().optional(),
  recoveryCode: z.string().optional(),
  twoFactorCode: z.string().optional(),
  twoFactorMethod: z.enum(['totp', 'email', 'recovery']).optional(),
  clientId: z.string().optional(),
});

// POST /api/v1/auth/login
authRouter.post('/login', authLimiter, async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const origin = req.headers.origin;
    if (origin && !(await isOriginAllowed(origin, parsed.data.clientId))) {
      res.status(403).json({ error: 'This website is not authorized to sign in. Add its URL in Applications settings.' });
      return;
    }

    const targetApp = await resolveApplicationForRequest(origin, parsed.data.clientId);
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'];

    const result = await authService.login({
      email: parsed.data.email,
      password: parsed.data.password,
      totpCode: parsed.data.totpCode,
      emailOtpCode: parsed.data.emailOtpCode,
      recoveryCode: parsed.data.recoveryCode,
      twoFactorCode: parsed.data.twoFactorCode,
      twoFactorMethod: parsed.data.twoFactorMethod,
      clientId: parsed.data.clientId ?? targetApp?.clientId,
      ipAddress,
      userAgent,
    });

    // Set secure HTTP-only cookie
    res.cookie('auth_session', result.sessionToken, {
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
      domain: config.COOKIE_DOMAIN,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    // Retrieve user permissions
    const permissions = await rbacService.getUserPermissions(result.user.id);

    res.json({
      user: {
        ...result.user,
        permissions: Array.from(permissions),
      },
      sessionToken: result.sessionToken,
    });
  } catch (err: unknown) {
    if (err instanceof TwoFactorRequiredError) {
      res.status(403).json({
        error: 'Two-factor authentication code required',
        requires2FA: true,
        challengeToken: err.challengeToken,
        methods: err.methods,
        emailSent: err.emailSent,
      });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Invalid email or password';
    const status =
      msg.includes('suspended') ||
      msg.includes('authorized') ||
      msg.includes('verify your email') ||
      msg.includes('locked')
        ? 403
        : 401;
    res.status(status).json({ error: msg });
  }
});

// POST /api/v1/auth/logout
authRouter.post('/logout', requireAuth, async (req: Request, res: Response) => {
  if (req.sessionToken) {
    await authService.revokeSession(req.sessionToken);
  }

  res.clearCookie('auth_session', {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: 'lax',
    domain: config.COOKIE_DOMAIN,
    path: '/',
  });

  res.json({ success: true, message: 'Logged out successfully' });
});

// GET /api/v1/auth/me
authRouter.get('/me', requireAuth, async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const permissions = await rbacService.getUserPermissions(req.user.id);
  const clientId = typeof req.query.clientId === 'string' ? req.query.clientId : undefined;
  const memberships = (req.user as { memberships?: Array<{ application: { id: string; clientId: string; name: string; status: string } }> }).memberships ?? [];
  const allowedApps = memberships
    .filter((m) => m.application.status === 'ACTIVE')
    .map((m) => ({ id: m.application.id, clientId: m.application.clientId, name: m.application.name }));
  const allowed = req.user.isSuperAdmin || (clientId ? allowedApps.some((a) => a.clientId === clientId) : true);

  res.json({
    user: {
      ...req.user,
      picture: req.user.avatarUrl,
      email_verified: Boolean(req.user.emailVerified),
      allowed,
      allowedApps,
      permissions: Array.from(permissions),
    },
  });
});

authRouter.patch('/profile', requireAuth, async (req, res, next) => {
  const schema = z.object({
    name: z.string().trim().max(200),
    avatarUrl: z.string().trim().max(2048).url().refine((value) => {
      const url = URL.canParse(value) ? new URL(value) : null;
      return url?.protocol === 'https:' && !url.username && !url.password;
    }).nullable(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter a name up to 200 characters and a valid HTTPS image URL.' });
    return;
  }
  try {
    await prisma.user.update({ where: { id: req.user!.id }, data: { name: parsed.data.name || null, avatarUrl: parsed.data.avatarUrl } });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

authRouter.get('/sessions', requireAuth, async (req, res, next) => {
  try {
    if (req.sessionToken?.includes('.')) {
      res.json({ sessions: [] });
      return;
    }
    const current = hashToken(req.sessionToken!);
    const rows = await prisma.session.findMany({
      where: { userId: req.user!.id, isRevoked: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, ipAddress: true, createdAt: true, expiresAt: true, tokenHash: true },
    });
    res.json({ sessions: rows.map(({ tokenHash, ...row }) => ({ ...row, current: tokenHash === current })) });
  } catch (error) {
    next(error);
  }
});

authRouter.delete('/sessions/:id', requireAuth, async (req, res, next) => {
  try {
    const result = await prisma.session.updateMany({
      where: { id: req.params.id, userId: req.user!.id, isRevoked: false, tokenHash: { not: hashToken(req.sessionToken!) } },
      data: { isRevoked: true },
    });
    if (!result.count) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// POST /api/v1/auth/forgot-password
authRouter.post('/forgot-password', authLimiter, async (req: Request, res: Response) => {
  const schema = z.object({ email: z.string().email() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid email is required' });
    return;
  }

  const result = await authService.requestPasswordReset(parsed.data.email, req.ip);
  res.json(result);
});

// POST /api/v1/auth/reset-password
authRouter.post('/reset-password', authLimiter, async (req: Request, res: Response) => {
  const schema = z.object({
    token: z.string().min(1),
    password: z.string().min(8, 'Password must be at least 8 characters'),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const result = await authService.resetPassword(parsed.data.token, parsed.data.password, req.ip);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to reset password' });
  }
});

// POST /api/v1/auth/verify-email
authRouter.post('/verify-email', authLimiter, async (req: Request, res: Response) => {
  const schema = z.object({
    token: z.string().min(1),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Verification token is required' });
    return;
  }

  try {
    const result = await authService.verifyEmailToken(parsed.data.token, req.ip);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to verify email' });
  }
});

// GET /api/v1/auth/2fa/status
authRouter.get('/2fa/status', requireAuth, async (req: Request, res: Response) => {
  const status = await twoFactorService.getSecurityStatus(req.user!.id);
  res.json({ ...status, enabled: status.totpEnabled || status.emailOtpEnabled });
});

// POST /api/v1/auth/2fa/setup (and /2fa/totp/setup)
const handleTotpSetup = async (req: Request, res: Response) => {
  const label = typeof req.body?.label === 'string' ? req.body.label : undefined;
  const data = await twoFactorService.setupTotp(req.user!.id, req.user!.email, label);
  res.json(data);
};
authRouter.post('/2fa/setup', authLimiter, requireAuth, handleTotpSetup);
authRouter.post('/2fa/totp/setup', authLimiter, requireAuth, handleTotpSetup);

// POST /api/v1/auth/2fa/totp/rename
authRouter.post('/2fa/totp/rename', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const schema = z.object({ label: z.string().min(1).max(60) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Label (1-60 characters) is required' });
    return;
  }
  try {
    const result = await twoFactorService.renameTotp(req.user!.id, req.user!.email, parsed.data.label);
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to rename authenticator' });
  }
});

// POST /api/v1/auth/2fa/enable (and /2fa/totp/enable)
const handleTotpEnable = async (req: Request, res: Response) => {
  const schema = z.object({ code: z.string().min(6) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: '6-digit verification code is required' });
    return;
  }

  try {
    const result = await twoFactorService.enableTotp(req.user!.id, req.user!.email, parsed.data.code);
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to enable 2FA' });
  }
};
authRouter.post('/2fa/enable', authLimiter, requireAuth, handleTotpEnable);
authRouter.post('/2fa/totp/enable', authLimiter, requireAuth, handleTotpEnable);

// POST /api/v1/auth/2fa/disable (and /2fa/totp/disable)
const handleTotpDisable = async (req: Request, res: Response) => {
  const schema = z.object({ code: z.string().min(6) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: '6-digit verification code or recovery code is required' });
    return;
  }

  try {
    const result = await twoFactorService.disableTotp(req.user!.id, req.user!.email, parsed.data.code);
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to disable 2FA' });
  }
};
authRouter.post('/2fa/disable', authLimiter, requireAuth, handleTotpDisable);
authRouter.post('/2fa/totp/disable', authLimiter, requireAuth, handleTotpDisable);

// POST /api/v1/auth/2fa/email/send
authRouter.post('/2fa/email/send', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const result = await twoFactorService.sendEmailOtp(req.user!.id, req.user!.email, 'ENABLE_EMAIL_OTP');
  res.json(result);
});

// POST /api/v1/auth/2fa/email/enable
authRouter.post('/2fa/email/enable', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const schema = z.object({ code: z.string().min(6) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: '6-digit verification code is required' });
    return;
  }

  try {
    const result = await twoFactorService.confirmEnableEmailOtp(req.user!.id, req.user!.email, parsed.data.code);
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to enable Email OTP' });
  }
});

// POST /api/v1/auth/2fa/email/disable
authRouter.post('/2fa/email/disable', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const result = await twoFactorService.disableEmailOtp(req.user!.id, req.user!.email);
  res.json({ success: true, ...result });
});

// POST /api/v1/auth/2fa/recovery-codes/regenerate
authRouter.post('/2fa/recovery-codes/regenerate', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const schema = z.object({
    password: z.string().optional(),
    totpCode: z.string().optional(),
    emailOtpCode: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid verification payload' });
    return;
  }

  const verified = await twoFactorService.verifyStrongAccountAuth(req.user!.id, parsed.data);
  if (!verified) {
    res.status(403).json({
      error: 'Please verify your current password, Authenticator code, or Email OTP to regenerate recovery codes.',
    });
    return;
  }

  const recoveryCodes = await twoFactorService.generateRecoveryCodes(req.user!.id, req.user!.email);
  res.json({ success: true, recoveryCodes });
});

// POST /api/v1/auth/2fa/sensitive-otp
authRouter.post('/2fa/sensitive-otp', authLimiter, requireAuth, async (req: Request, res: Response) => {
  try {
    const result = await twoFactorService.sendEmailOtp(req.user!.id, req.user!.email, 'SENSITIVE_ACTION');
    res.json(result);
  } catch (err: unknown) {
    res.status(429).json({ error: err instanceof Error ? err.message : 'Please wait before requesting another code' });
  }
});

// POST /api/v1/auth/2fa/email/change/start
authRouter.post('/2fa/email/change/start', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const schema = z.object({ newEmail: z.string().email() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid email address is required' });
    return;
  }
  try {
    const result = await twoFactorService.startEmailChange(req.user!.id, parsed.data.newEmail);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start email change' });
  }
});

// POST /api/v1/auth/2fa/email/change/confirm
authRouter.post('/2fa/email/change/confirm', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const schema = z.object({ newEmail: z.string().email(), code: z.string().min(6) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid email and 6-digit code are required' });
    return;
  }
  try {
    const result = await twoFactorService.confirmEmailChange(req.user!.id, req.user!.email, parsed.data.newEmail, parsed.data.code);
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to change email' });
  }
});

// POST /api/v1/auth/2fa/challenge/verify
authRouter.post('/2fa/challenge/verify', authLimiter, async (req: Request, res: Response) => {
  const schema = z.object({
    challengeToken: z.string().min(1),
    method: z.enum(['totp', 'email', 'recovery']).optional(),
    code: z.string().min(1),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'challengeToken and code are required' });
    return;
  }

  try {
    const result = await authService.completeLoginChallenge(
      parsed.data.challengeToken,
      { method: parsed.data.method, code: parsed.data.code },
      req.ip,
      req.headers['user-agent']
    );

    res.cookie('auth_session', result.sessionToken, {
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
      domain: config.COOKIE_DOMAIN,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    const permissions = await rbacService.getUserPermissions(result.user.id);
    res.json({
      user: {
        ...result.user,
        permissions: Array.from(permissions),
      },
      sessionToken: result.sessionToken,
    });
  } catch (err: unknown) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Verification failed' });
  }
});

// POST /api/v1/auth/2fa/challenge/resend
authRouter.post('/2fa/challenge/resend', authLimiter, async (req: Request, res: Response) => {
  const schema = z.object({ challengeToken: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'challengeToken is required' });
    return;
  }

  try {
    const result = await twoFactorService.resendChallengeEmailOtp(parsed.data.challengeToken);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Could not resend code' });
  }
});

// POST /api/v1/auth/change-password
authRouter.post('/change-password', authLimiter, requireAuth, async (req: Request, res: Response) => {
  const schema = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8, 'Password must be at least 8 characters'),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const result = await authService.changePassword(
      req.user!.id,
      parsed.data.currentPassword,
      parsed.data.newPassword,
      req.ip
    );
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to change password' });
  }
});

// GET /api/v1/auth/invitation/validate
authRouter.get('/invitation/validate', async (req: Request, res: Response) => {
  const token = req.query.token as string;
  if (!token) {
    res.status(400).json({ error: 'Invitation token is required' });
    return;
  }

  const result = await invitationService.validateInvitationToken(token);
  if (!result.valid) {
    res.status(400).json(result);
    return;
  }

  res.json(result);
});

// POST /api/v1/auth/invitation/accept
authRouter.post('/invitation/accept', async (req: Request, res: Response) => {
  const schema = z.object({
    token: z.string().min(1),
    password: z.string().min(8, 'Password must be at least 8 characters'),
    name: z.string().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const accepted = await invitationService.acceptInvitationWithPassword(
      parsed.data.token,
      parsed.data.password,
      parsed.data.name
    );

    // Auto-login newly registered user
    const loginResult = await authService.login({
      email: accepted.email,
      password: parsed.data.password,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.cookie('auth_session', loginResult.sessionToken, {
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
      domain: config.COOKIE_DOMAIN,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    res.json({
      success: true,
      user: loginResult.user,
      sessionToken: loginResult.sessionToken,
    });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to accept invitation' });
  }
});

// GET /api/v1/auth/social/google
authRouter.get('/social/google', (req: Request, res: Response) => {
  try {
    const state = (req.query.state as string) || (req.query.clientId as string) || 'default';
    const redirectUri = new URL('/api/v1/auth/social/google/callback', config.FRONTEND_URL).href;
    const url = socialAuthService.getGoogleAuthUrl(state, redirectUri);
    res.redirect(url);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Google OAuth failed to initialize' });
  }
});

// GET /api/v1/auth/social/google/callback
authRouter.get('/social/google/callback', async (req: Request, res: Response) => {
  const code = req.query.code as string;
  const state = req.query.state as string;
  const redirectUri = new URL('/api/v1/auth/social/google/callback', config.FRONTEND_URL).href;

  if (!code) {
    res.redirect(`${config.FRONTEND_URL}/login?error=google_auth_canceled`);
    return;
  }

  try {
    const profile = await socialAuthService.handleGoogleCallback(code, redirectUri);
    const targetClientId = state !== 'default' ? state : undefined;

    const result = await socialAuthService.processSocialLogin(profile, targetClientId);

    res.cookie('auth_session', result.sessionToken, {
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
      domain: config.COOKIE_DOMAIN,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    res.redirect(`${config.FRONTEND_URL}/dashboard`);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Social authentication failed';
    res.redirect(`${config.FRONTEND_URL}/login?error=${encodeURIComponent(errMsg)}`);
  }
});

// GET /api/v1/auth/social/github
authRouter.get('/social/github', (req: Request, res: Response) => {
  try {
    const state = (req.query.state as string) || (req.query.clientId as string) || 'default';
    const redirectUri = new URL('/api/v1/auth/social/github/callback', config.FRONTEND_URL).href;
    const url = socialAuthService.getGithubAuthUrl(state, redirectUri);
    res.redirect(url);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'GitHub OAuth failed to initialize' });
  }
});

// GET /api/v1/auth/social/github/callback
authRouter.get('/social/github/callback', async (req: Request, res: Response) => {
  const code = req.query.code as string;
  const state = req.query.state as string;
  const redirectUri = new URL('/api/v1/auth/social/github/callback', config.FRONTEND_URL).href;

  if (!code) {
    res.redirect(`${config.FRONTEND_URL}/login?error=github_auth_canceled`);
    return;
  }

  try {
    const profile = await socialAuthService.handleGithubCallback(code, redirectUri);
    const targetClientId = state !== 'default' ? state : undefined;

    const result = await socialAuthService.processSocialLogin(profile, targetClientId);

    res.cookie('auth_session', result.sessionToken, {
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
      domain: config.COOKIE_DOMAIN,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    res.redirect(`${config.FRONTEND_URL}/dashboard`);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Social authentication failed';
    res.redirect(`${config.FRONTEND_URL}/login?error=${encodeURIComponent(errMsg)}`);
  }
});
