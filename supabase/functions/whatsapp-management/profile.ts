import * as log from "../_shared/logger.ts";
import { ACCOUNTS_AT_ONCE, allSettledLimited } from "../_shared/concurrency.ts";
import { graphReason } from "../_shared/graph.ts";
import { sameExcept } from "../_shared/connections.ts";
import { storePicture } from "../_shared/media.ts";
import {
  type Changes,
  type Facts,
  keepStanding,
  messagingLimit,
} from "../_shared/whatsapp_standing.ts";
import type {
  createClient,
  WhatsAppBusinessProfile,
  WhatsAppOrganizationAddressExtra,
} from "../_shared/supabase.ts";

const API_VERSION = "v24.0";

// The sweep runs daily: a profile read a day ago, less an hour's slack for
// yesterday's run, is read again.
const PROFILE_TTL_MS = 23 * 60 * 60 * 1000;

type Client = ReturnType<typeof createClient>;

type BusinessProfileAnswer = {
  about?: string;
  description?: string;
  address?: string;
  email?: string;
  websites?: string[];
  vertical?: string;
  profile_picture_url?: string;
};

/**
 * The number's business profile as WhatsApp shows it now, its picture kept in
 * storage. Meta leaves out what the profile does not say, which is written
 * empty, so a field taken down goes; a picture that could not be stored is
 * left out, and the one before stays.
 */
export async function readBusinessProfile(
  client: Client,
  organization_id: string,
  phone_number_id: string,
  access_token: string,
): Promise<WhatsAppBusinessProfile> {
  const url = new URL(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}/whatsapp_business_profile`,
  );
  url.searchParams.set(
    "fields",
    "about,description,address,email,websites,vertical,profile_picture_url",
  );

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${access_token}` },
  });

  if (!response.ok) {
    const cause = await response.json().catch(() => ({}));

    throw new Error(
      `Could not read the business profile: ${
        graphReason(cause) ?? `HTTP ${response.status}`
      }`,
      { cause },
    );
  }

  const { data } = await response.json() as {
    data?: BusinessProfileAnswer[];
  };
  const profile = data?.[0] ?? {};

  const picture = profile.profile_picture_url
    ? await storePicture(
      client,
      organization_id,
      "whatsapp",
      phone_number_id,
      profile.profile_picture_url,
    )
    : "";

  return {
    about: profile.about ?? "",
    description: profile.description ?? "",
    address: profile.address ?? "",
    email: profile.email ?? "",
    websites: profile.websites ?? [],
    vertical: profile.vertical ?? "",
    ...(picture !== undefined && { picture }),
    read_at: new Date().toISOString(),
  };
}

/**
 * Where the number stands with Meta now: its quality rating, its throughput
 * and its business portfolio's messaging limit. Meta has no webhook for a
 * quality rating, and the others' webhooks only tell a change.
 */
export async function readStanding(
  phone_number_id: string,
  access_token: string,
): Promise<Facts> {
  const url = new URL(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}`,
  );
  url.searchParams.set(
    "fields",
    "quality_rating,throughput,whatsapp_business_manager_messaging_limit",
  );

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${access_token}` },
  });

  if (!response.ok) {
    const cause = await response.json().catch(() => ({}));

    throw new Error(
      `Could not read where the number stands: ${
        graphReason(cause) ?? `HTTP ${response.status}`
      }`,
      { cause },
    );
  }

  const answer = await response.json() as {
    quality_rating?: string;
    throughput?: { level?: string };
    whatsapp_business_manager_messaging_limit?: string | number;
  };

  return {
    quality_rating: answer.quality_rating || undefined,
    throughput: answer.throughput?.level || undefined,
    messaging_limit: messagingLimit(
      answer.whatsapp_business_manager_messaging_limit,
    ),
  };
}

/**
 * Reads and keeps where the number stands, and tells the organization's logs
 * what changed since the last word: a quality rating or a limit going down
 * as a warning. Best-effort: a failure is logged, and the next read tries
 * again.
 */
