import { createHash } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { prisma } from '../prisma/client.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { decryptAtRest, encryptAtRest } from '../utils/crypto.js';
import { EmailTemplateType } from '@prisma/client';
import designs from './default-email-templates.json' with { type: 'json' };

export interface SendMailOptions {
  to: string;
  templateType: EmailTemplateType;
  variables: Record<string, string>;
}

export interface SmtpConfigInput {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password?: string;
  fromName: string;
  fromEmail: string;
}

export class EmailService {
  private transporter: Transporter | null = null;
  private activeConfig: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    from: string;
  } | null = null;

  constructor() {
    this.initTransporter().catch((err) => {
      logger.warn({ err }, 'Could not initialize SMTP transporter at startup, will fallback on demand');
    });
  }

  /**
   * Initialize or reload transporter from DB configuration or .env fallback
   */
  public async initTransporter(): Promise<Transporter> {
    try {
      // 1. Try to load active DB config first
      let dbConfig = null;
      try {
        dbConfig = await prisma.sMTPConfiguration.findUnique({
          where: { id: 'default' },
        });
      } catch {
        // DB might not be ready yet (e.g. during migrations or unit tests)
      }

      if (dbConfig && dbConfig.isActive && dbConfig.user) {
        let plainPassword = '';
        if (dbConfig.encryptedPassword) {
          try {
            plainPassword = decryptAtRest(dbConfig.encryptedPassword, config.APP_ENCRYPTION_KEY);
          } catch (err) {
            logger.error({ err }, 'Failed to decrypt DB stored SMTP password');
          }
        }

        const isStarttls = dbConfig.port === 587;
        this.transporter = nodemailer.createTransport({
          host: dbConfig.host,
          port: dbConfig.port,
          secure: dbConfig.secure, // true for 465, false for 587
          auth: {
            user: dbConfig.user,
            pass: plainPassword || config.SMTP_PASSWORD,
          },
          requireTLS: isStarttls,
          tls: {
            rejectUnauthorized: config.NODE_ENV === 'production',
          },
        });

        this.activeConfig = {
          host: dbConfig.host,
          port: dbConfig.port,
          secure: dbConfig.secure,
          user: dbConfig.user,
          from: `"${dbConfig.fromName}" <${dbConfig.fromEmail}>`,
        };

        return this.transporter;
      }

      // 2. Fallback to environment variables
      const isStarttls = config.SMTP_PORT === 587;
      this.transporter = nodemailer.createTransport({
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_SECURE,
        auth: {
          user: config.SMTP_USER,
          pass: config.SMTP_PASSWORD,
        },
        requireTLS: isStarttls,
        tls: {
          rejectUnauthorized: config.NODE_ENV === 'production',
        },
      });

      this.activeConfig = {
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_SECURE,
        user: config.SMTP_USER,
        from: config.SMTP_FROM,
      };

      return this.transporter;
    } catch (err) {
      logger.error({ err }, 'Failed to initialize email transporter');
      throw err;
    }
  }

  /**
   * Save SMTP configuration to database with encrypted password
   */
  public async saveSmtpConfig(input: SmtpConfigInput): Promise<void> {
    const existing = await prisma.sMTPConfiguration.findUnique({
      where: { id: 'default' },
    });

    let encryptedPassword = existing?.encryptedPassword || '';
    if (input.password) {
      encryptedPassword = encryptAtRest(input.password, config.APP_ENCRYPTION_KEY);
    }

    await prisma.sMTPConfiguration.upsert({
      where: { id: 'default' },
      update: {
        host: input.host,
        port: input.port,
        secure: input.secure,
        user: input.user,
        encryptedPassword,
        fromName: input.fromName,
        fromEmail: input.fromEmail,
        isActive: true,
      },
      create: {
        id: 'default',
        host: input.host,
        port: input.port,
        secure: input.secure,
        user: input.user,
        encryptedPassword,
        fromName: input.fromName,
        fromEmail: input.fromEmail,
        isActive: true,
      },
    });

    // Reload transporter
    await this.initTransporter();
  }

  private isHttpApiConfigured(): boolean {
    const key = config.EMAIL_API_KEY.trim();
    return Boolean(key && key !== 'YOUR_API_KEY');
  }

  private async sendViaHttpApi(to: string, subject: string, html: string): Promise<void> {
    const res = await fetch(config.EMAIL_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.EMAIL_API_KEY.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ to, subject, html }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Email API returned ${res.status}: ${body}`);
    }
  }

  /**
   * Get safe SMTP config for Admin UI (never returns password)
   */
  public async getSafeSmtpConfig() {
    if (this.isHttpApiConfigured()) {
      return {
        configured: true,
        source: 'environment',
        provider: 'http_api',
        emailApiUrl: config.EMAIL_API_URL,
        hasApiKey: true,
        host: config.EMAIL_API_URL,
        port: 443,
        secure: true,
        user: 'api-key',
        hasPassword: true,
        fromName: 'LootOps Auth',
        fromEmail: config.SMTP_USER,
        isActive: true,
      };
    }

    const dbConfig = await prisma.sMTPConfiguration.findUnique({
      where: { id: 'default' },
    });

    if (dbConfig) {
      return {
        configured: true,
        source: 'database',
        host: dbConfig.host,
        port: dbConfig.port,
        secure: dbConfig.secure,
        user: dbConfig.user,
        hasPassword: Boolean(dbConfig.encryptedPassword),
        fromName: dbConfig.fromName,
        fromEmail: dbConfig.fromEmail,
        isActive: dbConfig.isActive,
      };
    }

    return {
      configured: Boolean(config.SMTP_USER && config.SMTP_PASSWORD),
      source: 'environment',
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_SECURE,
      user: config.SMTP_USER,
      hasPassword: Boolean(config.SMTP_PASSWORD),
      fromName: 'Authentication System',
      fromEmail: config.SMTP_USER,
      isActive: true,
    };
  }

  /**
   * Send a test email to verify credentials
   */
  public async sendTestEmail(targetEmail: string): Promise<{ success: boolean; message: string }> {
    if (this.isHttpApiConfigured()) {
      try {
        await this.sendViaHttpApi(targetEmail, designs.smtpTest.subject, designs.smtpTest.htmlBody);
        await this.logDelivery(targetEmail, 'TEST_EMAIL', designs.smtpTest.subject, 'SENT');
        return { success: true, message: `Test email delivered via HTTP API to ${targetEmail}` };
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error({ err, targetEmail }, 'Failed to send test email via HTTP API');
        await this.logDelivery(targetEmail, 'TEST_EMAIL', designs.smtpTest.subject, 'FAILED', errMsg);
        return { success: false, message: errMsg };
      }
    }

    const transporter = await this.initTransporter();
    const from = this.activeConfig?.from || config.SMTP_FROM;

    try {
      const info = await transporter.sendMail({
        from,
        to: targetEmail,
        subject: designs.smtpTest.subject,
        text: designs.smtpTest.textBody,
        html: designs.smtpTest.htmlBody,
      });

      await this.logDelivery(targetEmail, 'TEST_EMAIL', designs.smtpTest.subject, 'SENT');
      return { success: true, message: `Email delivered successfully (Message ID: ${info.messageId})` };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error({ err, targetEmail }, 'Failed to send test email');
      await this.logDelivery(targetEmail, 'TEST_EMAIL', designs.smtpTest.subject, 'FAILED', errMsg);
      return { success: false, message: errMsg };
    }
  }

  /**
   * Send templated email with safe variable interpolation and DB audit logging
   */
  public async sendTemplatedEmail(options: SendMailOptions, maxRetries = 2): Promise<boolean> {
    const { to, templateType, variables } = options;

    // Fetch template from DB or fallback default
    const template = await this.getTemplate(templateType);
    let subject = template.subject;
    let html = template.htmlBody;
    let text = template.textBody;

    let resolvedVariables = variables;
    if (!variables.appName) {
      const siteSetting = await prisma.systemSetting.findUnique({ where: { key: 'site_name' } }).catch(() => null);
      resolvedVariables = {
        appName: siteSetting?.value || 'Auth Platform',
        ...variables,
      };
    }

    // Interpolate {{variable}}
    subject = renderEmailField(subject, resolvedVariables).replace(/[\r\n]+/g, ' ');
    html = renderEmailField(html, resolvedVariables, true);
    text = renderEmailField(text, resolvedVariables);

    const useHttpApi = this.isHttpApiConfigured();
    const transporter = useHttpApi ? null : await this.initTransporter();
    const from = this.activeConfig?.from || config.SMTP_FROM;

    let attempt = 0;
    while (attempt <= maxRetries) {
      attempt++;
      try {
        if (useHttpApi) {
          await this.sendViaHttpApi(to, subject, html);
        } else {
          await transporter!.sendMail({
            from,
            to,
            subject,
            text,
            html,
          });
        }

        await this.logDelivery(to, templateType, subject, 'SENT', undefined, attempt);
        return true;
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.warn({ err, to, templateType, attempt }, `Email sending attempt ${attempt} failed`);

        if (attempt > maxRetries) {
          logger.error({ err, to, templateType }, 'All email delivery attempts failed');
          await this.logDelivery(to, templateType, subject, 'FAILED', errorMsg, attempt);
          return false;
        }

        // Wait before retry
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      }
    }

    return false;
  }

  /**
   * Send a direct HTML/text email (e.g. 2FA Email OTP) using HTTP Email API or SMTP
   */
  public async sendCustomEmail(options: {
    to: string;
    subject: string;
    html: string;
    text: string;
    templateType?: string;
  }): Promise<boolean> {
    const { to, subject, html, text, templateType = 'EMAIL_OTP' } = options;
    const useHttpApi = this.isHttpApiConfigured();
    const transporter = useHttpApi ? null : await this.initTransporter();
    const from = this.activeConfig?.from || config.SMTP_FROM;

    try {
      if (useHttpApi) {
        await this.sendViaHttpApi(to, subject, html);
      } else {
        await transporter!.sendMail({ from, to, subject, text, html });
      }
      await this.logDelivery(to, templateType, subject, 'SENT', undefined, 1);
      return true;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error({ err, to, templateType }, 'Failed to send custom email');
      await this.logDelivery(to, templateType, subject, 'FAILED', errorMsg, 1);
      return false;
    }
  }

  /**
   * Dispatch a NEW_LOGIN notification email if login_notifications_enabled is not 'false'
   */
  public async sendLoginNotification(options: {
    to: string;
    appName?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<void> {
    try {
      const setting = await prisma.systemSetting.findUnique({ where: { key: 'login_notifications_enabled' } });
      if (setting?.value === 'false') return;

      await this.sendTemplatedEmail({
        to: options.to,
        templateType: 'NEW_LOGIN',
        variables: {
          appName: options.appName || 'LootOps Auth',
          loginTime: new Date().toUTCString(),
          ipAddress: options.ipAddress || 'Unknown',
          userAgent: options.userAgent || 'Unknown',
        },
      });
    } catch (err) {
      logger.warn({ err, to: options.to }, 'Failed to dispatch login notification email');
    }
  }

  /**
   * Record email delivery status in database
   */
  private async logDelivery(
    recipient: string,
    templateType: string,
    subject: string,
    status: 'SENT' | 'FAILED',
    errorMessage?: string,
    attempts = 1
  ) {
    try {
      await prisma.emailDelivery.create({
        data: {
          recipient,
          templateType,
          subject,
          status,
          errorMessage,
          attempts,
          sentAt: status === 'SENT' ? new Date() : null,
        },
      });
    } catch (err) {
      logger.error({ err }, 'Failed to record email delivery in database');
    }
  }

  /**
   * Get template from DB or fallback default
   */
  public async getTemplate(type: EmailTemplateType): Promise<{ subject: string; htmlBody: string; textBody: string }> {
    try {
      const dbTemplate = await prisma.emailTemplate.findUnique({
        where: { type },
      });
      if (dbTemplate && !isLegacyEmailTemplate(type, dbTemplate)) {
        return {
          subject: dbTemplate.subject,
          htmlBody: dbTemplate.htmlBody,
          textBody: dbTemplate.textBody,
        };
      }
    } catch {
      // DB template query failed, fallback
    }

    return DEFAULT_TEMPLATES[type] || DEFAULT_TEMPLATES.INVITATION;
  }
}

export const emailService = new EmailService();

type EmailContent = { subject: string; htmlBody: string; textBody: string };

export const DEFAULT_TEMPLATES = designs.templates;

export function isLegacyEmailTemplate(type: EmailTemplateType, template: EmailContent) {
  const content = [template.subject, template.htmlBody, template.textBody]
    .map((field) => field.trim().replace(/\r\n/g, '\n')).join('\0');
  const fingerprint = createHash('sha256').update(content).digest('hex');
  return DEFAULT_TEMPLATES[type]?.legacyFingerprints.includes(fingerprint) ?? false;
}

function renderEmailField(template: string, variables: Record<string, string>, html = false) {
  return template.replace(/{{\s*([A-Za-z][A-Za-z0-9_]*)\s*}}/g, (token, key: string) => {
    if (!Object.hasOwn(variables, key)) return token;
    const value = variables[key];
    return html ? value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;').replaceAll("'", '&#39;') : value;
  });
}
