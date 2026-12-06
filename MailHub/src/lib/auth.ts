import { cookies } from "next/headers";
import { isHttpsRequiredAsync } from "@/lib/https";

const COOKIE_NAME = "Mailhub_token";
const rawAuthApiUrl = (process.env.AUTH_API_URL || "").trim().replace(/^["']|["']$/g, "");
export const AUTH_API_BASE = (
  !rawAuthApiUrl || rawAuthApiUrl.toLowerCase() === "auto"
    ? "https://storage.subhanh.com"
    : rawAuthApiUrl
).replace(/\/+$/, "");

export interface UserProfile {
  uid: string;
  email: string;
  name: string;
  avatar?: string | null;
  role?: string;
  createdAt?: string;
  lastLogin?: string;
  metadata?: Record<string, unknown>;
}

export async function setSessionTokenCookie(token: string): Promise<void> {
  const cookieStore = await cookies();
  const requireHttps = await isHttpsRequiredAsync();
  cookieStore.set(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && requireHttps,
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(COOKIE_NAME);
}

export async function getSessionToken(): Promise<string | null> {
  const cookieStore = await cookies();
  return cookieStore.get(COOKIE_NAME)?.value || null;
}

/**
 * Validates the JWT against https://storage.subhanh.com/auth/me before granting access.
 * Returns null if missing, expired, invalid, or not in AUTHORIZED_EMAILS (when configured).
 */
export async function getSessionUser(): Promise<UserProfile | null> {
  const token = await getSessionToken();
  if (!token) return null;

  try {
    const res = await fetch(`${AUTH_API_BASE}/auth/me`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "Mailhub/1.0",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      return null;
    }

    const data = (await res.json()) as {
      uid?: string;
      profile?: Partial<UserProfile>;
    };

    const profile = data.profile;
    if (!profile || !profile.email) {
      return null;
    }

    return {
      uid: profile.uid || data.uid || "",
      email: profile.email,
      name: profile.name || profile.email,
      avatar: profile.avatar ?? null,
      role: profile.role || "user",
      createdAt: profile.createdAt,
      lastLogin: profile.lastLogin,
      metadata: profile.metadata || {},
    };
  } catch {
    return null;
  }
}

/**
 * CSRF origin check for mutating dashboard API requests.
 */
export function verifyCsrfOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host =
    req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    req.headers.get("host")?.split(",")[0]?.trim();
  if (!host) return false;
  try {
    const originUrl = new URL(origin);
    return originUrl.host === host;
  } catch {
    return false;
  }
}
