import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client.js';
import { invitationService } from '../services/invitation.service.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { InvitationStatus } from '@prisma/client';

export const invitationRouter = Router();

invitationRouter.use(requireAuth);

// GET /api/v1/invitations
invitationRouter.get('/', requirePermission('users.invite'), async (req: Request, res: Response) => {
  const status = req.query.status as InvitationStatus | undefined;
  const applicationId = req.query.applicationId as string | undefined;

  const where: any = {};
  if (status) where.status = status;
  if (applicationId) where.applicationId = applicationId;

  const invitations = await prisma.invitation.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      application: { select: { id: true, name: true, clientId: true } },
      role: { select: { id: true, name: true, slug: true } },
      invitedBy: { select: { id: true, email: true, name: true } },
    },
  });

  res.json({ invitations });
});

// POST /api/v1/invitations
invitationRouter.post('/', requirePermission('users.invite'), async (req: Request, res: Response) => {
  const schema = z.object({
    email: z.string().email(),
    applicationId: z.string().uuid(),
    roleId: z.string().uuid(),
    expiresInDays: z.number().min(1).max(30).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const result = await invitationService.createInvitation({
      email: parsed.data.email,
      applicationId: parsed.data.applicationId,
      roleId: parsed.data.roleId,
      invitedById: req.user!.id,
      expiresInDays: parsed.data.expiresInDays,
    });

    res.status(201).json({ success: true, invitation: result });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create invitation' });
  }
});

// POST /api/v1/invitations/bulk
invitationRouter.post('/bulk', requirePermission('users.invite'), async (req: Request, res: Response) => {
  const schema = z.object({
    emails: z.array(z.string().email()).min(1).max(100),
    applicationId: z.string().uuid(),
    roleId: z.string().uuid(),
    expiresInDays: z.number().min(1).max(30).optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    const results = await invitationService.createBulkInvitations({
      emails: parsed.data.emails,
      applicationId: parsed.data.applicationId,
      roleId: parsed.data.roleId,
      invitedById: req.user!.id,
      expiresInDays: parsed.data.expiresInDays,
    });

    res.status(201).json({ results });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to process bulk invitations' });
  }
});

// POST /api/v1/invitations/:id/resend
invitationRouter.post('/:id/resend', requirePermission('users.invite'), async (req: Request, res: Response) => {
  try {
    const result = await invitationService.resendInvitation(req.params.id, req.user!.id);
    res.json({ success: true, message: 'Invitation resent successfully', token: result.token });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to resend invitation' });
  }
});

// DELETE /api/v1/invitations/:id
invitationRouter.delete('/:id', requirePermission('users.invite'), async (req: Request, res: Response) => {
  try {
    await invitationService.revokeInvitation(req.params.id, req.user!.id);
    res.json({ success: true, message: 'Invitation revoked' });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to revoke invitation' });
  }
});
