# LootOps Auth | Modern Authentication & Authorization Platform

A complete, high-performance, production-ready authentication and authorization platform built from scratch with **Rust (Axum + SQLite)**, **Node.js/TypeScript**, **OpenID Connect & OAuth 2.0 PKCE**, and **Next.js 14**.

LootOps Auth provides an open-source alternative to Clerk, Auth0, or Keycloak, giving you complete ownership of your servers, database, secrets, email delivery, and user identities with zero external dependencies and zero recurring fees.

---

## Key Features

- **Independent & Sovereign:** No vendor lock-in or recurring per-user fees.
- **Multiple Applications:** A single central authentication authority can service hundreds of client websites (`app1.example.com`, `dashboard.example.com`, `mywebsite.com`).
- **Login Without Client Secrets:** Public OAuth 2.0 / OpenID Connect clients using **Authorization Code Flow with PKCE (S256)**. Frontends only need their `clientId` and `redirectUri`.
- **Invite-Only Registration by Default:** Public registration is disabled by default. Administrators dispatch cryptographically secure, single-use invitations via Gmail SMTP.
- **Granular RBAC:** System roles (`Super Admin`, `Admin`, `Moderator`, `User`) and arbitrary custom roles with application-scoped permissions. Backend privilege escalation prevention.
- **Argon2id Hashing:** Password hashing configured with 64MB memory cost and 3 iterations.
- **Gmail SMTP Integration:** Built-in Nodemailer STARTTLS on port 587 with AES-256-GCM encrypted database credentials, retry queues, and customizable email templates.
- **Social OAuth:** Google and GitHub authentication with verified account linking and strict invite checks.
- **Modern Admin Dashboard:** Responsive SaaS interface built with Next.js 14, Tailwind CSS, and Lucide icons.
- **Direct Server Deployment:** Runs directly on Ubuntu/Debian using native Node.js, npm, PostgreSQL, and PM2/systemd without containerization.
- **TypeScript SDK:** Lightweight client library (`@my-auth/sdk`) with PKCE challenge generation and callback handling.
- **Automated Tests:** Comprehensive unit and security integration test suites for PKCE, RBAC, single-use tokens, and session revocations.

---

## Technology Stack

| Component | Technologies |
|---|---|
| **Backend** | Node.js 22+, TypeScript, Express.js, `oidc-provider`, PostgreSQL, Prisma ORM |
| **Security** | Argon2id, AES-256-GCM (credentials at rest), SHA-256 (token hashes), PKCE S256 |
| **Email** | Nodemailer with Gmail SMTP (STARTTLS port 587) & dynamic template engine |
| **Frontend** | Next.js 14 (App Router), React, Tailwind CSS, Lucide icons, Dark/Light theme |
| **SDK** | `@my-auth/sdk` (TypeScript, Web Crypto API, PKCE, jose) |
| **Deployment** | PM2, systemd, Nginx, Caddy, native OS services (no Docker required) |

---

## Project Structure