export async function keepReadStanding(
  client: Client,
  account: { organization_id: string; address: string },
  access_token: string,
) {
  let changes: Changes;

  try {
    const facts = await readStanding(account.address, access_token);
    changes = await keepStanding(
      client,
      account,
      facts,
      new Date().toISOString(),
    );
  } catch (error) {
    log.warn("Could not read where the WhatsApp number stands", {
      organization_id: account.organization_id,
      address: account.address,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  const QUALITY = ["RED", "YELLOW", "GREEN"];
  const rows = Object.entries(changes)
    .filter(([, change]) => change.was !== null)
    .map(([fact, change]) => {
      const worse = fact === "quality_rating"
        ? QUALITY.indexOf(change.now) < QUALITY.indexOf(change.was!)
        : fact === "messaging_limit" &&
          (limitCount(change.now) ?? Infinity) <
            (limitCount(change.was) ?? Infinity);

      return {
        organization_id: account.organization_id,
        organization_address: account.address,
        service: "whatsapp" as const,
        category: fact,
        level: worse ? "warning" as const : "info" as const,
        message: `${STANDING_NAMES[fact as keyof typeof STANDING_NAMES]} ${
          change.was!.toLowerCase()
        } → ${change.now.toLowerCase()}`,
        metadata: change,
      };
    });

  if (rows.length) {
    await client.from("logs").insert(rows).then(({ error }) => {
      if (error) {
        log.warn("Could not log where the WhatsApp number stands", {
          organization_id: account.organization_id,
          address: account.address,
          error: error.message,
        });
      }
    });
  }
}

const STANDING_NAMES = {
  quality_rating: "Quality rating",
  throughput: "Throughput",
  messaging_limit: "The portfolio's messaging limit",
};

/** A tier (TIER_2K) or a count as a count; unlimited or unknown, null. */
function limitCount(limit: string | null): number | null {
  const tier = limit?.match(/^TIER_(\d+)(K?)$/);
  if (tier) return Number(tier[1]) * (tier[2] ? 1000 : 1);
  return limit && /^\d+$/.test(limit) ? Number(limit) : null;
}

/**
 * Reads again the business profile of every connected number not read, or
 * found changed, within a day (a read finding it as it was writes nothing), so
 * the app shows the account as WhatsApp does: Meta has no webhook
 * for a profile edited in WhatsApp Manager. Where the number stands is read
 * with it (keepReadStanding). Run by the daily cron. A number
 * Meta answers doesn't exist is disconnected, as a send finds it; any other
 * failure waits for the next run.
 */
export async function readProfiles(client: Client) {
  const { data: rows } = await client
    .from("organizations_addresses")
    .select("organization_id, address, extra, decrypted_vault")
    .eq("service", "whatsapp")
    .eq("status", "connected")
    .throwOnError();

  const due = rows.filter((row) => {
    const extra = (row.extra ?? {}) as WhatsAppOrganizationAddressExtra;
    const readAt = extra.profile?.read_at
      ? Date.parse(extra.profile.read_at)
      : 0;
    return row.decrypted_vault?.access_token &&
      Date.now() - readAt >= PROFILE_TTL_MS;
  });

  const results = await allSettledLimited(
    due,
    ACCOUNTS_AT_ONCE,
    async (row) => {
      const { access_token } = row.decrypted_vault!;

      try {
        const profile = await readBusinessProfile(
          client,
          row.organization_id,
          row.address,
          access_token!,
        );

        const kept = (row.extra as WhatsAppOrganizationAddressExtra | null)
          ?.profile;
        if (!sameExcept(kept, profile, ["read_at"])) {
          await client
            .from("organizations_addresses")
            .update({ extra: { profile } })
            .eq("organization_id", row.organization_id)
            .eq("service", "whatsapp")
            .eq("address", row.address)
            .throwOnError();
        }

        await keepReadStanding(
          client,
          { organization_id: row.organization_id, address: row.address },
          access_token!,
        );
      } catch (error) {
        log.warn("Could not read the WhatsApp business profile", {
          organization_id: row.organization_id,
          address: row.address,
          error: error instanceof Error ? error.message : String(error),
        });

        // 100/33: the number doesn't exist (deleted, or its token lost it).
        // whatsapp-dispatcher reads a send's 100/33 alike: the account is
        // disconnected, which gives its place under the cap back, and shows
        // why until it is connected again.
        const cause = error instanceof Error
          ? error.cause as
            | { error?: { code?: number; error_subcode?: number } }
            | undefined
          : undefined;

        if (cause?.error?.code === 100 && cause.error.error_subcode === 33) {
          await client
            .from("organizations_addresses")
            .update({ status: "disconnected", issue: { reason: "deleted" } })
            .eq("organization_id", row.organization_id)
            .eq("service", "whatsapp")
            .eq("address", row.address)
            .eq("status", "connected")
            .throwOnError();
        }

        throw error;
      }
    },
  );

  const failed = results.filter((r) => r.status === "rejected").length;
  return { due: due.length, read: due.length - failed, failed };
}
