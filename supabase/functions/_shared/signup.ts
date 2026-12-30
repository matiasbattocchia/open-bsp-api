// What the signups that end in a service's login (WhatsApp, Instagram, TikTok)
// share, the app's and an onboarding link's.
import type { Context } from "@hono/hono";
import { HTTPException } from "jsr:@hono/hono/http-exception";

/** The request's body, an object: a 400 when it is empty or anything else. */
export async function readBody<T extends object>(c: Context): Promise<T> {
  const body = await c.req.json<T>().catch(() => null);

  if (!body || typeof body !== "object") {
    throw new HTTPException(400, { message: "The body must be a JSON object" });
  }

  return body;
}

/** An onboarding link's token in the logs: it finds the link, not opens it. */
export function shortToken(token: string): string {
  return String(token).slice(0, 8);
}

/**
 * A signup's payload as the logs keep it: without the code the service gave
 * for the login, nor the verify token of a callback.
 */
export function loggable(
  payload: { code?: string; verify_token?: string; token?: string },
): Record<string, unknown> {
  const { code: _code, verify_token: _verify, token, ...rest } = payload;

  return typeof token === "string"
    ? { ...rest, token: shortToken(token) }
    : rest;
}
