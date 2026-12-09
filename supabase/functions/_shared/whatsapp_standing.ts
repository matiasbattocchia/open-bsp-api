/**
 * Where a WhatsApp number stands with Meta, kept flat on its account's
 * `extra`: its quality rating, its throughput and its business portfolio's
 * messaging limit, each Meta's word and since when Meta says it. The daily
 * read (whatsapp-management) and Meta's webhooks (whatsapp-webhook) both
 * write them, and only a new value: a word that repeats the kept one, or is
 * older than it, changes nothing, so the account's row (and its webhooks)
 * stays still while Meta's word does. Campaigns pace by the messaging limit
 * (public.messaging_room).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase.ts";

export const STANDING = [
  "quality_rating", // GREEN, YELLOW, RED, UNKNOWN
  "throughput", // STANDARD, HIGH, NOT_APPLICABLE
  "messaging_limit", // TIER_250, TIER_2K... TIER_UNLIMITED
] as const;

export type Standing = typeof STANDING[number];

/** Meta's word for each fact it told. */
export type Facts = Partial<Record<Standing, string>>;

/** A fact whose value changed, and what it was (null: not known before). */
export type Changes = Partial<
  Record<Standing, { was: string | null; now: string }>
>;

/**
 * Meta's messaging limit as the account keeps it: a tier (TIER_2K) as said, a
 * count as its digits, unlimited (a negative count) as TIER_UNLIMITED.
 */
export function messagingLimit(
  limit: string | number | null | undefined,
): string | undefined {
  if (limit == null || limit === "") return undefined;
  if (typeof limit === "number") {
    return limit < 0 ? "TIER_UNLIMITED" : String(limit);
  }
  return limit;
}

/**
 * Writes the facts Meta said at `timestamp` on an account's `extra`, those
 * newer than the ones kept that changed value, and answers which they are.
 */
export async function keepStanding(
  client: SupabaseClient<Database>,
  account: { organization_id: string; address: string },
  facts: Facts,
  timestamp: string,
): Promise<Changes> {
  const told = STANDING.filter((fact) => facts[fact] !== undefined);
  if (!told.length) return {};

  const { data } = await client
    .from("organizations_addresses")
    .select("extra")
    .eq("organization_id", account.organization_id)
    .eq("service", "whatsapp")
    .eq("address", account.address)
    .single()
    .throwOnError();

  const kept = (data.extra ?? {}) as Partial<
    Record<Standing, { value?: string; timestamp?: string }>
  >;

  const changed = told.filter((fact) => {
    const at = kept[fact]?.timestamp;
    return kept[fact]?.value !== facts[fact] &&
      (!at || new Date(at) < new Date(timestamp));
  });
  if (!changed.length) return {};

  await client
    .from("organizations_addresses")
    .update({
      extra: Object.fromEntries(
        changed.map((fact) => [fact, { value: facts[fact]!, timestamp }]),
      ),
    })
    .eq("organization_id", account.organization_id)
    .eq("service", "whatsapp")
    .eq("address", account.address)
    .throwOnError();

  return Object.fromEntries(
    changed.map((
      fact,
    ) => [fact, { was: kept[fact]?.value ?? null, now: facts[fact]! }]),
  );
}
