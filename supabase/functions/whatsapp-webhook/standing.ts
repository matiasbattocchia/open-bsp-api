/**
 * Where a number, a template or a contact stands with WhatsApp, as Meta's
 * webhooks last said: a number's throughput and its portfolio's messaging
 * limit (on the account's `extra`), a template's quality (on the template's
 * copy), and a contact's marketing preference (on the contact's `extra`,
 * which public.render_whatsapp_template reads).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import type { Database } from "../_shared/supabase.ts";
import type { WhatsAppOrganizationAddressExtra } from "../_shared/types/extra_types.ts";
import type {
  WebhookBusinessCapabilityValue,
  WebhookPhoneNumberQualityValue,
  WebhookTemplateQualityValue,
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
async function wabaAccounts(
  client: SupabaseClient<Database>,
  waba_id: string,
) {
  const { data } = await client
    .from("organizations_addresses")
    .select("organization_id, address, phone_number:extra->>phone_number")
    .eq("service", "whatsapp")
    .eq("status", "connected")
    .eq("extra->>waba_id", waba_id)
    .throwOnError();

  return data;
}

async function setExtra(
  client: SupabaseClient<Database>,
  accounts: { organization_id: string; address: string }[],
  extra: WhatsAppOrganizationAddressExtra,
) {
  for (const { organization_id, address } of accounts) {
    await client
      .from("organizations_addresses")
      .update({ extra })
      .eq("organization_id", organization_id)
      .eq("service", "whatsapp")
      .eq("address", address)
      .throwOnError();
  }
}

/**
 * phone_number_quality_update: a number's throughput, or its portfolio's
 * messaging limit, changed. Meta names the number by its display number.
 */
export async function recordPhoneNumberQuality(
  client: SupabaseClient<Database>,
  waba_id: string,
  value: WebhookPhoneNumberQualityValue,
  time: number | undefined,
) {
  const { display_phone_number, ...said } = value;
  const accounts = (await wabaAccounts(client, waba_id)).filter((account) =>
    digits(account.phone_number) === digits(display_phone_number)
  );

  if (!accounts.length) {
    log.warn("phone_number_quality_update: no connected account", {
      waba_id,
      display_phone_number,
    });
    return;
  }

  await setExtra(client, accounts, {
    phone_number_quality_update: replacing(said, [
      "event",
      "max_daily_conversations_per_business",
      "current_limit",
      "old_limit",
    ], time),
  });
}

/**
 * business_capability_update: the portfolio's messaging limit or its cap on
 * numbers changed. Said of the WABA, so every account of it takes it.
 */
export async function recordBusinessCapability(
  client: SupabaseClient<Database>,
  waba_id: string,
  value: WebhookBusinessCapabilityValue,
  time: number | undefined,
) {
  const accounts = await wabaAccounts(client, waba_id);

  if (!accounts.length) {
    log.warn("business_capability_update: no connected account", { waba_id });
    return;
  }

  await setExtra(client, accounts, {
    business_capability_update: replacing(value, [
      "max_daily_conversations_per_business",
      "max_phone_numbers_per_business",
      "max_phone_numbers_per_waba",
      "max_daily_conversation_per_phone",
    ], time),
  });
}

/**
 * message_template_quality_update: on every organization's copy of the
 * template. A template not copied yet takes it at its first listing only if
 * Meta says it again.
 */
export async function recordTemplateQuality(
  client: SupabaseClient<Database>,
  waba_id: string,
  value: WebhookTemplateQualityValue,
) {
  await client
    .from("whatsapp_templates")
    .update({ quality_score: value.new_quality_score })
    .eq("waba_id", waba_id)
    .eq("id", String(value.message_template_id))
    .throwOnError();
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
    .select("said:extra->user_preferences->marketing_messages->>timestamp")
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
        address_type: preference.phone_number ? "phone" : "bsuid",
        user_preferences: {
          marketing_messages: {
            value: preference.value,
            timestamp: preference.timestamp,
          },
        },
      },
    })
    .throwOnError();
}
