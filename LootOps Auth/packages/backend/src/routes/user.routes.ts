import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client.js';
import { authService } from '../services/auth.service.js';
import { rbacService } from '../services/rbac.service.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { MembershipStatus, UserStatus } from '@prisma/client';

export const userRouter = Router();

// Apply auth to all user routes
userRouter.use(requireAuth);

// GET /api/v1/users
userRouter.get('/', requirePermission('users.read'), async (req: Request, res: Response) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const search = (req.query.search as string)?.trim();
  const status = req.query.status as UserStatus | undefined;
  const twoFactorFilter = req.query.twoFactor as string | undefined;
  const skip = (page - 1) * limit;

  const where: any = {};
  if (status) where.status = status;
  if (twoFactorFilter === 'enabled') {
    where.OR = [{ twoFactorEnabled: true }, { emailOtpEnabled: true }];
  } else if (twoFactorFilter === 'disabled') {
    where.AND = [{ twoFactorEnabled: false }, { emailOtpEnabled: false }];
  }
  if (search) {
    const searchClause = [
      { email: { contains: search } },
      { name: { contains: search } },
    ];
    if (where.OR) {
      where.AND = [...(where.AND || []), { OR: where.OR }, { OR: searchClause }];
      delete where.OR;
    } else {
      where.OR = searchClause;
    }
  }

  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        status: true,
        isSuperAdmin: true,
        twoFactorEnabled: true,
        emailOtpEnabled: true,
        failedLoginAttempts: true,
        lockedUntil: true,
        emailVerified: true,
        createdAt: true,
        updatedAt: true,
        userTwoFactor: {
          select: {
            emailOtpEnabled: true,
            totpEnabled: true,
            enforceRequired: true,
            failedAttempts: true,
            lockedUntil: true,
            lastVerifiedAt: true,
          },
        },
        totpConfiguration: {
          select: {
            label: true,
            isVerified: true,
          },
        },
        roles: {
          include: {
            role: { select: { id: true, name: true, slug: true } },
          },
        },
        memberships: {
          include: {
            application: { select: { id: true, name: true, clientId: true } },
          },
        },
      },
    }),
  ]);

  res.json({
    data: users,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  });
});

// GET /api/v1/users/:id
userRouter.get('/:id', requirePermission('users.read'), async (req: Request, res: Response) => {
  const user = await prisma.user.findUnique({
    where: { id: req.params.id },
    include: {
      roles: { include: { role: true } },
      memberships: { include: { application: true } },
      identities: true,
      sessions: {
        where: { isRevoked: false, expiresAt: { gt: new Date() } },
        orderBy: { lastActivityAt: 'desc' },
        take: 10,
      },
    },
  });

  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  const { passwordHash, ...safeUser } = user;
  res.json({ user: safeUser });
});

// PATCH /api/v1/users/:id
userRouter.patch('/:id', requirePermission('users.update'), async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().trim().max(200).transform((name) => name || null).optional(),
    avatarUrl: z.string().trim().max(2048).url().refine((url) => {
      try {
        const value = new URL(url);
        return value.protocol === 'https:' && !value.username && !value.password;
      } catch {
        return false;
      }
    }).nullable().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  const updated = await prisma.user.update({
    where: { id: req.params.id },
    data: parsed.data,
    select: { id: true, email: true, name: true, avatarUrl: true, status: true },
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'user.updated',
      details: { targetUserId: req.params.id, changes: parsed.data },
    },
  });

  res.json({ user: updated });
});

// POST /api/v1/users/:id/suspend
userRouter.post('/:id/suspend', requirePermission('users.suspend'), async (req: Request, res: Response) => {
  const targetUser = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!targetUser) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  if (targetUser.isSuperAdmin && !req.user!.isSuperAdmin) {
    res.status(403).json({ error: 'Cannot suspend a Super Admin' });
    return;
  }

  await prisma.user.update({
    where: { id: req.params.id },
    data: { status: UserStatus.SUSPENDED },
  });

  // Revoke all sessions immediately
  await authService.revokeAllUserSessions(req.params.id);

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'user.suspended',
      details: { targetUserId: req.params.id },
    },
  });

  res.json({ success: true, message: 'User suspended and sessions revoked' });
});

// POST /api/v1/users/:id/activate
userRouter.post('/:id/activate', requirePermission('users.suspend'), async (req: Request, res: Response) => {
  await prisma.user.update({
    where: { id: req.params.id },
    data: { status: UserStatus.ACTIVE },
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'user.activated',
      details: { targetUserId: req.params.id },
    },
  });

  res.json({ success: true, message: 'User activated' });
});

// POST /api/v1/users/:id/revoke-sessions
userRouter.post('/:id/revoke-sessions', requirePermission('sessions.revoke'), async (req: Request, res: Response) => {
  await authService.revokeAllUserSessions(req.params.id);
  res.json({ success: true, message: 'All active sessions revoked' });
});

