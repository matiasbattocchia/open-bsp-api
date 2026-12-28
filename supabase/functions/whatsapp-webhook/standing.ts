/**
 * Where a number, a template or a contact stands with WhatsApp, as Meta's
 * webhooks last said: a number's throughput and its portfolio's messaging
 * limit (kept flat, see _shared/whatsapp_standing.ts), its display name, its
 * security, its alerts and its account's review (on the account's `extra`), a
 * template's status and quality (on the template's copy), and a contact's
 * marketing preference (on the contact's `extra`, which
 * public.render_whatsapp_template reads).
 *
 * What changes is also told in the organization's logs, under the webhook
 * field's name, with Meta's value in the metadata: the history, where `extra`
 * keeps only the latest word.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { addressType } from "./addresses.ts";
import {
  type Facts,
  keepStanding,
  messagingLimit,
} from "../_shared/whatsapp_standing.ts";
import type { Database, Json } from "../_shared/supabase.ts";
import type { WhatsAppOrganizationAddressExtra } from "../_shared/types/extra_types.ts";
import type {
  WebhookAccountAlertsValue,
  WebhookAccountReviewValue,
  WebhookBusinessCapabilityValue,
  WebhookPhoneNumberNameValue,
  WebhookPhoneNumberQualityValue,
  WebhookSecurityValue,
  WebhookTemplateQualityValue,
  WebhookTemplateStatusValue,
} from "../_shared/types/whatsapp_webhook_payload_types.ts";

/** A contact's word on the account's marketing messages, and when. */
export type MarketingPreference = {
  organization_id: string;
  organization_address: string;
  address: string; // The phone number, else the BSUID
  phone_number?: string;
  bsuid?: string;
  value: "stop" | "resume";
  timestamp: string;
};

type Client = SupabaseClient<Database>;
type Account = { organization_id: string; address: string };
type Said = Record<string, unknown> & { timestamp: string };

/** How a change reads in the organization's logs. */
type Told = { level: "info" | "warning" | "error"; message: string };

const digits = (phone: string | null | undefined) =>
  phone?.replace(/\D/g, "") ?? "";

/**
 * The value as Meta sent it, replacing the last one: the `extra` merge keeps
 * any key it is not told to drop, so the keys Meta left out go as nulls.
 */
function replacing<T extends object>(
  value: T,
  keys: readonly (keyof T & string)[],
  time: number | undefined,
): { [K in keyof T]: T[K] | null } & { timestamp: string } {
  return {
    ...Object.fromEntries(keys.map((key) => [key, null])),
    ...value,
    timestamp: new Date(time ? time * 1000 : Date.now()).toISOString(),
  } as { [K in keyof T]: T[K] | null } & { timestamp: string };
}

/** The connected accounts of a WABA, whichever organizations hold them. */
async function wabaAccounts(client: Client, waba_id: string) {
  const { data } = await client
    .from("organizations_addresses")
    .select("organization_id, address, phone_number:extra->>phone_number")
    .eq("service", "whatsapp")
    .eq("status", "connected")
    .eq("extra->>waba_id", waba_id)
    .throwOnError();

  return data;
}

/** The WABA's accounts with this display number. */
async function numberAccounts(
  client: Client,
  waba_id: string,
  display_phone_number: string,
) {
  return (await wabaAccounts(client, waba_id)).filter((account) =>
    digits(account.phone_number) === digits(display_phone_number)
  );
}

/** The same word, whenever it was said: nulls and the timestamp aside. */
function sameWord(a: Record<string, unknown> | null, b: Said) {
  const words = (said: Record<string, unknown> | null) =>
    JSON.stringify(
      Object.keys(said ?? {})
        .filter((key) => key !== "timestamp" && said![key] != null)
        .sort()
        .map((key) => [key, said![key]]),
    );

  return words(a) === words(b);
}

async function writeLogs(
  client: Client,
  rows: Database["public"]["Tables"]["logs"]["Insert"][],
) {
  if (rows.length) await client.from("logs").insert(rows).throwOnError();
}

