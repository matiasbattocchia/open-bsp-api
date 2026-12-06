import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { ApplicationStatus, RegistrationMode } from '@prisma/client';

export const applicationRouter = Router();

applicationRouter.use(requireAuth);

const appSchema = z.object({
  name: z.string().min(2),
  slug: z.string().min(2).regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase alphanumeric characters and hyphens'),
  clientId: z.string().min(2).regex(/^[a-z0-9-_]+$/, 'Client ID must contain only alphanumeric characters, dashes, and underscores'),
  description: z.string().optional(),
  logoUrl: z.string().url().optional(),
  isPublic: z.boolean().default(true),
  requireTwoFactor: z.boolean().default(false),
  registrationMode: z.nativeEnum(RegistrationMode).default(RegistrationMode.INVITE_ONLY),
  allowedRedirectUris: z.array(z.string().url()),
  allowedPostLogoutRedirectUris: z.array(z.string().url()).default([]),
  allowedWebOrigins: z.array(z.string().url()).default([]),
  sessionMaxAgeSec: z.number().int().min(60).default(86400),
  accessTokenTtlSec: z.number().int().min(60).default(3600),
  refreshTokenTtlSec: z.number().int().min(60).default(2592000),
});

// GET /api/v1/applications
applicationRouter.get('/', requirePermission('applications.read'), async (req: Request, res: Response) => {
  const applications = await prisma.application.findMany({
    orderBy: { createdAt: 'desc' },
    include: {
      _count: {
        select: {
          memberships: true,
          invitations: true,
        },
      },
    },
  });

  res.json({ applications });
});

// POST /api/v1/applications
applicationRouter.post('/', requirePermission('applications.create'), async (req: Request, res: Response) => {
  const parsed = appSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const existing = await prisma.application.findFirst({
      where: {
        OR: [{ clientId: parsed.data.clientId }, { slug: parsed.data.slug }],
      },
    });

    if (existing) {
      res.status(409).json({ error: 'Application with this Client ID or Slug already exists' });
      return;
    }

    const app = await prisma.application.create({
      data: parsed.data,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        applicationId: app.id,
        action: 'application.created',
        details: { clientId: app.clientId, name: app.name },
      },
    });

    res.status(201).json({ application: app });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create application' });
  }
});

// GET /api/v1/applications/:id
applicationRouter.get('/:id', requirePermission('applications.read'), async (req: Request, res: Response) => {
  const application = await prisma.application.findUnique({
    where: { id: req.params.id },
    include: {
      roles: { include: { permissions: { include: { permission: true } } } },
      memberships: {
        take: 50,
        include: {
          user: { select: { id: true, email: true, name: true, status: true, avatarUrl: true } },
        },
      },
      _count: {
        select: { memberships: true, invitations: true },
      },
    },
  });

  if (!application) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }

  res.json({ application });
});

// PATCH /api/v1/applications/:id
applicationRouter.patch('/:id', requirePermission('applications.update'), async (req: Request, res: Response) => {
  const updateSchema = appSchema.partial().extend({
    status: z.nativeEnum(ApplicationStatus).optional(),
  });

  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const updated = await prisma.application.update({
      where: { id: req.params.id },
      data: parsed.data,
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        applicationId: updated.id,
        action: 'application.updated',
        details: { changes: parsed.data },
      },
    });

    res.json({ application: updated });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update application' });
  }
});

// DELETE /api/v1/applications/:id
applicationRouter.delete('/:id', requirePermission('applications.delete'), async (req: Request, res: Response) => {
  try {
    const app = await prisma.application.delete({
      where: { id: req.params.id },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        action: 'application.deleted',
        details: { clientId: app.clientId, name: app.name },
      },
    });

    res.json({ success: true, message: 'Application safely deleted' });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete application' });
  }
});

// GET /api/v1/applications/:id/members
applicationRouter.get('/:id/members', requirePermission('applications.read'), async (req: Request, res: Response) => {
  const members = await prisma.applicationMembership.findMany({
    where: { applicationId: req.params.id },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          name: true,
          avatarUrl: true,
          status: true,
          roles: {
            where: { applicationId: req.params.id },
            include: { role: true },
          },
        },
      },
    },
  });

  res.json({ members });
});

// DELETE /api/v1/applications/:id/members/:userId
applicationRouter.delete('/:id/members/:userId', requirePermission('applications.update'), async (req: Request, res: Response) => {
  await prisma.applicationMembership.deleteMany({
    where: {
      applicationId: req.params.id,
      userId: req.params.userId,
    },
  });

  // Remove application-specific roles
  await prisma.userRole.deleteMany({
    where: {
      applicationId: req.params.id,
      userId: req.params.userId,
    },
  });

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      applicationId: req.params.id,
      action: 'application.member_removed',
      details: { removedUserId: req.params.userId },
    },
  });

  res.json({ success: true, message: 'User removed from application' });
});
