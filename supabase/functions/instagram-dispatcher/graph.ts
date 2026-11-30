import type { IgErrorResponse } from "../_shared/supabase.ts";

export const API_VERSION = "v25.0";

export class InstagramError extends Error {
  constructor(
    message: string,
    options?: { cause?: { headers: unknown; body: unknown } | IgErrorResponse },
  ) {
    super(message, options);
    this.name = "InstagramError";
  }
}

/**
 * Calls the Instagram Graph API: `path` under the version, `params` as the
 * query string. A refusal throws an InstagramError carrying Graph's error
 * envelope, which the dispatcher reads to tell transient from permanent.
 */
export async function graph<T>(
  method: "GET" | "POST",
  path: string,
  params: Record<string, string>,
  access_token: string,
  failure: string,
): Promise<T> {
  const url = new URL(`https://graph.instagram.com/${API_VERSION}/${path}`);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${access_token}` },
  });

  if (!response.ok) {
    throw new InstagramError(failure, {
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json() as T;
}
