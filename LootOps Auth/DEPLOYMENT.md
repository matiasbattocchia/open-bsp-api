# Direct Server Production Deployment Guide (Ubuntu / Debian)

This guide provides complete instructions for deploying **LootOps Auth** directly to a server running Ubuntu 22.04 / 24.04 LTS or Debian 12 without any container runtimes (Docker/Podman).

The entire system runs natively using **Node.js**, **npm**, **PostgreSQL**, and **PM2** (or **systemd**) behind **Nginx** or **Caddy** with HTTPS.

---

## Architecture Overview

```
                      Internet (HTTPS Port 443)
                                  │
                                  ▼
                   ┌──────────────────────────────┐
                   │   Nginx or Caddy (SSL/TLS)   │
                   └──────────────┬───────────────┘
                                  │
                  ┌───────────────┴───────────────┐
                  │                               │
        /api/*, /oidc/*, /.well-known/*        /* (Dashboard & Login UI)
                  │                               │
                  ▼                               ▼
       ┌─────────────────────┐         ┌─────────────────────┐
       │   Express Backend   │         │  Next.js Frontend   │
       │     (Port 4000)     │         │     (Port 3000)     │
       └──────────┬──────────┘         └─────────────────────┘
                  │
                  ▼
       ┌─────────────────────┐
       │ PostgreSQL Database │
       │     (Port 5432)     │
       └─────────────────────┘
```

---

## 1. System Requirements & Prerequisites

- **OS:** Ubuntu 22.04 LTS, Ubuntu 24.04 LTS, or Debian 12
- **Memory:** Minimum 2 GB RAM (4 GB recommended)
- **Disk:** 20 GB SSD
- **Domain:** A domain name pointing to your server's public IP address (e.g. `auth.example.com`)

Update system packages:
```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl wget git build-essential ufw software-properties-common
```

---

## 2. Install Node.js & npm

Install Node.js 22 LTS or Node.js 24 via the official NodeSource repository:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# Verify versions
node -v   # Should output v22.x or v24.x
npm -v    # Should output 10.x or 11.x
```

Install PM2 globally for process management:
```bash
sudo npm install -g pm2
```

---

## 3. Install & Configure PostgreSQL

Install PostgreSQL and contrib utilities:
```bash
sudo apt install -y postgresql postgresql-contrib

# Verify PostgreSQL service is active
sudo systemctl enable postgresql
sudo systemctl status postgresql
```

### Create Dedicated Database and User
Log into PostgreSQL shell as `postgres` system user:
```bash
sudo -u postgres psql
```

Run the following SQL commands (replace `'YourStrongPasswordHere!'` with a secure random password):
```sql
-- Create dedicated database user
CREATE USER auth_user WITH PASSWORD 'YourStrongPasswordHere!';

-- Create database owned by auth_user
CREATE DATABASE auth_platform OWNER auth_user;

-- Grant privileges
GRANT ALL PRIVILEGES ON DATABASE auth_platform TO auth_user;

-- Connect to auth_platform and grant schema access
\c auth_platform
GRANT ALL ON SCHEMA public TO auth_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO auth_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO auth_user;

-- Exit psql
\q
```

---

## 4. Install Platform & Configure Environment

Create a dedicated system user for the auth service:
```bash
sudo useradd -m -s /bin/bash authuser
sudo usermod -aG sudo authuser
```

Clone the repository into `/var/www/auth-platform`:
```bash
sudo mkdir -p /var/www/auth-platform
sudo chown -R authuser:authuser /var/www/auth-platform
cd /var/www/auth-platform

# Clone or copy project files into this directory
git clone <your-repo-url> .
```

### Configure `.env`
Create the production `.env` file:
```bash
cp .env.example .env
nano .env
```

Ensure the following variables are configured:
```env
NODE_ENV=production
PORT=4000
BACKEND_HOST=127.0.0.1
ISSUER_URL=https://auth.example.com/oidc
FRONTEND_URL=https://auth.example.com
APP_URL=https://auth.example.com
AUTH_SERVER_URL=https://auth.example.com

# PostgreSQL Connection String
DATABASE_URL="postgresql://auth_user:YourStrongPasswordHere!@localhost:5432/auth_platform?schema=public"

# Generate 32-byte hex keys:
# node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
APP_ENCRYPTION_KEY="insert-32-byte-hex-string-here"
SESSION_SECRET="insert-random-session-secret-min-32-chars-here"

