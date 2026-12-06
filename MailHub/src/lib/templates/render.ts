import { prisma } from "@/lib/prisma";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Extracts {{variable}} placeholders from a string.
 */
export function extractTemplateVariables(content: string): string[] {
  const matches = content.match(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g) || [];
  const vars = new Set<string>();
  for (const m of matches) {
    const name = m.replace(/\{\{\s*|\s*\}\}/g, "");
    if (name) vars.add(name);
  }
  return Array.from(vars);
}

/**
 * Renders {{variable}} placeholders in subject, html, and text.
 * HTML values are escaped to prevent injection unless raw is explicitly needed.
 */
export function renderTemplateString(
  template: string,
  variables: Record<string, string | number | boolean | null | undefined>,
  escapeForHtml: boolean = false
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const val = variables[key];
    if (val === undefined || val === null) return "";
    const str = String(val);
    return escapeForHtml ? escapeHtml(str) : str;
  });
}

const STARTER_TEMPLATES = [
  {
    name: "Email Verification",
    slug: "email-verification",
    category: "verification",
    description: "Send a 6-digit verification code or link to verify a user's email address.",
    subject: "Verify your email for {{website_name}}",
    htmlContent: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; color: #111827;">
  <h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">Verify your email address</h2>
  <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #374151;">Hi {{name}},</p>
  <p style="margin: 0 0 24px; font-size: 15px; line-height: 1.6; color: #374151;">Use the verification code below to complete your sign-up on <strong>{{website_name}}</strong>:</p>
  <div style="background: #f3f4f6; border-radius: 8px; padding: 16px 24px; text-align: center; font-size: 28px; font-weight: 700; letter-spacing: 6px; color: #111827; margin-bottom: 24px;">
    {{verification_code}}
  </div>
  <p style="margin: 0; font-size: 13px; color: #6b7280;">If you didn't request this email, you can safely ignore it.</p>
</div>`,
    textContent: `Hi {{name}},\n\nUse the verification code below to verify your email on {{website_name}}:\n\n{{verification_code}}\n\nIf you didn't request this email, you can safely ignore it.`,
    variables: JSON.stringify(["name", "website_name", "verification_code"]),
  },
  {
    name: "Password Reset",
    slug: "password-reset",
    category: "password_reset",
    description: "Send a secure password reset link to users.",
    subject: "Reset your {{website_name}} password",
    htmlContent: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; color: #111827;">
  <h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">Reset your password</h2>
  <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #374151;">Hi {{name}},</p>
  <p style="margin: 0 0 24px; font-size: 15px; line-height: 1.6; color: #374151;">We received a request to reset your password for <strong>{{website_name}}</strong>. Click the button below to choose a new password:</p>
  <a href="{{reset_link}}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 6px; font-size: 14px; font-weight: 500; margin-bottom: 24px;">Reset Password</a>
  <p style="margin: 0 0 8px; font-size: 13px; color: #6b7280;">Or copy this link: {{reset_link}}</p>
  <p style="margin: 0; font-size: 13px; color: #6b7280;">If you didn't request a password reset, you can ignore this email.</p>
</div>`,
    textContent: `Hi {{name}},\n\nReset your {{website_name}} password using the link below:\n{{reset_link}}\n\nIf you didn't request a password reset, you can ignore this email.`,
    variables: JSON.stringify(["name", "website_name", "reset_link"]),
  },
  {
    name: "Welcome Email",
    slug: "welcome-email",
    category: "welcome",
    description: "Welcome new users after account creation.",
    subject: "Welcome to {{website_name}}, {{name}}!",
    htmlContent: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; color: #111827;">
  <h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">Welcome to {{website_name}}!</h2>
  <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #374151;">Hi {{name}},</p>
  <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #374151;">Thanks for joining {{website_name}} with <strong>{{email}}</strong>. Your account is ready to use.</p>
  <p style="margin: 0; font-size: 14px; color: #6b7280;">Best regards,<br/>The {{website_name}} Team</p>
</div>`,
    textContent: `Hi {{name}},\n\nWelcome to {{website_name}}! Your account ({{email}}) is ready to use.\n\nBest regards,\nThe {{website_name}} Team`,
    variables: JSON.stringify(["name", "website_name", "email"]),
  },
  {
    name: "System Notification",
    slug: "system-notification",
    category: "notification",
    description: "General notification alert for account or application events.",
    subject: "{{title}} - {{website_name}}",
    htmlContent: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; color: #111827;">
  <h2 style="margin: 0 0 16px; font-size: 20px; font-weight: 600;">{{title}}</h2>
  <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #374151;">Hi {{name}},</p>
  <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #374151;">{{message}}</p>
  <p style="margin: 0; font-size: 13px; color: #6b7280;">Sent from {{website_name}}</p>
</div>`,
    textContent: `{{title}}\n\nHi {{name}},\n\n{{message}}\n\nSent from {{website_name}}`,
    variables: JSON.stringify(["title", "name", "message", "website_name"]),
  },
];

export async function seedDefaultTemplates(): Promise<void> {
  const count = await prisma.emailTemplate.count();
  if (count > 0) return;
  for (const tpl of STARTER_TEMPLATES) {
    await prisma.emailTemplate.upsert({
      where: { slug: tpl.slug },
      update: {},
      create: tpl,
    });
  }
}
