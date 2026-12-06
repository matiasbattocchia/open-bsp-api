import { Router, type NextFunction, type Request, type Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { config } from '../config/index.js';
import { isOriginAllowed, resolveApplicationForRequest } from '../utils/origins.js';
import { prisma } from '../prisma/client.js';
import { authService } from '../services/auth.service.js';
import { emailService } from '../services/email.service.js';
import { generateSecureToken, hashPassword, hashToken, verifyPassword } from '../utils/crypto.js';
import { twoFactorService } from '../services/two-factor.service.js';
import { authLimiter } from '../middleware/rate-limit.middleware.js';

const jwtKey = new TextEncoder().encode(config.SESSION_SECRET);

function formatProfile(user: {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  emailVerified?: Date | null;
  isSuperAdmin: boolean;
  status: string;
  createdAt: Date;
  lastLoginAt: Date | null;
  metadata: unknown;
}) {
  return {
    uid: user.id,
    email: user.email,
    emailVerified: user.emailVerified ? user.emailVerified.toISOString() : null,
    email_verified: Boolean(user.emailVerified),
    name: user.name,
    avatar: user.avatarUrl,
    picture: user.avatarUrl,
    role: user.isSuperAdmin ? 'admin' : 'user',
    status: user.status,
    createdAt: user.createdAt.toISOString(),
    lastLogin: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
    metadata: user.metadata ?? {},
  };
}

async function signUserJwt(user: { id: string; email: string; isSuperAdmin: boolean }): Promise<string> {
  return new SignJWT({
    uid: user.id,
    email: user.email,
    role: user.isSuperAdmin ? 'admin' : 'user',
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(jwtKey);
}

async function requireJwtAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authorization: Bearer <token> header required' });
    return;
  }

  const token = authHeader.slice(7).trim();
  try {
    const { payload } = await jwtVerify(token, jwtKey);
    const uid = String(payload.uid || payload.sub || '');
    if (!uid) {
      res.status(401).json({ error: 'Invalid token' });
      return;
    }
    (req as Request & { jwtUid?: string }).jwtUid = uid;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireAdminApiKey(req: Request, res: Response, next: NextFunction): void {
  const apiKey = String(req.headers['x-api-key'] || '').trim();
  const configured = config.ADMIN_API_KEY.trim();
  if (!configured || !apiKey || apiKey !== configured) {
    res.status(401).json({ error: 'Invalid or missing x-api-key' });
    return;
  }
  next();
}

export const simpleAuthRouter = Router();

// POST /auth/register
simpleAuthRouter.post('/register', async (req: Request, res: Response) => {
  const schema = z.object({
    email: z.string().email(),
    password: z.string().min(6),
    name: z.string().min(1).max(200).optional(),
    clientId: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  const origin = req.headers.origin;
  if (origin && !(await isOriginAllowed(origin))) {
    res.status(403).json({ error: 'This website is not authorized to sign in. Add its URL in Applications settings.' });
    return;
  }

  const email = parsed.data.email.trim().toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    res.status(409).json({ error: 'An account with this email already exists' });
    return;
  }

  const targetApp = await resolveApplicationForRequest(origin, parsed.data.clientId);

  const passwordHash = await hashPassword(parsed.data.password);
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash,
      name: parsed.data.name?.trim() || null,
      metadata: (parsed.data.metadata ?? {}) as any,
      status: 'ACTIVE',
      ...(targetApp
        ? {
            memberships: {
              create: {
                applicationId: targetApp.id,
                status: 'ACTIVE',
              },
            },
          }
        : {}),
    },
  });

  // Best-effort verification email
  const rawToken = generateSecureToken(32);
  await prisma.emailVerificationToken.create({
    data: {
      userId: user.id,
      email: user.email,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
  const verifyUrl = `${config.FRONTEND_URL}/verify-email?token=${encodeURIComponent(rawToken)}`;
  void emailService.sendTemplatedEmail({
    to: user.email,
    templateType: 'EMAIL_VERIFICATION',
    variables: { appName: 'Auth Platform', name: user.name || user.email, verifyUrl, expiresIn: '24 hours' },
  });

  res.status(201).json({
    success: true,
    uid: user.id,
    email: user.email,
    requiresEmailVerification: true,
    message: 'Account created. Please verify your email address before signing in.',
  });
});

// POST /auth/login
simpleAuthRouter.post('/login', authLimiter, async (req: Request, res: Response) => {
  const schema = z.object({
    email: z.string().email(),
    password: z.string().min(1),
    totpCode: z.string().optional(),
    emailOtpCode: z.string().optional(),
    recoveryCode: z.string().optional(),
    twoFactorCode: z.string().optional(),
    twoFactorMethod: z.enum(['totp', 'email', 'recovery']).optional(),
    clientId: z.string().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Email and password are required' });
    return;
  }

  const origin = req.headers.origin;
  if (origin && !(await isOriginAllowed(origin))) {
    res.status(403).json({ error: 'This website is not authorized to sign in. Add its URL in Applications settings.' });
    return;
  }

  const email = parsed.data.email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.passwordHash) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  try {
    twoFactorService.checkLockout(user);
  } catch (err: unknown) {
    res.status(403).json({ error: err instanceof Error ? err.message : 'Account temporarily locked' });
    return;
  }

  if (!(await verifyPassword(user.passwordHash, parsed.data.password))) {
    await twoFactorService.recordFailedAttempt(user.id);
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  if (user.status !== 'ACTIVE') {
    res.status(403).json({ error: `Account is ${user.status.toLowerCase()}` });
    return;
  }

  if (!user.emailVerified && !user.isSuperAdmin) {
    res.status(403).json({
      error: 'Please verify your email address before signing in. Check your inbox for the verification link.',
      code: 'EMAIL_NOT_VERIFIED',
    });
    return;
  }

  try {
    const secondFactor = await twoFactorService.verifyLoginSecondFactor(
      user,
      {
        totpCode: parsed.data.totpCode,
        emailOtpCode: parsed.data.emailOtpCode,
        recoveryCode: parsed.data.recoveryCode,
        twoFactorCode: parsed.data.twoFactorCode,
        twoFactorMethod: parsed.data.twoFactorMethod,
      },
      req.ip
    );
    if (!secondFactor.verified) {
      const challenge = await twoFactorService.createLoginChallenge(user, {
        clientId: parsed.data.clientId,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      res.status(403).json({
        error: 'Two-factor authentication code required',
        requires2FA: true,
        challengeToken: challenge.challengeToken,
        methods: challenge.methods,
        emailSent: challenge.emailSent,
      });
      return;
    }
  } catch (err: unknown) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Invalid 2FA verification code' });
    return;
  }

  const targetApp = await resolveApplicationForRequest(origin, parsed.data.clientId);
  if (targetApp && !user.isSuperAdmin) {
    const membership = await prisma.applicationMembership.findUnique({
      where: {
        userId_applicationId: { userId: user.id, applicationId: targetApp.id },
      },
    });
    if (!membership || membership.status !== 'ACTIVE') {
      res.status(403).json({
        error: 'You are only allowed to sign in to the website where you created your account.',
      });
      return;
    }
  }

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date(), failedLoginAttempts: 0, lockedUntil: null },
  });

  void emailService.sendLoginNotification({
    to: updated.email,
    appName: targetApp?.name || 'LootOps Auth',
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  const token = await signUserJwt(updated);
  res.json({
    success: true,
    token,
    uid: updated.id,
    profile: formatProfile(updated),
  });
});

// POST /auth/2fa/verify
simpleAuthRouter.post('/2fa/verify', authLimiter, async (req: Request, res: Response) => {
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
    const { user, clientId } = await twoFactorService.verifyLoginChallenge(
      parsed.data.challengeToken,
      { method: parsed.data.method, code: parsed.data.code },
      req.ip
    );

    const origin = req.headers.origin;
    const targetApp = await resolveApplicationForRequest(origin, clientId);
    if (targetApp && !user.isSuperAdmin) {
      const membership = await prisma.applicationMembership.findUnique({
        where: { userId_applicationId: { userId: user.id, applicationId: targetApp.id } },
      });
      if (!membership || membership.status !== 'ACTIVE') {
        res.status(403).json({ error: 'You are only allowed to sign in to the website where you created your account.' });
        return;
      }
    }

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), failedLoginAttempts: 0, lockedUntil: null },
    });

    void emailService.sendLoginNotification({
      to: updated.email,
      appName: targetApp?.name || 'LootOps Auth',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    const token = await signUserJwt(updated);
    res.json({
      success: true,
      token,
      uid: updated.id,
      profile: formatProfile(updated),
    });
  } catch (err: unknown) {
    res.status(401).json({ error: err instanceof Error ? err.message : 'Verification failed' });
  }
});

// POST /auth/2fa/resend
simpleAuthRouter.post('/2fa/resend', authLimiter, async (req: Request, res: Response) => {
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

// POST /auth/forgot-password
simpleAuthRouter.post('/forgot-password', async (req: Request, res: Response) => {
  const schema = z.object({ email: z.string().email() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid email is required' });
    return;
  }

  await authService.requestPasswordReset(parsed.data.email.trim().toLowerCase());
  res.json({ success: true, message: 'Password reset email sent.' });
});

// POST /auth/verify-email
simpleAuthRouter.post('/verify-email', requireJwtAuth, async (req: Request, res: Response) => {
  const uid = (req as Request & { jwtUid?: string }).jwtUid!;
  const user = await prisma.user.findUnique({ where: { id: uid } });
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  const rawToken = generateSecureToken(32);
  await prisma.emailVerificationToken.create({
    data: {
      userId: user.id,
      email: user.email,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
  const verifyUrl = `${config.FRONTEND_URL}/verify-email?token=${encodeURIComponent(rawToken)}`;
  await emailService.sendTemplatedEmail({
    to: user.email,
    templateType: 'EMAIL_VERIFICATION',
    variables: { appName: 'Auth Platform', name: user.name || user.email, verifyUrl, expiresIn: '24 hours' },
  });

  res.json({ success: true, message: 'Verification email sent.' });
});

// GET /auth/me
simpleAuthRouter.get('/me', requireJwtAuth, async (req: Request, res: Response) => {
  const uid = (req as Request & { jwtUid?: string }).jwtUid!;
  const user = await prisma.user.findUnique({ where: { id: uid } });
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  res.json({ profile: formatProfile(user) });
});

// PUT /auth/me
simpleAuthRouter.put('/me', requireJwtAuth, async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().max(200).optional(),
    avatar: z.string().url().nullable().optional(),
    metadata: z.record(z.unknown()).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  const uid = (req as Request & { jwtUid?: string }).jwtUid!;
  const user = await prisma.user.update({
    where: { id: uid },
    data: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.avatar !== undefined ? { avatarUrl: parsed.data.avatar } : {}),
      ...(parsed.data.metadata !== undefined ? { metadata: parsed.data.metadata as any } : {}),
    },
  });

  res.json({ success: true, profile: formatProfile(user) });
});

// DELETE /auth/me
simpleAuthRouter.delete('/me', requireJwtAuth, async (req: Request, res: Response) => {
  const uid = (req as Request & { jwtUid?: string }).jwtUid!;
  await prisma.user.delete({ where: { id: uid } });
  res.json({ success: true, message: 'Account deleted.' });
});

export const simpleAdminRouter = Router();
simpleAdminRouter.use(requireAdminApiKey);

// GET /admin/users
simpleAdminRouter.get('/', async (req: Request, res: Response) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const users = await prisma.user.findMany({
    take: limit,
    orderBy: { createdAt: 'desc' },
  });
  res.json({
    success: true,
    count: users.length,
    users: users.map(formatProfile),
  });
});

// PUT /admin/users/:uid
simpleAdminRouter.put('/:uid', async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().max(200).optional(),
    avatar: z.string().url().nullable().optional(),
    role: z.enum(['admin', 'user']).optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'DISABLED']).optional(),
    metadata: z.record(z.unknown()).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  const updated = await prisma.user.update({
    where: { id: req.params.uid },
    data: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.avatar !== undefined ? { avatarUrl: parsed.data.avatar } : {}),
      ...(parsed.data.role !== undefined ? { isSuperAdmin: parsed.data.role === 'admin' } : {}),
      ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
      ...(parsed.data.metadata !== undefined ? { metadata: parsed.data.metadata as any } : {}),
    },
  });

  res.json({ success: true, user: formatProfile(updated) });
});

// DELETE /admin/users/:uid
simpleAdminRouter.delete('/:uid', async (req: Request, res: Response) => {
  await prisma.user.delete({ where: { id: req.params.uid } });
  res.json({ success: true, message: 'User deleted.' });
});
