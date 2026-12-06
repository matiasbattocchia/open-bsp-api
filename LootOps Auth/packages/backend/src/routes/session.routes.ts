import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { prisma } from '../prisma/client.js';

export const sessionRouter = Router();
sessionRouter.use(requireAuth);

sessionRouter.get('/', requirePermission('sessions.read'), async (_req, res, next) => {
  try {
    const sessions = await prisma.session.findMany({
      where: { isRevoked: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, user: { select: { email: true } }, ipAddress: true, createdAt: true, expiresAt: true },
    });
    res.json({ sessions });
  } catch (error) {
    next(error);
  }
});

sessionRouter.delete('/:id', requirePermission('sessions.revoke'), async (req, res, next) => {
  try {
    const result = await prisma.session.updateMany({
      where: { id: req.params.id, isRevoked: false },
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
