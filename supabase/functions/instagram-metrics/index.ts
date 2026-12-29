import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { allSettledLimited } from "../_shared/concurrency.ts";
import {
  createUnsecureClient,
  type Database,
  type IgErrorResponse,
  isServiceRole,
} from "../_shared/supabase.ts";
import { flagExpiredToken } from "../_shared/instagram.ts";
import { graph, InstagramError } from "../instagram-dispatcher/graph.ts";
import { type Insight, type Value, valuesOf } from "./insights.ts";

/**
 * Reads what Instagram tells of an account or of one of its posts into the
 * metrics table, as the metrics crons ask (04-06_metrics.sql): an account
 * once a day, a post at 2 and 7 days, a story at 23 hours. An account that
 * connects is read then too, further back (readFirstMetrics). The values keep
 * Instagram's names. Needs instagram_business_manage_insights.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// Instagram settles a day over up to 48 hours: each run reads the last ones
// again.
const DAYS_READ = 3;

// Each day is several requests: a longer read takes a few days at a time.
const DAYS_AT_ONCE = 5;

/** What a post is asked for: each kind takes its own metrics. */
const POST_METRICS: Record<string, string[]> = {
  post: [
    "comments",
    "follows",
    "likes",
    "profile_visits",
    "reach",
    "saved",
    "shares",
    "total_interactions",
    "views",
  ],
  reel: [
    "comments",
    "ig_reels_avg_watch_time",
    "ig_reels_video_view_total_time",
    "likes",
    "reach",
    "saved",
    "shares",
    "total_interactions",
    "views",
  ],
  story: [
    "follows",
    "link_clicks",
    "profile_visits",
    "reach",
    "replies",
    "shares",
    "total_interactions",
    "views",
  ],
};

/**
 * A post's metrics split by a dimension. Each is asked for on its own: with
 * a breakdown, Instagram takes no metric that lacks it.
 */
const POST_BREAKDOWNS: Record<string, [string, string][]> = {
  post: [["profile_activity", "action_type"]],
  reel: [],
  story: [
    ["profile_activity", "action_type"],
    ["navigation", "story_navigation_action_type"],
  ],
};

/** An account's day. */
const ACCOUNT_METRICS = [
  "accounts_engaged",
  "comments",
  "likes",
  "reach",
  "replies",
  "reposts",
  "saves",
  "shares",
  "total_interactions",
  "views",
];

/** An account's day split by a dimension, each asked for on its own. */
const ACCOUNT_BREAKDOWNS: [string, string][] = [
  ["follows_and_unfollows", "follow_type"],
  ["profile_links_taps", "contact_button_type"],
];

/** Who follows the account, by each of these (only past 100 followers). */
const DEMOGRAPHICS = ["age", "city", "country", "gender"];

type Client = SupabaseClient<Database>;
type MetricRow = Database["public"]["Tables"]["metrics"]["Insert"];
type Account = {
  organization_id: string;
  address: string;
  access_token: string;
};

/** Graph's error code, when Instagram refused. */
function codeOf(error: unknown): number | undefined {
  return error instanceof InstagramError
    ? (error.cause as IgErrorResponse | undefined)?.error?.code
    : undefined;
}

/** The account and its token. */
async function accountOf(
  client: Client,
  organization_id: string,
  address: string,
): Promise<Account> {
  const { data } = await client
    .from("organizations_addresses")
    .select("access_token:decrypted_vault->>access_token")
    .eq("organization_id", organization_id)
    .eq("service", "instagram")
    .eq("address", address)
    .single()
    .throwOnError();

  if (!data.access_token) {
    throw new Error(`Instagram account ${address} holds no token`);
  }

  return { organization_id, address, access_token: data.access_token };
}

/** A node's insights: the account's or a post's. */
async function insights(
  account: Account,
  node: string,
  params: Record<string, string>,
): Promise<Value[]> {
  const { data } = await graph<{ data?: Insight[] }>(
    "GET",
    `${node}/insights`,
    params,
    account.access_token,
    `Instagram refused the insights of ${node}`,
  );

  return valuesOf(data ?? []);
}

/**
 * What a breakdown adds: one that fails is left out, and the rest is still
 * read. A dead token is not a breakdown's problem.
 */
async function besides(read: Promise<Value[]>): Promise<Value[]> {
  return await read.catch((error) => {
    if (codeOf(error) === 190) throw error;

    log.warn("Instagram refused a breakdown", {
      error: error instanceof InstagramError ? error.cause : String(error),
    });
    return [];
  });
}

