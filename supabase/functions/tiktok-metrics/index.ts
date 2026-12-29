import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import {
  createUnsecureClient,
  type Database,
  isServiceRole,
} from "../_shared/supabase.ts";
import {
  ensureFreshToken,
  flagExpiredToken,
  isDeadToken,
  tiktokApi,
} from "../_shared/tiktok.ts";

/**
 * Reads what TikTok tells of an account or of one of its posts into the
 * metrics table, as the metrics crons ask (04-06_metrics.sql): an account
 * once a day, a post at 2 and 7 days. An account that connects is read then
 * too, further back (readFirstMetrics). The values keep TikTok's names.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// TikTok settles a day over 24-48 hours: each run reads the last ones again.
const DAYS_READ = 3;

/**
 * What /business/get/ is asked for: the account's totals now, its values day
 * by day, and who follows it (only past 100 followers).
 */
const ACCOUNT_FIELDS = [
  "followers_count",
  "following_count",
  "total_likes",
  "videos_count",
  "video_views",
  "unique_video_views",
  "profile_views",
  "likes",
  "comments",
  "shares",
  "phone_number_clicks",
  "lead_submissions",
  "app_download_clicks",
  "bio_link_clicks",
  "email_clicks",
  "address_clicks",
  "daily_total_followers",
  "daily_new_followers",
  "daily_lost_followers",
  "audience_activity",
  "engaged_audience",
  "audience_ages",
  "audience_genders",
  "audience_countries",
  "audience_cities",
];

/** What /business/video/list/ is asked for of a post: its lifetime values. */
const POST_FIELDS = [
  "item_id",
  "likes",
  "comments",
  "shares",
  "favorites",
  "reach",
  "video_views",
  "total_time_watched",
  "average_time_watched",
  "full_video_watched_rate",
  "new_followers",
  "profile_views",
  "website_clicks",
  "phone_number_clicks",
  "lead_submissions",
  "app_download_clicks",
  "email_clicks",
  "address_clicks",
  "video_view_retention",
  "impression_sources",
  "audience_genders",
  "audience_countries",
  "audience_cities",
  "audience_types",
  "engagement_likes",
];

// Watch times are in seconds and the completion rate is a share of 1; the
// rest counts.
const UNITS: Record<string, "seconds" | "ratio"> = {
  total_time_watched: "seconds",
  average_time_watched: "seconds",
  full_video_watched_rate: "ratio",
};

type Client = SupabaseClient<Database>;
type MetricRow = Database["public"]["Tables"]["metrics"]["Insert"];
type Value = Pick<
  MetricRow,
  "metric" | "dimension" | "breakdown" | "unit" | "value"
>;
type Answer = Record<string, unknown>;
type Account = { organization_id: string; address: string };

/**
 * The values in what TikTok answered, under its names: a number is a total;
 * a list splits one by what its items name (`age`, `country`, the `second`
 * of the video), each a share of 1 (`percentage`) or a `count`.
 */
function valuesOf(answer: Answer): Value[] {
  return Object.entries(answer).flatMap(([metric, value]): Value[] => {
    if (typeof value === "number") {
      return [{
        metric,
        dimension: null,
        breakdown: null,
        unit: UNITS[metric] ?? "count",
        value,
      }];
    }

    if (!Array.isArray(value)) return [];

    return (value as Answer[]).flatMap((item): Value[] => {
      const amount = item.percentage ?? item.count;
      const by = Object.entries(item).find(([key]) =>
        key !== "percentage" && key !== "count"
      );

      return typeof amount === "number" && by
        ? [{
          metric,
          dimension: by[0],
          breakdown: String(by[1]),
          unit: "percentage" in item ? "ratio" : "count",
          value: amount,
        }]
        : [];
    });
  });
}