```
├── packages/
│   ├── backend/             # Express.js REST API & OpenID Connect Provider
│   │   ├── prisma/
│   │   │   └── schema.prisma# PostgreSQL database schema & models
│   │   ├── src/
│   │   │   ├── config/      # Strongly-typed environment variables via Zod
│   │   │   ├── middleware/  # Auth, rate limiting, and RBAC guards
│   │   │   ├── oidc/        # OIDC Provider, RS256 JWKS keystore, and adapter
│   │   │   ├── routes/      # REST API v1 endpoints (users, apps, roles, audit)
│   │   │   ├── scripts/     # CLI seed & first-admin bootstrap commands
│   │   │   ├── services/    # Business logic (Auth, RBAC, Invitations, SMTP, Social)
│   │   │   ├── tests/       # Vitest automated security & unit test suites
│   │   │   └── index.ts     # Express server entry point
│   │   └── package.json
│   ├── frontend/            # Next.js 14 Admin Dashboard & Authentication Pages
│   │   ├── src/
│   │   │   ├── app/         # App router pages (/dashboard, /login, /accept-invitation)
│   │   │   └── lib/         # API client & React Auth context
│   │   └── package.json
│   ├── sdk/                 # TypeScript Client SDK (@my-auth/sdk)
│   │   ├── src/index.ts     # AuthClient class with PKCE helpers
│   │   └── package.json
│   └── example-app/         # Example client Next.js app showcasing PKCE integration
│       ├── src/app/         # Home, /auth/callback, and /protected dashboard
│       └── package.json
├── nginx/                   # Nginx reverse proxy configuration
├── caddy/                   # Caddy reverse proxy configuration
├── systemd/                 # Linux systemd unit files
├── ecosystem.config.cjs     # PM2 cluster configuration
├── DEPLOYMENT.md            # Production deployment guide for Ubuntu / Debian
├── .env.example             # Complete environment template
└── package.json             # Monorepo workspaces & root scripts
```

---

## Quick Start (Local Development)

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```
Edit `.env` to configure your PostgreSQL connection and Gmail credentials:
```env
DATABASE_URL=postgresql://auth_user:secure_password@localhost:5432/auth_platform?schema=public
APP_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
SESSION_SECRET=super-secret-session-key-change-this-in-production-min-32-chars

SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=setupg98@gmail.com
SMTP_PASSWORD=YOUR_GMAIL_APP_PASSWORD
SMTP_SECURE=false
SMTP_FROM="Authentication System <setupg98@gmail.com>"
```

### 3. Generate Database Client & Seed
```bash
npm run db:generate
npm run db:migrate
npm run db:seed
```

### 4. Provision Initial Super Administrator
Run the secure one-time CLI bootstrap command (no hardcoded credentials):
```bash
npm run bootstrap:admin
```
Enter your desired admin email and password.

### 5. Start Development Server
```bash
# Starts both Backend and Frontend unified on http://localhost:3000
npm run dev:rust
```

Everything runs seamlessly on **one single URL**:
- **Unified Platform & Sign In:** [http://localhost:3000](http://localhost:3000)
- **Admin Dashboard:** [http://localhost:3000/dashboard](http://localhost:3000/dashboard)
- **OIDC Discovery:** [http://localhost:3000/.well-known/openid-configuration](http://localhost:3000/.well-known/openid-configuration)
- **JWKS Keystore:** [http://localhost:3000/.well-known/jwks.json](http://localhost:3000/.well-known/jwks.json)
- **Backend Health:** [http://localhost:3000/health](http://localhost:3000/health)

Use port 3000 for the dashboard, API requests, and authentication links. The backend listens privately on `127.0.0.1:4000`. The Rust OIDC issuer is `http://localhost:3000`. With `npm run dev` (Express), the issuer is `http://localhost:3000/oidc`, and Swagger is available at `/api/v1/docs`.

For HTTPS, set `FRONTEND_URL`, `APP_URL`, and `AUTH_SERVER_URL` to the public HTTPS origin. For Express, set `ISSUER_URL` to that origin followed by `/oidc`. If Next.js needs a different private backend address, set `BACKEND_URL` in its process environment.

---

## How to Connect Websites via PKCE (No Client Secrets)

These SDK examples use the Express OIDC issuer at `/oidc`. Clients connecting to the Rust backend can read its issuer and endpoint URLs from `/.well-known/openid-configuration`.

