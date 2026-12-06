import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client.js';
import { DEFAULT_TEMPLATES, emailService, isLegacyEmailTemplate } from '../services/email.service.js';
import { requireAuth, requireSuperAdmin } from '../middleware/auth.middleware.js';
import { EmailTemplateType } from '@prisma/client';

export const emailRouter = Router();

emailRouter.use(requireAuth);
emailRouter.use(requireSuperAdmin);

// GET /api/v1/email/config
emailRouter.get('/config', async (req: Request, res: Response) => {
  const safeConfig = await emailService.getSafeSmtpConfig();
  res.json({ config: safeConfig });
});

// POST /api/v1/email/config
emailRouter.post('/config', async (req: Request, res: Response) => {
  const schema = z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
    user: z.string().min(1),
    password: z.string().optional(),
    fromName: z.string().min(1),
    fromEmail: z.string().email(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  try {
    await emailService.saveSmtpConfig(parsed.data);
    const updated = await emailService.getSafeSmtpConfig();

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        action: 'smtp.config_updated',
        details: { host: parsed.data.host, port: parsed.data.port, user: parsed.data.user },
      },
    });

    res.json({ success: true, message: 'SMTP settings updated', config: updated });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save SMTP config' });
  }
});

// POST /api/v1/email/test
emailRouter.post('/test', async (req: Request, res: Response) => {
  const schema = z.object({
    targetEmail: z.string().email(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Target email is required' });
    return;
  }

  const result = await emailService.sendTestEmail(parsed.data.targetEmail);
  if (!result.success) {
    res.status(500).json({ success: false, error: result.message });
    return;
  }

  res.json({ success: true, message: result.message });
});

// GET /api/v1/email/deliveries
emailRouter.get('/deliveries', async (req: Request, res: Response) => {
  const deliveries = await prisma.emailDelivery.findMany({
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  res.json({ deliveries });
});

// GET /api/v1/email/templates
emailRouter.get('/templates', async (req: Request, res: Response) => {
  const templates = await prisma.emailTemplate.findMany();
  res.json({ templates: templates.map((template) => {
    if (!isLegacyEmailTemplate(template.type, template)) return template;
    const { subject, htmlBody, textBody } = DEFAULT_TEMPLATES[template.type];
    return { ...template, subject, htmlBody, textBody };
  }) });
});

// PATCH /api/v1/email/templates/:type
emailRouter.patch('/templates/:type', async (req: Request, res: Response) => {
  const type = req.params.type as EmailTemplateType;
  const schema = z.object({
    subject: z.string().min(1),
    htmlBody: z.string().min(1),
    textBody: z.string().min(1),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  const updated = await prisma.emailTemplate.upsert({
    where: { type },
    update: parsed.data,
    create: {
      type,
      ...parsed.data,
    },
  });

  res.json({ template: updated });
});
