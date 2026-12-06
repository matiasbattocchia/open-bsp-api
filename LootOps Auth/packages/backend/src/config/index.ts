import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from backend directory or root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  BACKEND_HOST: z.string().min(1).default('127.0.0.1'),
  ISSUER_URL: z.string().url().optional(),
  FRONTEND_URL: z.string().url().default(process.env.NODE_ENV === 'production' ? 'https://auth.subhanh.com' : 'http://localhost:3000'),
  DATABASE_URL: z.string().default('file:./auth.db'),

  APP_ENCRYPTION_KEY: z.string().min(32, 'APP_ENCRYPTION_KEY must be at least 32 characters').default('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
  SESSION_SECRET: z.string().min(16).default('super-secret-session-secret-key-32-chars-min'),
  ADMIN_API_KEY: z.string().optional().default(''),
  COOKIE_DOMAIN: z.string().optional(),
  COOKIE_SECURE: z.coerce.boolean().default(false), // set true in production (HTTPS)

  ENABLE_OIDC: z.coerce.boolean().default(false),
  OIDC_KEYSTORE_PATH: z.string().default('./keys/oidc-keystore.json'),

  // HTTP Email API
  EMAIL_API_URL: z.string().url().default('https://mail.subhanh.com/api/v1/emails/send'),
  EMAIL_API_KEY: z.string().optional().default(''),

  // Gmail SMTP
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().default('setupg98@gmail.com'),
  SMTP_PASSWORD: z.string().default(''),
  SMTP_SECURE: z.coerce.boolean().default(false), // false for STARTTLS
  SMTP_FROM: z.string().default('Authentication System <setupg98@gmail.com>'),

  // Social OAuth
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
  GITHUB_CLIENT_ID: z.string().optional().default(''),
  GITHUB_CLIENT_SECRET: z.string().optional().default(''),

  // Rate Limiting
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(15 * 60 * 1000),
  RATE_LIMIT_MAX: z.coerce.number().default(100),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().default(10),
});

const parsed = configSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', parsed.error.format());
  throw new Error('Invalid configuration');
}

export const config = {
  ...parsed.data,
  ISSUER_URL: parsed.data.ISSUER_URL ?? new URL('/oidc', parsed.data.FRONTEND_URL).href,
};
export type Config = typeof config;