# Keystore location
OIDC_KEYSTORE_PATH="./keys/oidc-keystore.json"

# Gmail SMTP Configuration
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=setupg98@gmail.com
SMTP_PASSWORD=YOUR_GMAIL_APP_PASSWORD
SMTP_SECURE=false
SMTP_FROM="Authentication System <setupg98@gmail.com>"

# Cookie Domain (Optional, e.g. .example.com to share across subdomains)
COOKIE_DOMAIN=""
```

### Install Dependencies
```bash
npm install
```

---

## 5. Database Migration & Provisioning

Run Prisma Client generator and apply database migrations:
```bash
# Generate Prisma Client
npm run db:generate

# Apply migrations
npm run db:migrate

# Seed standard permissions, roles, and default templates
npm run db:seed
```

### Provision First Super Admin
Run the interactive one-time bootstrap command:
```bash
npm run bootstrap:admin
```
Follow the prompt to provide the Super Administrator email and choose a strong password.

---

## 6. Build Platform for Production

Compile TypeScript backend and bundle Next.js frontend:
```bash
npm run build
```

---

## 7. Run Applications with PM2 or systemd

### Option A: Using PM2 (Recommended)
An `ecosystem.config.cjs` file is provided at the root:

```bash
# Start all processes (backend cluster + frontend)
pm2 start ecosystem.config.cjs

# Save process list and enable start on system boot
pm2 save
pm2 startup
# (Run the command PM2 prints out to register systemd hook)

# View process status
pm2 status
pm2 logs
```

### Option B: Using systemd
Copy the provided unit files to `/etc/systemd/system/`:
```bash
sudo cp systemd/auth-backend.service /etc/systemd/system/
sudo cp systemd/auth-frontend.service /etc/systemd/system/

sudo systemctl daemon-reload

sudo systemctl enable --now auth-backend
sudo systemctl enable --now auth-frontend

# Verify services
sudo systemctl status auth-backend
sudo systemctl status auth-frontend
```

---

## 8. Configure Nginx & Enable HTTPS

Install Nginx and Certbot:
```bash
sudo apt install -y nginx certbot python3-certbot-nginx
```

Copy the Nginx configuration file:
```bash
sudo cp nginx/auth-platform.conf /etc/nginx/sites-available/auth.example.com
```

Edit `/etc/nginx/sites-available/auth.example.com` and replace `auth.example.com` with your real domain.

Enable the site:
```bash
sudo ln -s /etc/nginx/sites-available/auth.example.com /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

Obtain Let's Encrypt SSL/TLS Certificate:
```bash
sudo certbot --nginx -d auth.example.com
```
Certbot will configure TLS certificates and auto-renewals automatically.

Configure UFW firewall:
```bash
sudo ufw allow 'Nginx Full'
sudo ufw allow OpenSSH
sudo ufw enable
```

---

## 9. Alternative: Caddy Reverse Proxy

If you prefer Caddy with automatic HTTPS:
```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy

sudo cp caddy/Caddyfile /etc/caddy/Caddyfile
# Edit /etc/caddy/Caddyfile with your domain
sudo systemctl restart caddy
```

---

## 10. Database Backup and Restoration

### Automated Nightly Backup Script
Create `/usr/local/bin/backup-auth-db.sh`:
```bash
#!/bin/bash
BACKUP_DIR="/var/backups/postgres"
DATE=$(date +"%Y%m%d_%H%M%S")
mkdir -p "$BACKUP_DIR"
pg_dump -U auth_user -h localhost auth_platform | gzip > "$BACKUP_DIR/auth_platform_$DATE.sql.gz"
find "$BACKUP_DIR" -type f -name "*.sql.gz" -mtime +14 -exec rm {} +
```
Make executable and add to crontab:
```bash
chmod +x /usr/local/bin/backup-auth-db.sh
(crontab -l 2>/dev/null; echo "0 2 * * * /usr/local/bin/backup-auth-db.sh") | crontab -
```

### Database Restoration
To restore from a backup:
```bash
gunzip -c /var/backups/postgres/auth_platform_YYYYMMDD_HHMMSS.sql.gz | psql -U auth_user -h localhost -d auth_platform
```

---

## 11. Updating the Application

To update the application without downtime:
```bash
cd /var/www/auth-platform
git pull origin main
npm install
npm run db:generate
npm run db:migrate
npm run build
pm2 reload ecosystem.config.cjs
```
