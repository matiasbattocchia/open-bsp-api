import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { SYSTEM_PERMISSIONS } from '../services/rbac.service.js';

export const roleRouter = Router();

roleRouter.use(requireAuth);

// GET /api/v1/roles
roleRouter.get('/', requirePermission('roles.read'), async (req: Request, res: Response) => {
  const applicationId = req.query.applicationId as string | undefined;

  const where: any = {};
  if (applicationId) {
    where.OR = [{ applicationId: null }, { applicationId }];
  }

  const roles = await prisma.role.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    include: {
      permissions: {
        include: { permission: true },
      },
      application: {
        select: { id: true, name: true, clientId: true },
      },
      _count: {
        select: { userRoles: true },
      },
    },
  });

  res.json({ roles });
});

// GET /api/v1/roles/permissions
roleRouter.get('/permissions', requirePermission('roles.read'), async (req: Request, res: Response) => {
  const permissions = await prisma.permission.findMany({
    orderBy: [{ category: 'asc' }, { code: 'asc' }],
  });
  res.json({ permissions });
});

// POST /api/v1/roles
roleRouter.post('/', requirePermission('roles.create'), async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().min(2),
    slug: z.string().min(2).regex(/^[a-z0-9_-]+$/),
    description: z.string().optional(),
    applicationId: z.string().uuid().optional(),
    permissionCodes: z.array(z.string()).default([]),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  // Prevent duplicate role slug
  const existing = await prisma.role.findFirst({
    where: {
      slug: parsed.data.slug,
      applicationId: parsed.data.applicationId || null,
    },
  });

  if (existing) {
    res.status(409).json({ error: 'A role with this slug already exists for this scope' });
    return;
  }

  // Prevent privilege escalation: verify user holds all requested permissions
  if (!req.user!.isSuperAdmin) {
    const userPerms = await (await import('../services/rbac.service.js')).rbacService.getUserPermissions(
      req.user!.id,
      parsed.data.applicationId
    );
    for (const code of parsed.data.permissionCodes) {
      if (!userPerms.has(code)) {
        res.status(403).json({
          error: `Privilege escalation blocked: cannot grant permission '${code}' which you do not possess`,
        });
        return;
      }
    }
  }

  const role = await prisma.role.create({
    data: {
      name: parsed.data.name,
      slug: parsed.data.slug,
      description: parsed.data.description,
      applicationId: parsed.data.applicationId || null,
      isSystem: false,
    },
  });

  // Attach permissions
  if (parsed.data.permissionCodes.length > 0) {
    const permissions = await prisma.permission.findMany({
      where: { code: { in: parsed.data.permissionCodes } },
    });

    await prisma.rolePermission.createMany({
      data: permissions.map((p) => ({ roleId: role.id, permissionId: p.id })),
    });
  }

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'role.created',
      details: { roleId: role.id, name: role.name, slug: role.slug },
    },
  });

  res.status(201).json({ role });
});

// PATCH /api/v1/roles/:id
roleRouter.patch('/:id', requirePermission('roles.update'), async (req: Request, res: Response) => {
  const role = await prisma.role.findUnique({
    where: { id: req.params.id },
    include: { permissions: true },
  });

  if (!role) {
    res.status(404).json({ error: 'Role not found' });
    return;
  }

  if (role.isSystem && role.slug === 'super_admin') {
    res.status(403).json({ error: 'System Super Admin role cannot be modified' });
    return;
  }

  const schema = z.object({
    name: z.string().min(2).optional(),
    description: z.string().optional(),
    permissionCodes: z.array(z.string()).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  // Update role basic info
  const updatedRole = await prisma.role.update({
    where: { id: req.params.id },
    data: {
      name: parsed.data.name,
      description: parsed.data.description,
    },
  });

  // Update permissions if provided
  if (parsed.data.permissionCodes) {
    // Privilege escalation check
    if (!req.user!.isSuperAdmin) {
      const userPerms = await (await import('../services/rbac.service.js')).rbacService.getUserPermissions(
        req.user!.id,
        role.applicationId ?? undefined
      );
      for (const code of parsed.data.permissionCodes) {
        if (!userPerms.has(code)) {
          res.status(403).json({
            error: `Privilege escalation blocked: cannot grant permission '${code}' which you do not possess`,
          });
          return;
        }
      }
    }

    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });

    const permissions = await prisma.permission.findMany({
      where: { code: { in: parsed.data.permissionCodes } },
    });

    await prisma.rolePermission.createMany({
      data: permissions.map((p) => ({ roleId: role.id, permissionId: p.id })),
    });
  }

  res.json({ role: updatedRole });
});

// DELETE /api/v1/roles/:id
roleRouter.delete('/:id', requirePermission('roles.delete'), async (req: Request, res: Response) => {
  const role = await prisma.role.findUnique({ where: { id: req.params.id } });
  if (!role) {
    res.status(404).json({ error: 'Role not found' });
    return;
  }

  if (role.isSystem) {
    res.status(403).json({ error: 'System roles cannot be deleted' });
    return;
  }

  await prisma.role.delete({ where: { id: req.params.id } });
  res.json({ success: true, message: 'Role deleted' });
});