/** Asks TikTok on an account's behalf; a token TikTok calls dead is flagged. */
async function ask<T>(
  client: Client,
  { organization_id, address }: Account,
  path: string,
  query: Record<string, unknown>,
): Promise<T> {
  const { data } = await client
    .from("organizations_addresses")
    .select("organization_id, address, extra, decrypted_vault")
    .eq("organization_id", organization_id)
    .eq("service", "tiktok")
    .eq("address", address)
    .single()
    .throwOnError();

  const access_token = await ensureFreshToken(client, data);

  return await tiktokApi<T>(path, {
    access_token,
    query: { business_id: address, ...query },
  }).catch(async (error) => {
    if (isDeadToken(error)) {
      await flagExpiredToken(client, organization_id, address);
    }

    throw error;
  });
}

/** The account's totals now, and its last `days`. */
async function readAccount(
  client: Client,
  account: Account,
  days = DAYS_READ,
): Promise<MetricRow[]> {
  const day = (ago: number) =>
    new Date(Date.now() - ago * DAY_MS).toISOString().slice(0, 10);

  const { metrics: daily = [], ...totals } = await ask<
    Answer & { metrics?: (Answer & { date: string })[] }
  >(client, account, "/business/get/", {
    start_date: day(days),
    end_date: day(1),
    fields: ACCOUNT_FIELDS,
  });

  const now = new Date().toISOString();
  const row = {
    organization_id: account.organization_id,
    service: "tiktok" as const,
    organization_address: account.address,
  };

  return [
    ...valuesOf(totals).map((value) => ({
      ...row,
      ...value,
      period: "lifetime",
      timestamp: now,
    })),
    ...daily.flatMap(({ date, ...values }) =>
      valuesOf(values).map((value) => ({
        ...row,
        ...value,
        period: "day",
        timestamp: `${date}T00:00:00Z`,
      }))
    ),
  ];
}

/** The post a publication holds: its lifetime values, as of now. */
async function readPost(
  client: Client,
  publication: string,
): Promise<MetricRow[]> {
  const { data: conversation } = await client
    .from("conversations")
    .select("organization_id, service, organization_address, external_id")
    .eq("id", publication)
    .single()
    .throwOnError();

  if (conversation.service !== "tiktok" || !conversation.external_id) {
    throw new Error(`Publication ${publication} holds no TikTok post`);
  }

  const { videos } = await ask<{ videos?: Answer[] }>(
    client,
    {
      organization_id: conversation.organization_id,
      address: conversation.organization_address,
    },
    "/business/video/list/",
    {
      fields: POST_FIELDS,
      filters: { video_ids: [conversation.external_id] },
    },
  );

  const post = videos?.[0];

  // Nothing is written, so the cron asks again while the snapshot is due.
  if (!post) {
    log.warn("TikTok has no such post", {
      publication,
      video_id: conversation.external_id,
    });
    return [];
  }

  const now = new Date().toISOString();

  return valuesOf(post).map((value) => ({
    organization_id: conversation.organization_id,
    service: "tiktok" as const,
    organization_address: conversation.organization_address,
    conversation_id: publication,
    ...value,
    period: "lifetime",
    timestamp: now,
  }));
}

Deno.serve(async (req) => {
  if (!isServiceRole(req.headers.get("Authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { publication, account, days } = (await req.json()) as {
    publication?: string;
    account?: Account;
    /** How many days back an account is read; the last ones when absent. */
    days?: number;
  };

  if (!publication && !account) {
    return new Response("Name a publication or an account", { status: 400 });
  }

  const client = createUnsecureClient();

  try {
    const rows = publication
      ? await readPost(client, publication)
      : await readAccount(client, account!, days);

    if (rows.length) {
      await client.from("metrics").insert(rows).throwOnError();
    }

    log.info("TikTok metrics read", {
      publication,
      account,
      values: rows.length,
    });

    return new Response();
  } catch (error) {
    log.error("Could not read TikTok metrics", {
      publication,
      account,
      error: error instanceof Error ? error.message : String(error),
    });

    return new Response("Could not read TikTok metrics", { status: 500 });
  }
});
