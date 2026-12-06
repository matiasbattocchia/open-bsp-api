# Mailhub

Self-hosted SMTP email gateway, batch mailer, and Discord webhook platform built with **Next.js**, **TypeScript**, **Prisma (SQLite)**, and **Nodemailer**.

## Features

- **Multi-SMTP Gateway & Auto-Switching**: Manage multiple SMTP accounts (Gmail, Google Workspace, Outlook/M365, or custom SMTP) with daily send limits, health status, and automatic failover.
- **Single & Batch Email API**: Send individual emails (`POST /api/v1/emails/send`) or batch up to 100 recipients with per-recipient template variables (`POST /api/v1/emails/batch`), attachments, and persistent background queue retries.
- **Discord Webhooks & Templates**: Manage Discord incoming webhooks, reusable message/embed templates, and send via `POST /api/v1/discord/send`.
- **Applications, API Keys & Security**: Per-application API keys, rate limiting, recipient blocklists, optional API CORS toggle, and database-backed production HTTPS enforcement in Settings.
- **Audit Logs & Export**: Filterable Email and Discord logs with full message/HTML inspection, **Clone / Resend**, and **CSV / JSON** export.
- **Notifications & External Alerts**: In-dashboard notification center (failed emails, failed Discord deliveries, SMTP quota warnings, and backup status) plus optional Discord/Email failure alerts.
- **Encrypted Backups**: Export and restore **AES-256-GCM** encrypted platform backups (settings, SMTP accounts, webhooks, apps, keys, templates, blocklists, and logs), plus **automated daily/weekly email backups**.

## Tech Stack

- **Framework**: Next.js 16 (App Router, Turbopack), React 19, TypeScript
- **Styling**: Tailwind CSS v4, Lucide Icons
- **Database**: Prisma ORM + SQLite (`prisma/dev.db`)
- **Email & Auth**: Nodemailer, `jose`, `zod`

## Getting Started

1. **Install dependencies**

```bash
npm install
```

2. **Configure environment variables**

Copy `.env.example` to `.env` and set your secrets (`AUTHORIZED_EMAILS`, `AUTH_SECRET`, `ENCRYPTION_KEY`, `CRON_SECRET`, and optional default `SMTP_*` values):

```bash
cp .env.example .env
```

> **Note:** `DATABASE_URL`, `APP_URL`, and `AUTH_API_URL` are resolved automatically at runtime if omitted (`prisma/dev.db`, incoming request origin, and `https://storage.subhanh.com` respectively). When running Prisma CLI migrations (`npx prisma db push`), include `DATABASE_URL="file:./dev.db"`.

3. **Initialize the database**

```bash
DATABASE_URL="file:./dev.db" npx prisma db push
```

4. **Run the development server**

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) to access the dashboard.

## Scripts

- `npm run dev` - Start the Next.js development server
- `npm run build` - Build for production
- `npm run start` - Start the production server
- `npm run lint` - Run ESLint

## Quick API Examples

### Send an Email

```bash
curl -X POST http://localhost:3000/api/v1/emails/send \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "to": "recipient@example.com",
    "subject": "Hello from Mailhub",
    "html": "<h1>Welcome!</h1><p>Sent via Mailhub.</p>"
  }'
```

### Batch Email Sending (up to 100 recipients)

```bash
curl -X POST http://localhost:3000/api/v1/emails/batch \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "templateId": "YOUR_TEMPLATE_ID",
    "recipients": [
      { "to": "alice@example.com", "variables": { "name": "Alice" } },
      { "to": "bob@example.com", "variables": { "name": "Bob" } }
    ]
  }'
```

### Internal Cron Trigger

If running in a serverless environment without a persistent background worker, trigger queue processing and scheduled backups via:

```bash
curl -X POST http://localhost:3000/api/internal/cron \
  -H "Authorization: Bearer YOUR_CRON_SECRET"
```
