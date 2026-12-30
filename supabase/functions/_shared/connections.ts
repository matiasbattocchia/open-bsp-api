import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase.ts";
import * as log from "./logger.ts";
import { inBackground } from "./background.ts";
import type { OrganizationAddressIssue } from "./types/extra_types.ts";

type Service = Database["public"]["Enums"]["service"];

const PRODUCT = "organizations_addresses";

// How far back the metrics of an account that connects are read.
const FIRST_METRICS_DAYS = 30;

/** A billing-cap rejection. billing.check_limit raises SQLSTATE PT402 —
 * PostgREST maps that to HTTP 402 by itself, so callers see the code
 * directly; the Storage API instead flattens the trigger raise into its
 * message ("database error, code: PT402"), hence the text checks. */
export function isQuotaError(error: unknown): boolean {
  const { code, message } = error as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : "";
  return code === "PT402" || text.includes("PT402") ||
    /Usage limit reached for|Insufficient balance for/.test(text);
}

/**
 * Whether the organization may connect this account. True when it already
 * holds a place: connected, with a live token — nothing new is being
 * connected, a refresh never fails. Otherwise, a dead token included (it gave
 * its place back), the tier's connections cap decides, by
 * billing.check_limit: the same check the database runs when the account
 * starts counting.
 *
 * Flows call it before any step outside the database, so a refusal leaves
 * nothing half-done at the provider (a WhatsApp number subscribed to our app,
 * say, with no account here to receive it). The account is matched by address
 * when the flow knows it, else by its phone number or its WABA.
 */
export async function canConnect(
  client: SupabaseClient<Database>,
  organization_id: string,
  service: Service,
  match: { address?: string; phone_number?: string; waba_id?: string },
): Promise<boolean> {
  if (match.address || match.phone_number || match.waba_id) {
    let query = client
      .from("organizations_addresses")
      .select("address")
      .eq("organization_id", organization_id)
      .eq("service", service)
      .eq("status", "connected")
      .or("issue.is.null,issue->>reason.neq.expired");

    query = match.address
      ? query.eq("address", match.address)
      : match.phone_number
      ? query.eq("extra->>phone_number", match.phone_number)
      : query.eq("extra->>waba_id", match.waba_id!);

    const { data } = await query.limit(1).throwOnError();
    if (data?.length) return true;
  }

  const { error } = await client.schema("billing").rpc("check_limit", {
    _organization_id: organization_id,
    _product_id: PRODUCT,
  });

  if (!error) return true;
  if (isQuotaError(error)) return false;
  throw error;
}

/**
 * Clears a dead token's flag once the token works again, where nobody would
 * see a refusal: a send that went through, a refresh. A dead token gave the
 * account's place under the connections cap back, and taking it again is
 * checked like any connection: over the cap the flag stays, until someone
 * frees a place and reconnects it.
 */
export async function clearDeadToken(
  client: SupabaseClient,
  organization_id: string,
  service: Service,
  address: string,
): Promise<void> {
  const { error } = await client
    .from("organizations_addresses")
    .update({ issue: null })
    .eq("organization_id", organization_id)
    .eq("service", service)
    .eq("address", address)
    .eq("issue->>reason", "expired");

  if (!error) return;
  if (!isQuotaError(error)) throw error;

  log.warn("Token alive again, but over the connections cap", {
    organization_id,
    service,
    address,
  });
}

/**
 * The issues Meta holds an account by: until Meta reinstates it, a WhatsApp
 * Business account reported for a violation or disabled can't be connected,
 * in its organization or in any other.
 */
export const META_FLAGS: OrganizationAddressIssue["reason"][] = [
  "violation",
  "banned",
];

/**
 * Why Meta holds this WhatsApp Business account, if it does: the issue on any
 * of its accounts, in whichever organization. Read across organizations, so
 * it needs the service-role client.
 */
export async function heldByMeta(
  client: SupabaseClient<Database>,
  waba_id: string,
): Promise<OrganizationAddressIssue | null> {
  const { data } = await client
    .from("organizations_addresses")
    .select("issue")
    .eq("service", "whatsapp")
    .eq("extra->>waba_id", waba_id)
    .in("issue->>reason", META_FLAGS)
    .limit(1)
    .throwOnError();

  return (data[0]?.issue as OrganizationAddressIssue | undefined) ?? null;
}

/**
 * Records a refused connection where the organization will find it, for the
 * refusals nobody watches happen — a provider webhook reconnecting an account,
 * the bridge reporting a paired session — and the ones a person does see, so
 * there is one trail: a warning in the organization's logs, and the
 * connections "capped" alert, which emails every member once (an alert
 * already on record stays quiet). Best-effort: a refusal is already the
 * outcome, and recording it must not turn it into a failure.
 */
