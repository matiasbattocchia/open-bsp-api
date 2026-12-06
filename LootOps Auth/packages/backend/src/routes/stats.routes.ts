import { Router, type NextFunction, type Request, type Response } from 'express';
import { prisma } from '../prisma/client.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { UserStatus, InvitationStatus } from '@prisma/client';

export const statsRouter = Router();

statsRouter.use(requireAuth);

// GET /api/v1/stats/overview
statsRouter.get('/overview', requirePermission('audit.read'), async (req: Request, res: Response, next: NextFunction) => {
  try {
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dayMs = 24 * 60 * 60 * 1000;
  const sessionActivityRequest = Promise.all(Array.from({ length: 7 }, async (_, index) => {
    const dayStart = todayUtc - (6 - index) * dayMs;
    const start = new Date(dayStart);
    const count = await prisma.session.count({
      where: { createdAt: { gte: start, lt: new Date(dayStart + dayMs) } },
    });
    return { date: start.toISOString().slice(0, 10), count };
  })).catch(() => null);

  const [
    totalUsers,
    activeUsers,
    suspendedUsers,
    pendingInvitations,
    totalApplications,
    recentLogins,
    failedLogins,
    recentSecurityEvents,
    sessionActivity,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.user.count({ where: { status: UserStatus.ACTIVE } }),
    prisma.user.count({ where: { status: UserStatus.SUSPENDED } }),
    prisma.invitation.count({ where: { status: InvitationStatus.PENDING } }),
    prisma.application.count(),
    prisma.auditLog.findMany({
      where: { action: 'user.login_success' },
      take: 10,
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { email: true, name: true } } },
    }),
    prisma.securityEvent.count({
      where: {
        type: { in: ['FAILED_LOGIN_UNKNOWN_USER', 'FAILED_LOGIN_BAD_PASSWORD'] },
        createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    }),
    prisma.securityEvent.findMany({
      take: 5,
      orderBy: { createdAt: 'desc' },
    }),
    sessionActivityRequest,
  ]);

    res.json({
      metrics: {
        totalUsers,
        activeUsers,
        suspendedUsers,
        pendingInvitations,
        totalApplications,
        failedLoginsLast24h: failedLogins,
      },
      recentLogins,
      recentSecurityEvents,
      sessionActivity,
    });
  } catch (err) {
    next(err);
  }
});
