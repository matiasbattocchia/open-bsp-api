-- CreateTable
CREATE TABLE "DiscordWebhook" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "webhookId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "encryptedUrl" TEXT NOT NULL,
    "urlHint" TEXT NOT NULL,
    "description" TEXT,
    "defaultUsername" TEXT,
    "defaultAvatarUrl" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "totalSent" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "ApplicationDiscordWebhook" (
    "applicationId" TEXT NOT NULL,
    "discordWebhookId" TEXT NOT NULL,

    PRIMARY KEY ("applicationId", "discordWebhookId"),
    CONSTRAINT "ApplicationDiscordWebhook_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ApplicationDiscordWebhook_discordWebhookId_fkey" FOREIGN KEY ("discordWebhookId") REFERENCES "DiscordWebhook" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DiscordTemplate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "content" TEXT,
    "username" TEXT,
    "avatarUrl" TEXT,
    "embedsJson" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "DiscordLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "messageId" TEXT NOT NULL,
    "discordMessageId" TEXT,
    "applicationId" TEXT,
    "apiKeyId" TEXT,
    "discordWebhookId" TEXT,
    "idempotencyKey" TEXT,
    "content" TEXT,
    "username" TEXT,
    "embedsJson" TEXT,
    "status" TEXT NOT NULL DEFAULT 'sent',
    "statusCode" INTEGER,
    "durationMs" INTEGER,
    "errorMessage" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DiscordLog_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DiscordLog_apiKeyId_fkey" FOREIGN KEY ("apiKeyId") REFERENCES "ApiKey" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "DiscordLog_discordWebhookId_fkey" FOREIGN KEY ("discordWebhookId") REFERENCES "DiscordWebhook" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Application" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "websiteUrl" TEXT NOT NULL,
    "description" TEXT,
    "smtpAccountId" TEXT,
    "dailyLimit" INTEGER NOT NULL DEFAULT 1000,
    "dailyDiscordLimit" INTEGER NOT NULL DEFAULT 1000,
    "rateLimitPerMin" INTEGER NOT NULL DEFAULT 60,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Application_smtpAccountId_fkey" FOREIGN KEY ("smtpAccountId") REFERENCES "SmtpAccount" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Application" ("createdAt", "dailyLimit", "description", "id", "isActive", "name", "rateLimitPerMin", "smtpAccountId", "updatedAt", "websiteUrl") SELECT "createdAt", "dailyLimit", "description", "id", "isActive", "name", "rateLimitPerMin", "smtpAccountId", "updatedAt", "websiteUrl" FROM "Application";
DROP TABLE "Application";
ALTER TABLE "new_Application" RENAME TO "Application";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "DiscordWebhook_webhookId_key" ON "DiscordWebhook"("webhookId");

-- CreateIndex
CREATE UNIQUE INDEX "DiscordLog_messageId_key" ON "DiscordLog"("messageId");

-- CreateIndex
CREATE UNIQUE INDEX "DiscordLog_idempotencyKey_key" ON "DiscordLog"("idempotencyKey");

-- CreateIndex
CREATE INDEX "DiscordLog_createdAt_idx" ON "DiscordLog"("createdAt");

-- CreateIndex
CREATE INDEX "DiscordLog_applicationId_createdAt_idx" ON "DiscordLog"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "DiscordLog_discordWebhookId_createdAt_idx" ON "DiscordLog"("discordWebhookId", "createdAt");