### 1. Register Application in Dashboard
1. Log in to [http://localhost:3000/dashboard](http://localhost:3000/dashboard).
2. Go to **Applications** ➔ **Register Application**.
3. Name: `My Client Website`
4. Client ID: `my-website`
5. Redirect URI: `https://mywebsite.com/auth/callback` (or `http://localhost:3001/auth/callback`)
6. Mark as **Public Client (PKCE)**.

### 2. Use the SDK in your Website

Install the SDK:
```bash
npm install @my-auth/sdk
```

Initialize `AuthClient`:
```typescript
import { AuthClient } from "@my-auth/sdk";

const auth = new AuthClient({
  issuer: "https://auth.example.com/oidc",
  clientId: "my-website",
  redirectUri: "https://mywebsite.com/auth/callback",
});

// Trigger login (generates code_verifier & code_challenge S256, redirects to auth server)
await auth.login();
```

Handle the callback in `https://mywebsite.com/auth/callback`:
```typescript
import { AuthClient } from "@my-auth/sdk";

const auth = new AuthClient({
  issuer: "https://auth.example.com/oidc",
  clientId: "my-website",
  redirectUri: "https://mywebsite.com/auth/callback",
});

// Exchanges authorization code with PKCE verifier and validates ID token
const { tokens, user } = await auth.handleCallback();

console.log("Logged in user:", user);
// user.sub, user.email, user.roles, user.permissions
```

Log out:
```typescript
auth.logout(); // Clears local state and ends OIDC session
```

---

## Example Client Application

An example Next.js application is included in `packages/example-app`.

To run the example app:
```bash
npm run dev:example
```
Open [http://localhost:3001](http://localhost:3001) to test the end-to-end OAuth 2.0 PKCE login, token exchange, and protected routes.

---

## Running Automated Tests

Run the test suites across all packages:
```bash
npm test
```
This runs 22+ security and authentication tests:
- PKCE S256 challenge validation
- Argon2id password hashing parameters & timing attacks
- Single-use invitation and reset tokens
- Token expiration and replay prevention
- Privilege escalation prevention
- Application-scoped access control
- Session revocation

---

## Security, 2FA & Backup Features

- **Email Verification Required on Registration:** Self-registered users (`POST /auth/register`) receive a single-use verification link (`/verify-email?token=...`) and must verify their email before signing in.
- **Website-Scoped Registration & Login:** Users registering from a registered website are automatically granted membership to that website only and cannot sign in from other websites unless an administrator grants access in **Dashboard → Users**.
- **Two-Factor Authentication (2FA):** Users can independently enable **Email OTP** (6-digit, 5-minute single-use code with 60s resend cooldown) and **Authenticator App (TOTP)** (Google & Microsoft Authenticator, QR code + manual key, AES-256-GCM encrypted secret, replay prevention, configurable label) in `/settings/security`. Includes 10 single-use hashed recovery codes, temporary `TwoFactorChallenge` tokens before session/token issuance, 5-attempt lockout protection, and admin 2FA oversight/enforcement in **Dashboard → Users** and **Dashboard → Settings**.
- **SDK 2FA Support (`@my-auth/sdk`):** `auth.loginWithPassword()`, `auth.verifyTwoFactorChallenge()`, and `auth.resendTwoFactorEmailOtp()` alongside existing OAuth 2.0 PKCE / OIDC flows (`auth.login()`, `auth.handleCallback()`).
- **Encrypted Backup & Restore:** Super Admins can export and import `.enc` backups in **Dashboard → Settings** (`GET /api/v1/settings/backup/export`, `POST /api/v1/settings/backup/import`). Backups are AES-256-GCM encrypted and bound to this website's origin and server keys so other websites cannot decrypt them.
- **Runtime OIDC Toggle:** Super Admins can turn OpenID Connect (`/oidc/*`) on or off at runtime in **Dashboard → Settings** without restarting the server.

---

## Production Deployment

Refer to [`DEPLOYMENT.md`](file:///c:/Users/setup/Videos/Website/aun/DEPLOYMENT.md) for full instructions on setting up:
- Native Ubuntu 22.04 / 24.04 and Debian 12 servers
- PostgreSQL server installation & dedicated role
- PM2 cluster process management
- Nginx reverse proxy with Let's Encrypt TLS 1.3
- Nightly automated database backups
