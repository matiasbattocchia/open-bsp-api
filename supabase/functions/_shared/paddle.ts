import { timingSafeEqual } from "./crypto.ts";

/**
 * Paddle, who collects what OpenBSP charges: the merchant of record, so tax
 * and the legal invoice are its own. The key says which of its two worlds
 * this is, the sandbox's or the live one.
 */
const API_KEY = Deno.env.get("PADDLE_API_KEY");
const CLIENT_TOKEN = Deno.env.get("PADDLE_CLIENT_TOKEN");
const WEBHOOK_SECRET = Deno.env.get("PADDLE_WEBHOOK_SECRET");

const API_URL = API_KEY?.startsWith("pdl_sdbx_")
  ? "https://sandbox-api.paddle.com"
  : "https://api.paddle.com";

/** How old a webhook's signature may be. */
const SIGNATURE_AGE_MS = 5 * 60 * 1000;

/** What the browser opens a checkout with; undefined when Paddle isn't set. */
export function paddleClientToken(): string | undefined {
  return API_KEY ? CLIENT_TOKEN : undefined;
}

export type PaddleTransaction = {
  id: string;
  status: string;
  customer_id: string | null;
  subscription_id: string | null;
  payments: {
    status: string;
    method_details: { type: string } | null;
  }[];
  details: { totals: { total: string; currency_code: string } };
  customer?: { email: string } | null;
  address?: { country_code: string } | null;
  business?: { name: string; tax_identifier: string | null } | null;
};

export type PaddleAdjustment = {
  id: string;
  action: string;
  type: string;
  status: string;
  transaction_id: string;
};

/** An event as Paddle delivers it, at least once and in no set order. */
export type PaddleEvent = {
  event_id: string;
  event_type: string;
  data: unknown;
};

/** An amount as Paddle takes it: a string, in the currency's lowest unit. */
export function toMinor(amount: number, currency: string): string {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency })
    .resolvedOptions().maximumFractionDigits ?? 2;

  return String(Math.round(amount * 10 ** digits));
}

/** Calls Paddle's API; throws with Paddle's own words when it refuses. */
export async function paddle<T>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
): Promise<T> {
  if (!API_KEY) throw new Error("PADDLE_API_KEY environment variable not set");

  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      "Paddle-Version": "1",
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

  const answer = await response.json();

  if (!response.ok) {
    throw new Error(
      `Paddle ${method} ${path} \u2192 ${response.status}: ${
        answer.error?.detail ?? "no reason given"
      }`,
      { cause: answer.error },
    );
  }

  return answer.data as T;
}

/**
 * Whether Paddle sent this body: its `Paddle-Signature` (`ts=...;h1=...`, more
 * than one h1 while a secret is being rotated) is the HMAC-SHA256 of
 * `<ts>:<body>` with the destination's secret, signed lately.
 */
export async function isFromPaddle(
  body: string,
  signature: string | null,
  now = Date.now(),
): Promise<boolean> {
  if (!WEBHOOK_SECRET || !signature) return false;

  const parts = signature.split(";").map((part) => part.split("="));
  const ts = parts.find(([key]) => key === "ts")?.[1];

  if (!ts || !(Math.abs(now - Number(ts) * 1000) < SIGNATURE_AGE_MS)) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${ts}:${body}`),
  );
  const expected = Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");

  return parts.some(([key, value]) =>
    key === "h1" && timingSafeEqual(value ?? "", expected)
  );
}