/**
 * Keeps Meta's word on the accounts' `extra`, at `path`, and tells the
 * organization's logs when it is news: for each account when it is said of a
 * number, once per organization when it is said of the WABA (as
 * account_update does). A word older than the one kept, or the same delivery
 * again (Meta retries for days), changes nothing. An event is news each time
 * it happens; a state only when it changes.
 */
async function keep(
  client: Client,
  {
    waba_id,
    accounts,
    path,
    said,
    of,
    event = false,
    also,
    tell,
  }: {
    waba_id: string;
    accounts: Account[];
    path: [string] | [string, string];
    said: Said;
    of: "number" | "waba";
    event?: boolean;
    also?: WhatsAppOrganizationAddressExtra;
    tell: (kept: Record<string, unknown> | null) => Told;
  },
) {
  const [field, key] = path;
  const rows: Database["public"]["Tables"]["logs"]["Insert"][] = [];
  const told = new Set<string>();

  for (const { organization_id, address } of accounts) {
    const { data } = await client
      .from("organizations_addresses")
      .select(`kept:extra->${path.join("->")}`)
      .eq("organization_id", organization_id)
      .eq("service", "whatsapp")
      .eq("address", address)
      .single()
      .throwOnError();

    // A path built at run time: supabase-js cannot type it.
    const kept = (data as unknown as { kept: Record<string, unknown> | null })
      .kept;

    if (
      typeof kept?.timestamp === "string" &&
      new Date(kept.timestamp) >= new Date(said.timestamp)
    ) {
      continue;
    }

    await client
      .from("organizations_addresses")
      .update({
        extra: {
          ...also,
          [field]: key ? { [key]: said } : said,
        } as WhatsAppOrganizationAddressExtra,
      })
      .eq("organization_id", organization_id)
      .eq("service", "whatsapp")
      .eq("address", address)
      .throwOnError();

    if (!event && sameWord(kept, said)) continue;

    if (of === "waba" && told.has(organization_id)) continue;
    told.add(organization_id);

    rows.push({
      organization_id,
      organization_address: of === "number" ? address : null,
      service: "whatsapp",
      category: field,
      ...tell(kept),
      metadata: { waba_id, value: said, kept } as unknown as Json,
    });
  }

  await writeLogs(client, rows);
}

/** A tier (TIER_2K) or a count (2000) as a count, unlimited as Infinity. */
function limitOf(limit: unknown): number | undefined {
  if (typeof limit === "number") return limit < 0 ? Infinity : limit;
  if (typeof limit !== "string") return undefined;
  if (limit === "TIER_UNLIMITED") return Infinity;

  const tier = limit.match(/^TIER_(\d+)(K?)$/);
  if (tier) return Number(tier[1]) * (tier[2] ? 1000 : 1);

  return Number.isFinite(Number(limit)) ? Number(limit) : undefined;
}

/** When Meta said it: the entry's time, else now. */
const saidAt = (time: number | undefined) =>
  new Date(time ? time * 1000 : Date.now()).toISOString();

/**
 * phone_number_quality_update: a number's throughput was raised, its
 * portfolio's messaging limit changed, or it is still being registered. Meta
 * names the number by its display number. The limit and the throughput are
 * kept on the account (keepStanding); the logs are told what changed, and an
 * event that keeps nothing each time it comes.
 */