/** The account's totals now, its last `days`, and who follows it. */
async function readAccount(
  account: Account,
  days = DAYS_READ,
): Promise<MetricRow[]> {
  const now = new Date().toISOString();
  const today = Date.parse(now.slice(0, 10));
  const starts = Array.from(
    { length: days },
    (_, i) => today - (i + 1) * DAY_MS,
  );

  const row = {
    organization_id: account.organization_id,
    service: "instagram" as const,
    organization_address: account.address,
  };
  const lifetime = (values: Value[]) =>
    values.map((value) => ({
      ...row,
      ...value,
      period: "lifetime",
      timestamp: now,
    }));

  // Its totals now, on the account itself.
  const profile = await graph<Record<string, unknown>>(
    "GET",
    account.address,
    { fields: "followers_count,follows_count,media_count" },
    account.access_token,
    `Instagram refused the account ${account.address}`,
  );

  const totals: Value[] = Object.entries(profile).flatMap((
    [metric, value],
  ): Value[] =>
    typeof value === "number"
      ? [{ metric, dimension: null, breakdown: null, unit: "count", value }]
      : []
  );

  // Each day on its own: Instagram sums what since..until spans.
  const readDay = async (start: number): Promise<MetricRow[]> => {
    const range = {
      period: "day",
      metric_type: "total_value",
      since: String(start / 1000),
      until: String((start + DAY_MS) / 1000 - 1),
    };

    const values = [
      ...await insights(account, account.address, {
        ...range,
        metric: ACCOUNT_METRICS.join(","),
      }),
      ...(await Promise.all(
        ACCOUNT_BREAKDOWNS.map(([metric, breakdown]) =>
          besides(
            insights(account, account.address, { ...range, metric, breakdown }),
          )
        ),
      )).flat(),
    ];

    const timestamp = new Date(start).toISOString();
    return values.map((value) => ({
      ...row,
      ...value,
      period: "day",
      timestamp,
    }));
  };

  const daily = await Promise.all(starts.slice(0, DAYS_READ).map(readDay));

  // Instagram may have nothing that far back, as of an account that turned
  // professional since: a day it refuses is left out.
  const earlier = await allSettledLimited(
    starts.slice(DAYS_READ),
    DAYS_AT_ONCE,
    readDay,
  );
  const refused = earlier.filter((day) => day.status === "rejected");

  if (refused.length) {
    const { reason } = refused[0];
    log.warn("Instagram refused some of an account's earlier days", {
      address: account.address,
      days: refused.length,
      error: reason instanceof InstagramError ? reason.cause : String(reason),
    });
  }

  const followers = await Promise.all(
    DEMOGRAPHICS.map((breakdown) =>
      besides(insights(account, account.address, {
        metric: "follower_demographics",
        period: "lifetime",
        metric_type: "total_value",
        timeframe: "this_month",
        breakdown,
      }))
    ),
  );

  return [
    ...lifetime(totals),
    ...daily.flat(),
    ...earlier.flatMap((day) => day.status === "fulfilled" ? day.value : []),
    ...lifetime(followers.flat()),
  ];
}

/** A publication's post: its account, its media id, what it went out as. */
type Post = {
  publication: string;
  organization_id: string;
  address: string;
  media: string;
  kind: string;
};

async function postOf(client: Client, publication: string): Promise<Post> {
  const { data: conversation } = await client
    .from("conversations")
    .select("organization_id, service, organization_address, external_id")
    .eq("id", publication)
    .single()
    .throwOnError();

  if (conversation.service !== "instagram" || !conversation.external_id) {
    throw new Error(`Publication ${publication} holds no Instagram post`);
  }

  // What it was published as, which says what Instagram measures of it.
  const { data: post } = await client
    .from("messages")
    .select("kind:content->>kind")
    .eq("conversation_id", publication)
    .is("sender_address", null)
    .in("content->>kind", ["post", "reel", "story"])
    .order("timestamp")
    .limit(1)
    .single()
    .throwOnError();

  return {
    publication,
    organization_id: conversation.organization_id,
    address: conversation.organization_address,
    media: conversation.external_id,
    kind: post.kind ?? "post",
  };
}

/** The post's lifetime values, as of now. */
async function readPost(account: Account, post: Post): Promise<MetricRow[]> {
  const values = await insights(account, post.media, {
    metric: POST_METRICS[post.kind].join(","),
  }).catch((error) => {
    // A story seen by fewer than 5 has nothing to show.
    if (post.kind === "story" && codeOf(error) === 10) return [];
    throw error;
  });

  if (!values.length) {
    log.warn("Instagram has nothing to show of the post", post);
    return [];
  }

  const parts = await Promise.all(
    POST_BREAKDOWNS[post.kind].map(([metric, breakdown]) =>
      besides(insights(account, post.media, { metric, breakdown }))
    ),
  );

  const now = new Date().toISOString();

  return [...values, ...parts.flat()].map((value) => ({
    organization_id: post.organization_id,
    service: "instagram" as const,
    organization_address: post.address,
    conversation_id: post.publication,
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
    account?: { organization_id: string; address: string };
    /** How many days back an account is read; the last ones when absent. */
    days?: number;
  };

  if (!publication && !account) {
    return new Response("Name a publication or an account", { status: 400 });
  }

  const client = createUnsecureClient();

  // Whose token is used, flagged should Instagram call it dead.
  let owner = account;

  try {
    const post = publication ? await postOf(client, publication) : undefined;
    owner = post ?? account!;

    const read = await accountOf(client, owner.organization_id, owner.address);
    const rows = post
      ? await readPost(read, post)
      : await readAccount(read, days);

    if (rows.length) {
      await client.from("metrics").insert(rows).throwOnError();
    }

    log.info("Instagram metrics read", {
      publication,
      account,
      values: rows.length,
    });

    return new Response();
  } catch (error) {
    if (codeOf(error) === 190 && owner) {
      await flagExpiredToken(client, owner.organization_id, owner.address);
    }

    log.error("Could not read Instagram metrics", {
      publication,
      account,
      error: error instanceof InstagramError
        ? error.cause
        : error instanceof Error
        ? error.message
        : String(error),
    });

    return new Response("Could not read Instagram metrics", { status: 500 });
  }
});
