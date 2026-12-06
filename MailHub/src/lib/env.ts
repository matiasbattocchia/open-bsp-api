import fs from "fs";
import path from "path";

export function getAuthorizedEmails(): string[] {
  const raw = (process.env.AUTHORIZED_EMAILS || "").replace(/^["']|["']$/g, "");
  return raw
    .split(",")
    .map((e) => e.trim().replace(/^["']|["']$/g, "").toLowerCase())
    .filter(Boolean);
}

export function isEmailAuthorized(email: string): boolean {
  const authorized = getAuthorizedEmails();
  if (authorized.length === 0) return false;
  return authorized.includes(email.trim().toLowerCase());
}

export function isHttpsRequired(): boolean {
  return process.env.REQUIRE_HTTPS === "true";
}

export function checkHttpsRequest(req: Request): boolean {
  if (!isHttpsRequired() || process.env.NODE_ENV !== "production") {
    return true;
  }
  const proto = req.headers.get("x-forwarded-proto") || "";
  if (proto.toLowerCase() === "https") return true;
  try {
    const url = new URL(req.url);
    return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function normalizeUrl(raw?: string | null): string | null {
  const val = (raw || "").trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  if (!val || val.toLowerCase() === "auto") return null;
  try {
    const parsed = new URL(val);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

/**
 * Resolves the public origin (protocol + host) from an incoming HTTP Request,
 * respecting reverse-proxy headers (`x-forwarded-proto`, `x-forwarded-host`).
 */
export function resolveRequestOrigin(req: Request): string | null {
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.headers.get("host")?.split(",")[0]?.trim();
  if (host && !host.startsWith("0.0.0.0")) {
    const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    let proto = forwardedProto;
    if (!proto) {
      try {
        proto = new URL(req.url).protocol.replace(":", "");
      } catch {
        proto = host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https";
      }
    }
    return normalizeUrl(`${proto}://${host}`);
  }

  try {
    const url = new URL(req.url);
    if (url.hostname === "0.0.0.0") return null;
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/**
 * Returns the application's public base URL automatically.
 * Priority: incoming Request origin -> explicit APP_URL env -> VERCEL_URL -> http://localhost:<PORT>.
 */
export function getAppUrl(req?: Request): string {
  if (req) {
    const reqOrigin = resolveRequestOrigin(req);
    if (reqOrigin) return reqOrigin;
  }

  const envUrl = normalizeUrl(process.env.APP_URL);
  if (envUrl) return envUrl;

  if (process.env.VERCEL_URL) {
    const vercelUrl = normalizeUrl(`https://${process.env.VERCEL_URL}`);
    if (vercelUrl) return vercelUrl;
  }

  const port = process.env.PORT || "3000";
  return `http://localhost:${port}`;
}

/**
 * Automatically updates `APP_URL` in memory and in `.env` when `APP_URL` is
 * unset or set to `"auto"`, so background jobs always know the live URL.
 */
export function syncAppUrlFromRequest(req: Request): string {
  const origin = resolveRequestOrigin(req);
  const resolved = origin || getAppUrl();

  const currentEnv = (process.env.APP_URL || "").trim().replace(/^["']|["']$/g, "");
  if (origin && (!currentEnv || currentEnv.toLowerCase() === "auto")) {
    process.env.APP_URL = origin;
    try {
      const envPath = path.join(process.cwd(), ".env");
      if (fs.existsSync(envPath)) {
        const content = fs.readFileSync(envPath, "utf8");
        if (/^APP_URL=.*$/m.test(content)) {
          const updated = content.replace(/^APP_URL=.*$/m, `APP_URL="${origin}"`);
          if (updated !== content) {
            fs.writeFileSync(envPath, updated, "utf8");
          }
        }
      }
    } catch {
      // Non-fatal in read-only / containerized environments
    }
  }

  return resolved;
}

/**
 * Automatically resolves `DATABASE_URL` for Prisma + SQLite.
 * - If an explicit non-"auto" `DATABASE_URL` is set, returns it (and resolves relative `file:` paths).
 * - Otherwise, auto-detects `prisma/dev.db` or `./dev.db` (defaulting to `prisma/dev.db`)
 *   and populates `process.env.DATABASE_URL`.
 */
export function resolveDatabaseUrl(): string {
  const raw = (process.env.DATABASE_URL || "").trim().replace(/^["']|["']$/g, "");
  if (raw && raw.toLowerCase() !== "auto") {
    return raw;
  }

  const prismaDb = path.join(process.cwd(), "prisma", "dev.db");
  const rootDb = path.join(process.cwd(), "dev.db");
  const targetDb = fs.existsSync(prismaDb)
    ? prismaDb
    : fs.existsSync(rootDb)
      ? rootDb
      : prismaDb;

  const resolvedUrl = `file:${targetDb.replace(/\\/g, "/")}`;
  process.env.DATABASE_URL = resolvedUrl;
  return resolvedUrl;
}