export async function recordPhoneNumberQuality(
  client: Client,
  waba_id: string,
  value: WebhookPhoneNumberQualityValue,
  time: number | undefined,
) {
  const { display_phone_number, ...said } = value;
  const accounts = await numberAccounts(client, waba_id, display_phone_number);

  if (!accounts.length) {
    log.warn("phone_number_quality_update: no connected account", {
      waba_id,
      display_phone_number,
    });
    return;
  }

  const limit = messagingLimit(
    said.max_daily_conversations_per_business ?? said.current_limit,
  );
  const facts: Facts = {
    messaging_limit: limit,
    throughput: said.event === "THROUGHPUT_UPGRADE" ? "HIGH" : undefined,
  };
  const keepsNothing = !limit && !facts.throughput;

  const told = ((): Told => {
    switch (said.event) {
      case "THROUGHPUT_UPGRADE":
        return { level: "info", message: "Throughput raised" };
      case "ONBOARDING":
        return {
          level: "info",
          message: "The number is still being registered",
        };
      case "UPGRADE":
        return {
          level: "info",
          message: `Messaging limit raised${limit ? ` to ${limit}` : ""}`,
        };
      case "DOWNGRADE":
        return {
          level: "warning",
          message: `Messaging limit lowered${limit ? ` to ${limit}` : ""}`,
        };
      case "FLAGGED":
        return {
          level: "warning",
          message:
            "The number was flagged for low quality: its messaging limit may be lowered",
        };
      case "UNFLAGGED":
        return { level: "info", message: "The number is no longer flagged" };
      default:
        return {
          level: "info",
          message: `Quality update: ${said.event}${
            limit ? `, limit ${limit}` : ""
          }`,
        };
    }
  })();

  const rows: Database["public"]["Tables"]["logs"]["Insert"][] = [];

  for (const account of accounts) {
    const changes = await keepStanding(client, account, facts, saidAt(time));
    if (!keepsNothing && !Object.keys(changes).length) continue;

    rows.push({
      organization_id: account.organization_id,
      organization_address: account.address,
      service: "whatsapp",
      category: "phone_number_quality_update",
      ...told,
      metadata: { waba_id, value: said, changes } as unknown as Json,
    });
  }

  await writeLogs(client, rows);
}

/**
 * business_capability_update: the portfolio's messaging limit or its cap on
 * numbers changed. Said of the WABA, so every account of it keeps the limit;
 * each organization's logs are told once, a limit only when it changed.
 */
export async function recordBusinessCapability(
  client: Client,
  waba_id: string,
  value: WebhookBusinessCapabilityValue,
  time: number | undefined,
) {
  const accounts = await wabaAccounts(client, waba_id);

  if (!accounts.length) {
    log.warn("business_capability_update: no connected account", { waba_id });
    return;
  }

  const limit = messagingLimit(
    value.max_daily_conversations_per_business ??
      value.max_daily_conversation_per_phone,
  );
  const rows: Database["public"]["Tables"]["logs"]["Insert"][] = [];
  const told = new Set<string>();

  for (const account of accounts) {
    const changes = await keepStanding(
      client,
      account,
      { messaging_limit: limit },
      saidAt(time),
    );
    const changed = changes.messaging_limit;

    if (limit && !changed) continue;
    if (told.has(account.organization_id)) continue;
    told.add(account.organization_id);

    const [now, before] = [limitOf(limit), limitOf(changed?.was)];

    rows.push({
      organization_id: account.organization_id,
      service: "whatsapp",
      category: "business_capability_update",
      ...(changed
        ? {
          level: now !== undefined && before !== undefined && now < before
            ? "warning"
            : "info",
          message: `The portfolio's messaging limit is ${changed.now}${
            changed.was ? ` (was ${changed.was})` : ""
          }`,
        }
        : { level: "info", message: "The portfolio's limits changed" }),
      metadata: { waba_id, value, changes } as unknown as Json,
    });
  }

  await writeLogs(client, rows);
}

/**
 * phone_number_name_update: Meta decided on a number's display name. An
 * approved name becomes the account's verified_name.
 */
export async function recordPhoneNumberName(
  client: Client,
  waba_id: string,
  value: WebhookPhoneNumberNameValue,
  time: number | undefined,
) {
  const { display_phone_number, ...said } = value;
  const accounts = await numberAccounts(client, waba_id, display_phone_number);

  if (!accounts.length) {
    log.warn("phone_number_name_update: no connected account", {
      waba_id,
      display_phone_number,
    });
    return;
  }

  const name = `Display name "${said.requested_verified_name}"`;

  await keep(client, {
    waba_id,
    accounts,
    path: ["phone_number_name_update"],
    said: replacing(said, [
      "decision",
      "requested_verified_name",
      "rejection_reason",
    ], time),
    of: "number",
    also: said.decision === "APPROVED"
      ? { verified_name: said.requested_verified_name }
      : undefined,
    tell: () =>
      said.decision === "REJECTED"
        ? {
          level: "warning",
          message: `${name} rejected${
            said.rejection_reason ? `: ${said.rejection_reason}` : ""
          }`,
        }
        : {
          level: "info",
          message: `${name} ${said.decision.toLowerCase()}`,
        },
  });
}