export async function recordRefusedConnection(
  client: SupabaseClient<Database>,
  organization_id: string,
  service: Service,
  address: string | undefined,
) {
  try {
    const { data: row } = address
      ? await client
        .from("organizations_addresses")
        .select("address")
        .eq("organization_id", organization_id)
        .eq("service", service)
        .eq("address", address)
        .maybeSingle()
      : { data: null };

    await client.from("logs").insert({
      organization_id,
      // The logs reference an account only once it exists here.
      organization_address: row?.address ?? null,
      service,
      category: "billing",
      level: "warning",
      message: "Account not connected: the plan's connection limit is reached",
      metadata: { product: PRODUCT, address: address ?? null },
    }).throwOnError();

    const [{ data: subscription }, { data: usage }] = await Promise.all([
      client.schema("billing").from("subscriptions").select("tier_id").eq(
        "organization_id",
        organization_id,
      ).single().throwOnError(),
      client.schema("billing").from("usage").select("quantity").eq(
        "organization_id",
        organization_id,
      ).eq("product_id", PRODUCT).eq("interval", "lifetime").maybeSingle()
        .throwOnError(),
    ]);

    const { data: tier } = await client.schema("billing").from(
      "tiers_products",
    ).select("cap").eq("tier_id", subscription.tier_id).eq(
      "product_id",
      PRODUCT,
    ).single().throwOnError();

    if (usage && tier.cap !== null) {
      await client.schema("billing").from("alerts").upsert({
        organization_id,
        product_id: PRODUCT,
        interval: "lifetime",
        period: "1970-01-01",
        level: "capped",
        quantity: usage.quantity,
        cap: tier.cap,
      }, { ignoreDuplicates: true }).throwOnError();
    }
  } catch (error) {
    log.error("Could not record a refused connection", {
      organization_id,
      service,
      address,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** A JSON value with its objects' keys in order, so equal values print alike. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [
        key,
        canonical((value as Record<string, unknown>)[key]),
      ]),
    );
  }
  return value;
}

/**
 * Whether writing `next` over `kept` (merged, as an account's extra is) would
 * change nothing but the keys `ignored`: a profile read that finds the profile
 * as it was writes nothing, so its stamp stays and the account's webhooks
 * don't hear of it.
 */
export function sameExcept(
  kept: Record<string, unknown> | null | undefined,
  next: Record<string, unknown>,
  ignored: string[],
): boolean {
  return Object.keys(next)
    .filter((key) => !ignored.includes(key))
    .every((key) =>
      JSON.stringify(canonical(kept?.[key])) ===
        JSON.stringify(canonical(next[key]))
    );
}

/**
 * What a login asks for now that it had not asked an account for when the
 * account connected: the permissions features added since, which only
 * connecting again grants. One the account was asked for and declined is not
 * new: asking again would be noise.
 */
function scopesNotAsked(
  asking: readonly string[],
  asked: readonly string[],
): string[] {
  return asking.filter((scope) => !asked.includes(scope));
}

/**
 * Marks each connected account of the service with its new scopes
 * (extra.new_scopes), so the app asks to connect it again once a deploy adds
 * a permission to the login. `scopes` gives what the login asks a row's
 * account for now and what it asked it for (an account connected before that
 * was kept: what it granted), or nothing for a row no login asks anything of.
 * Returns how many accounts changed.
 */
export async function markNewScopes(
  client: SupabaseClient<Database>,
  service: Service,
  scopes: (
    extra: Record<string, unknown>,
  ) => { asking: readonly string[]; asked?: readonly string[] } | undefined,
): Promise<number> {
  const { data: rows } = await client
    .from("organizations_addresses")
    .select("organization_id, address, extra, updated_at")
    .eq("service", service)
    .eq("status", "connected")
    .throwOnError();

  let changed = 0;

  for (const row of rows) {
    const extra = (row.extra ?? {}) as Record<string, unknown>;
    const wanted = scopes(extra);
    const found = wanted?.asked
      ? scopesNotAsked(wanted.asking, wanted.asked)
      : [];
    const held = (extra.new_scopes ?? []) as string[];

    if (
      found.length === held.length && found.every((s) => held.includes(s))
    ) continue;

    // Unless the account was written since it was read: a login there knows
    // better, and the next sweep reads what it wrote.
    const { data } = await client
      .from("organizations_addresses")
      .update({ extra: { new_scopes: found } })
      .eq("organization_id", row.organization_id)
      .eq("service", service)
      .eq("address", row.address)
      .eq("updated_at", row.updated_at)
      .select("address")
      .throwOnError();

    changed += data.length;
  }

  return changed;
}

/**
 * Has the service's metrics function read an account that just connected, its
 * last days with it: the metrics cron reads it from then on, once a day.
 * Beside the login, which stands whether or not this can be read.
 */
export async function readFirstMetrics(
  client: SupabaseClient<Database>,
  service: "instagram" | "tiktok",
  organization_id: string,
  address: string,
): Promise<void> {
  const account = { organization_id, address };

  const work = client.functions
    .invoke(`${service}-metrics`, {
      // The client leaves a key that isn't a JWT (sb_secret_…) out of the
      // Authorization of a function's call, where isServiceRole looks for it.
      headers: {
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: { account, days: FIRST_METRICS_DAYS },
    })
    .then(({ error }) => {
      if (error) {
        log.warn("Could not read a new account's metrics", {
          service,
          ...account,
          error: String(error),
        });
      }
    });

  if (!inBackground(work)) await work;
}
