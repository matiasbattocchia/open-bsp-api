import { Router, type Request, type Response } from 'express';
import { prisma } from '../prisma/client.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';

export const auditRouter = Router();

auditRouter.use(requireAuth);
auditRouter.use(requirePermission('audit.read'));

// GET /api/v1/audit-logs
auditRouter.get('/logs', async (req: Request, res: Response) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const action = req.query.action as string | undefined;
  const skip = (page - 1) * limit;

  const where: any = {};
  if (action) where.action = { contains: action, mode: 'insensitive' };

  const [total, logs] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, email: true, name: true } },
      },
    }),
  ]);

  res.json({
    data: logs,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  });
});

// GET /api/v1/audit-logs/security-events
auditRouter.get('/security-events', async (req: Request, res: Response) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const skip = (page - 1) * limit;

  const [total, events] = await Promise.all([
    prisma.securityEvent.count(),
    prisma.securityEvent.findMany({
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  res.json({
    data: events,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  });
});