/**
 * security: a number's PIN was changed, or turning off its two-step
 * verification was asked for or done. Each one is news, the same one again
 * included: someone turning the verification off may be taking the number.
 */
export async function recordSecurity(
  client: Client,
  waba_id: string,
  value: WebhookSecurityValue,
  time: number | undefined,
) {
  const { display_phone_number, ...said } = value;
  const accounts = await numberAccounts(client, waba_id, display_phone_number);

  if (!accounts.length) {
    log.warn("security: no connected account", {
      waba_id,
      display_phone_number,
    });
    return;
  }

  await keep(client, {
    waba_id,
    accounts,
    path: ["security"],
    said: replacing(said, ["event", "requester"], time),
    of: "number",
    event: true,
    tell: () => {
      switch (said.event) {
        case "PIN_CHANGED":
          return {
            level: "info",
            message: "The two-step verification PIN was changed or enabled",
          };
        case "PIN_RESET_REQUEST":
          return {
            level: "warning",
            message:
              "Turning off two-step verification was requested in WhatsApp Manager",
          };
        case "PIN_REQUEST_SUCCESS":
          return {
            level: "warning",
            message: "Two-step verification was turned off by the reset email",
          };
        case "PIN_RESET_SUCCESS":
          return {
            level: "info",
            message:
              "Meta cleared the number's two-step verification PIN, as it does when a number is registered",
          };
        default:
          return { level: "warning", message: `Security: ${said.event}` };
      }
    },
  });
}

/**
 * account_alerts: about the portfolio's messaging limit, a number's Official
 * Business Account status or its profile picture. Kept by alert type, an
 * alert lasting until Meta says its status is NONE; said of a number when
 * Meta names one of the WABA's accounts, else of the WABA.
 */
export async function recordAccountAlert(
  client: Client,
  waba_id: string,
  value: WebhookAccountAlertsValue,
  time: number | undefined,
) {
  const all = await wabaAccounts(client, waba_id);
  const named = all.filter(({ address }) => address === value.entity_id);
  const accounts = named.length ? named : all;

  if (!accounts.length) {
    log.warn("account_alerts: no connected account", { waba_id, value });
    return;
  }

  const { alert_type, alert_severity, alert_status, alert_description } =
    value.alert_info ?? value;

  await keep(client, {
    waba_id,
    accounts,
    path: ["account_alerts", alert_type],
    said: replacing(
      {
        entity_type: value.entity_type,
        entity_id: value.entity_id,
        alert_severity,
        alert_status,
        alert_description,
      },
      ["alert_description"],
      time,
    ),
    of: named.length ? "number" : "waba",
    tell: () =>
      alert_status === "NONE"
        ? { level: "info", message: `Alert over: ${alert_type}` }
        : {
          level: alert_severity === "CRITICAL"
            ? "error"
            : alert_severity === "WARNING"
            ? "warning"
            : "info",
          message: alert_description ?? alert_type,
        },
  });
}

/**
 * account_review_update: Meta reviewed the WABA. Until it is approved, its
 * numbers cannot use the API; rejected, they cannot at all.
 */
export async function recordAccountReview(
  client: Client,
  waba_id: string,
  value: WebhookAccountReviewValue,
  time: number | undefined,
) {
  const accounts = await wabaAccounts(client, waba_id);

  if (!accounts.length) {
    log.warn("account_review_update: no connected account", { waba_id });
    return;
  }

  await keep(client, {
    waba_id,
    accounts,
    path: ["account_review_update"],
    said: replacing(value, ["decision"], time),
    of: "waba",
    tell: () => ({
      level: value.decision === "REJECTED"
        ? "error"
        : value.decision === "APPROVED"
        ? "info"
        : "warning",
      message: `Account review ${value.decision.toLowerCase()}`,
    }),
  });
}

/** The organizations holding a template, with their copy's status and quality. */
async function templateCopies(
  client: Client,
  waba_id: string,
  template_id: number,
) {
  const { data } = await client
    .from("whatsapp_templates")
    .select("organization_id, status, quality_score")
    .eq("waba_id", waba_id)
    .eq("id", String(template_id))
    .throwOnError();

  return data;
}

