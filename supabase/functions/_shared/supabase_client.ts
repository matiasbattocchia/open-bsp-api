import { createClient as createClientBase } from "@supabase/supabase-js";
import type { Database } from "./types/database_types.ts";
import { timingSafeEqual } from "./crypto.ts";

export function createClient(req: Request) {
  if (!Deno.env.get("SUPABASE_URL")) {
    throw new Error("Undefined SUPABASE_URL env var.");
  }

  if (!Deno.env.get("SUPABASE_ANON_KEY")) {
    throw new Error("Undefined SUPABASE_ANON_KEY env var.");
  }

  const authHeader = req.headers.get("Authorization");

  if (!authHeader) {
    throw new Error("Missing Authorization header");
  }

  const token = authHeader.split(" ")[1];

  if (!token) {
    throw new Error("Invalid Authorization header format");
  }

  return createClientBase<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    {
      auth: { persistSession: false },
      global: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  );
}

/**
 * Who a request to a function says it is: an OpenBSP API key, sent in the
 * `api-key` header as the REST API takes it, or a person's Supabase JWT, as
 * the Authorization bearer. A bearer that isn't JWT-shaped (three
 * dot-separated parts) is a key too. `api-key` wins when both are sent, so a
 * key's request may carry any token as the bearer.
 */
export type Credential =
  | { kind: "key"; key: string }
  | { kind: "jwt"; token: string };

export function readCredential(req: Request): Credential | undefined {
  const key = req.headers.get("api-key")?.trim();
  if (key) return { kind: "key", key };

  const bearer = (req.headers.get("Authorization") ?? "")
    .replace(/^Bearer\s+/i, "").trim();
  if (!bearer) return undefined;

  return bearer.split(".").length === 3
    ? { kind: "jwt", token: bearer }
    : { kind: "key", key: bearer };
}

// API-key-scoped client: forwards the org API key in the `api-key` header so
// RLS resolves the org via the api-key path. auth.uid() stays null; the key's
// role bounds access.
export function createApiClientFromKey(apiKey: string) {
  if (!Deno.env.get("SUPABASE_URL")) {
    throw new Error("Undefined SUPABASE_URL env var.");
  }

  if (!Deno.env.get("SUPABASE_ANON_KEY")) {
    throw new Error("Undefined SUPABASE_ANON_KEY env var.");
  }

  return createClientBase<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    {
      auth: { persistSession: false },
      global: {
        headers: {
          "api-key": apiKey,
        },
      },
    },
  );
}

export function createUnsecureClient() {
  if (!Deno.env.get("SUPABASE_URL")) {
    throw new Error("Undefined SUPABASE_URL env var.");
  }

  if (!Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) {
    throw new Error("Undefined SUPABASE_SERVICE_ROLE_KEY env var.");
  }

  return createClientBase<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    {
      auth: { persistSession: false },
    },
  );
}

/**
 * Whether an Authorization header carries the service role key, as the
 * database's triggers and crons send it. With no key configured, none does.
 */
export function isServiceRole(
  authorization: string | null | undefined,
): boolean {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const token = authorization?.replace("Bearer ", "");

  return !!key && !!token && timingSafeEqual(token, key);
}