// POST /api/v1/users/:id/roles
userRouter.post('/:id/roles', requirePermission('roles.update'), async (req: Request, res: Response) => {
  const schema = z.object({
    roleId: z.string().uuid(),
    applicationId: z.string().uuid().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid roleId is required' });
    return;
  }

  // Prevent privilege escalation check
  const validation = await rbacService.validateRoleAssignment(req.user!.id, parsed.data.roleId);
  if (!validation.valid) {
    res.status(403).json({ error: validation.reason });
    return;
  }

  const userRole = await prisma.userRole.upsert({
    where: {
      userId_roleId_applicationId: {
        userId: req.params.id,
        roleId: parsed.data.roleId,
        applicationId: parsed.data.applicationId || (null as any),
      },
    },
    update: {},
    create: {
      userId: req.params.id,
      roleId: parsed.data.roleId,
      applicationId: parsed.data.applicationId || null,
    },
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'role.assigned',
      details: { targetUserId: req.params.id, roleId: parsed.data.roleId },
    },
  });

  res.json({ success: true, userRole });
});

// DELETE /api/v1/users/:id
userRouter.delete('/:id', requirePermission('users.delete'), async (req: Request, res: Response) => {
  const target = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!target) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  if (target.isSuperAdmin) {
    res.status(403).json({ error: 'Super Admin users cannot be deleted' });
    return;
  }

  await prisma.user.delete({ where: { id: req.params.id } });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'user.deleted',
      details: { targetUserId: req.params.id, email: target.email },
    },
  });

  res.json({ success: true, message: 'User deleted' });
});

// GET /api/v1/users/:id/applications
userRouter.get('/:id/applications', requirePermission('users.read'), async (req: Request, res: Response) => {
  const user = await prisma.user.findUnique({
    where: { id: req.params.id },
    select: {
      id: true,
      isSuperAdmin: true,
      memberships: {
        where: { status: MembershipStatus.ACTIVE },
        select: { applicationId: true },
      },
    },
  });

  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  const activeAppIds = new Set(user.memberships.map((m) => m.applicationId));
  const applications = await prisma.application.findMany({
    orderBy: { name: 'asc' },
    select: { id: true, name: true, clientId: true },
  });

  res.json({
    applications: applications.map((app) => ({
      id: app.id,
      name: app.name,
      client_id: app.clientId,
      has_access: user.isSuperAdmin || activeAppIds.has(app.id),
    })),
  });
});

// POST /api/v1/users/:id/applications
userRouter.post('/:id/applications', requirePermission('users.update'), async (req: Request, res: Response) => {
  const schema = z.object({ applicationId: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'applicationId is required' });
    return;
  }

  const [user, application] = await Promise.all([
    prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, email: true } }),
    prisma.application.findUnique({ where: { id: parsed.data.applicationId }, select: { id: true, name: true } }),
  ]);

  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  if (!application) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }

  await prisma.applicationMembership.upsert({
    where: { userId_applicationId: { userId: user.id, applicationId: application.id } },
    update: { status: MembershipStatus.ACTIVE },
    create: { userId: user.id, applicationId: application.id, status: MembershipStatus.ACTIVE },
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      applicationId: application.id,
      action: 'user.application_access_granted',
      details: { targetUserId: user.id, email: user.email, applicationName: application.name },
    },
  });

  res.json({ success: true });
});

// DELETE /api/v1/users/:id/applications/:appId
userRouter.delete('/:id/applications/:appId', requirePermission('users.update'), async (req: Request, res: Response) => {
  await prisma.applicationMembership.deleteMany({
    where: { userId: req.params.id, applicationId: req.params.appId },
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      applicationId: req.params.appId,
      action: 'user.application_access_revoked',
      details: { targetUserId: req.params.id },
    },
  });

  res.json({ success: true });
});

// POST /api/v1/users/:id/2fa
userRouter.post('/:id/2fa', requirePermission('users.update'), async (req: Request, res: Response) => {
  const schema = z.object({
    emailOtpEnabled: z.boolean().optional(),
    enforceRequired: z.boolean().optional(),
    resetTotp: z.boolean().optional(),
    unlock: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid 2FA update payload' });
    return;
  }

  const target = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, email: true } });
  if (!target) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  await prisma.$transaction(async (tx) => {
    const userUpdate: Record<string, unknown> = {};
    const tfUpdate: Record<string, unknown> = {};

    if (typeof parsed.data.emailOtpEnabled === 'boolean') {
      userUpdate.emailOtpEnabled = parsed.data.emailOtpEnabled;
      tfUpdate.emailOtpEnabled = parsed.data.emailOtpEnabled;
    }

    if (typeof parsed.data.enforceRequired === 'boolean') {
      tfUpdate.enforceRequired = parsed.data.enforceRequired;
    }

    if (parsed.data.resetTotp) {
      await tx.totpConfiguration.deleteMany({ where: { userId: target.id } });
      userUpdate.twoFactorEnabled = false;
      userUpdate.twoFactorSecretEnc = null;
      tfUpdate.totpEnabled = false;
    }

    if (parsed.data.unlock) {
      userUpdate.failedLoginAttempts = 0;
      userUpdate.lockedUntil = null;
      tfUpdate.failedAttempts = 0;
      tfUpdate.lockedUntil = null;
    }

    if (Object.keys(userUpdate).length > 0) {
      await tx.user.update({ where: { id: target.id }, data: userUpdate });
    }
    if (Object.keys(tfUpdate).length > 0) {
      await tx.userTwoFactor.upsert({
        where: { userId: target.id },
        update: tfUpdate,
        create: { userId: target.id, ...tfUpdate },
      });
    }
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'user.2fa_admin_updated',
      details: { targetUserId: target.id, email: target.email, ...parsed.data },
    },
  });

  res.json({ success: true });
});