const templateName = (
  value: WebhookTemplateQualityValue | WebhookTemplateStatusValue,
) =>
  `Template ${value.message_template_name} (${value.message_template_language})`;

/**
 * message_template_quality_update: on every organization's copy of the
 * template, told to the ones whose copy had another quality. A template not
 * copied yet takes it at its first listing only if Meta says it again.
 */
export async function recordTemplateQuality(
  client: Client,
  waba_id: string,
  value: WebhookTemplateQualityValue,
) {
  const copies = await templateCopies(
    client,
    waba_id,
    value.message_template_id,
  );

  await client
    .from("whatsapp_templates")
    .update({ quality_score: value.new_quality_score })
    .eq("waba_id", waba_id)
    .eq("id", String(value.message_template_id))
    .throwOnError();

  const organizations = new Set(
    copies
      .filter(({ quality_score }) => quality_score !== value.new_quality_score)
      .map(({ organization_id }) => organization_id),
  );

  await writeLogs(
    client,
    [...organizations].map((organization_id) => ({
      organization_id,
      service: "whatsapp",
      category: "message_template_quality_update",
      level: value.new_quality_score === "YELLOW" ||
          value.new_quality_score === "RED"
        ? "warning"
        : "info",
      message: `${templateName(value)} quality ${
        value.previous_quality_score?.toLowerCase() ?? "unknown"
      } → ${value.new_quality_score.toLowerCase()}`,
      metadata: { waba_id, value } as unknown as Json,
    })),
  );
}

/**
 * message_template_status_update: told to the organizations holding a copy
 * whose status was another (so a delivery again tells nothing), or to the
 * WABA's when none holds one yet. The copies are re-read after, with the rest
 * of the entry.
 */
export async function recordTemplateStatus(
  client: Client,
  waba_id: string,
  value: WebhookTemplateStatusValue,
) {
  const copies = await templateCopies(
    client,
    waba_id,
    value.message_template_id,
  );

  const organizations = new Set(
    copies.length
      ? copies
        .filter(({ status }) => status !== value.event)
        .map(({ organization_id }) => organization_id)
      : (await wabaAccounts(client, waba_id)).map(({ organization_id }) =>
        organization_id
      ),
  );

  const why = value.other_info?.description ??
    (value.reason && value.reason !== "NONE" ? value.reason : undefined);

  await writeLogs(
    client,
    [...organizations].map((organization_id) => ({
      organization_id,
      service: "whatsapp",
      category: "message_template_status_update",
      level: ["REJECTED", "PAUSED", "DISABLED", "FLAGGED", "LIMIT_EXCEEDED"]
          .includes(value.event)
        ? "warning"
        : "info",
      message: `${templateName(value)} ${value.event.toLowerCase()}${
        why ? `: ${why}` : ""
      }`,
      metadata: { waba_id, value } as unknown as Json,
    })),
  );
}

/**
 * A contact stopped or resumed the account's marketing messages: the
 * user_preferences webhook, or a marketing template refused for it (131050).
 * The latest word stands: one older than what is recorded changes nothing.
 * A contact the account never spoke with gets its row here.
 */
export async function recordMarketingPreference(
  client: SupabaseClient<Database>,
  preference: MarketingPreference,
) {
  const { organization_id, organization_address, address } = preference;

  const { data: recorded } = await client
    .from("contacts_addresses")
    .select("said:extra->marketing_messages->>timestamp")
    .eq("organization_id", organization_id)
    .eq("organization_address", organization_address)
    .eq("service", "whatsapp")
    .eq("address", address)
    .maybeSingle()
    .throwOnError();

  const said = (recorded as { said: string | null } | null)?.said;

  if (said && new Date(said) >= new Date(preference.timestamp)) {
    return;
  }

  await client
    .from("contacts_addresses")
    .upsert({
      organization_id,
      organization_address,
      service: "whatsapp",
      address,
      extra: {
        phone_number: preference.phone_number,
        bsuid: preference.bsuid,
        address_type: addressType(address),
        marketing_messages: {
          value: preference.value,
          timestamp: preference.timestamp,
        },
      },
    })
    .throwOnError();
}
