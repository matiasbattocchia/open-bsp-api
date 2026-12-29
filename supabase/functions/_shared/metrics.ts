/**
 * What Instagram and TikTok tell of the organization's accounts and their
 * posts (the metrics table), as Claude reads it: shared by the Claude Code
 * plugin and CLI (plugin/) and the remote MCP server (mcp/). Of each value,
 * the newest read counts.
 *
 * Neither Node nor Deno: the plugin bundles this for Node.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { publishingAccount, type Reader, stamp } from "./inbox.ts";
import { startOf } from "./split_text.ts";

/** How many days back the day-by-day values and the posts go by default. */
export const METRICS_DAYS = 7;
const MAX_DAYS = 90;
// A breakdown shows its largest parts.
const PARTS_SHOWN = 10;
const CAPTION_CLIP = 80;
// The most rows PostgREST answers with at once.
const PAGE = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const POST_KINDS = ["post", "reel", "story"];

type Value = {
  conversation_id: string | null;
  metric: string;
  dimension: string | null;
  breakdown: string | null;
  value: number;
  unit: string;
  timestamp: string;
  created_at: string;
};

const COLUMNS =
  "conversation_id, metric, dimension, breakdown, value, unit, timestamp, created_at";

/** A publication's post: the account's own row of a post kind. */
type Post = {
  conversation_id: string;
  timestamp: string;
  content: { kind?: string; text?: string };
};

export type MetricsAsked = {
  /** One account, by its @username or its address: its days and audience too. */
  account?: string;
  /** One publication: each read of its post, and its breakdowns. */
  publication?: string;
  /** How many days back the day-by-day values and the posts go. */
  days?: number;
};

type MetricsReader = Pick<Reader, "orgId" | "accounts" | "timeZone">;

/** The metrics tools' description of their arguments. */
export const METRICS_HELP = {
  tool:
    "How the organization's Instagram and TikTok accounts and their posts are doing, as the services tell: followers, views, reach, likes, comments, shares, saves, watch time, audience. Without arguments, each account's totals and its recent posts with their values; `account` adds its values day by day and its audience; `publication` gives each read of one post. An account is read once a day, a post 2 and 7 days after it went out (an Instagram story at 23 hours). Values keep the services' own names.",
  account:
    "One account: its @username or its address. Adds its values day by day, and its audience",
  publication:
    "One publication's id (as publish returns it, or a post's line here): each read of its post",
  days:
    `How many days back the day-by-day values and the posts go (default ${METRICS_DAYS}, up to ${MAX_DAYS})`,
};

// ── Reading ─────────────────────────────────────────────────────────────

type Paged = {
  range(from: number, to: number): PromiseLike<{
    data: unknown[] | null;
    error: { message: string } | null;
  }>;
};

/** Every row a query matches, a page at a time. */
async function every(query: () => Paged): Promise<Value[]> {
  const rows: Value[] = [];
  for (let from = 0;; from += PAGE) {
    const { data, error } = await query().range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []) as Value[]);
    if ((data?.length ?? 0) < PAGE) return rows;
  }
}

/** Of the rows that say the same, the newest read. */
function newest(rows: Value[], key: (row: Value) => string): Value[] {
  const kept = new Map<string, Value>();
  for (const row of rows) {
    const was = kept.get(key(row));
    if (!was || row.created_at >= was.created_at) kept.set(key(row), row);
  }
  return [...kept.values()];
}

const part = (v: Value) => `${v.metric}|${v.dimension}|${v.breakdown}`;

// ── Writing ─────────────────────────────────────────────────────────────

const short = (n: number) => String(Math.round(n * 10) / 10);

/** A time: 9.5s, 12.4 min, 2.1 h. */
const duration = (seconds: number) =>
  seconds < 120
    ? `${short(seconds)}s`
    : seconds < 7200
    ? `${short(seconds / 60)} min`
    : `${short(seconds / 3600)} h`;

/** A value in its unit: 1193, 42%, 9.5s. */
function amount({ value, unit }: Pick<Value, "value" | "unit">): string {
  switch (unit) {
    case "ratio":
      return `${short(value * 100)}%`;
    case "seconds":
      return duration(value);
    case "milliseconds":
      return duration(value / 1000);
    default:
      return short(value);
  }
}

const byMetric = (a: Value, b: Value) => a.metric.localeCompare(b.metric);

/** The totals, by name: views 1193 · reach 662. */
function totals(values: Value[]): string {
  return values
    .filter((v) => v.dimension === null)
    .sort(byMetric)
    .map((v) => `${v.metric} ${amount(v)}`)
    .join(" · ");
}

/** Each breakdown, a line with its largest parts. */
function breakdowns(values: Value[]): string[] {
  const groups = new Map<string, Value[]>();
  for (const v of values) {
    if (v.dimension === null) continue;
    const label = `${v.metric} by ${v.dimension}`;
    groups.set(label, [...groups.get(label) ?? [], v]);
  }

  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, group]) => {
      const more = group.length - PARTS_SHOWN;
      return `- ${label}: ${
        group
          .sort((a, b) => b.value - a.value)
          .slice(0, PARTS_SHOWN)
          .map((v) => `${v.breakdown} ${amount(v)}`)
          .join(" · ")
      }${more > 0 ? ` (and ${more} more)` : ""}`;
    });
}

/** Each part over several days: counts added up, the rest averaged. */
function overDays(values: Value[]): Value[] {
  const groups = new Map<string, Value[]>();
  for (const v of values) {
    groups.set(part(v), [...groups.get(part(v)) ?? [], v]);
  }

  return [...groups.values()].map((group) => {
    const sum = group.reduce((total, v) => total + Number(v.value), 0);
    return {
      ...group[0],
      value: group[0].unit === "count" ? sum : sum / group.length,
    };
  });
}

/** A day as the services count it, a UTC one: 28 Nov. */
const dayLabel = (date: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
  }).format(new Date(`${date}T00:00:00Z`));

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** How long after it went out a post was read: 23 hours, 7 days. */
function after(from: string, to: string): string {
  const hours = Math.round((Date.parse(to) - Date.parse(from)) / 3_600_000);
  return hours < 48
    ? plural(hours, "hour")
    : plural(Math.round(hours / 24), "day");
}

function caption(post: Post): string {
  const line = (post.content.text ?? "").split("\n")[0].trim();
  if (!line) return "";
  return ` ${
    JSON.stringify(
      line.length > CAPTION_CLIP ? `${startOf(line, CAPTION_CLIP)}…` : line,
    )
  }`;
}

const WHEN_READ =
  "a post is read 2 and 7 days after it went out, an Instagram story at 23 hours";

// ── Sections ────────────────────────────────────────────────────────────

/** The posts that went out on an account since a time, newest first. */
async function postsOf(
  supabase: SupabaseClient,
  reader: MetricsReader,
  service: string,
  address: string,
  since: string,
): Promise<Post[]> {
  const { data } = await supabase
    .from("messages")
    .select("conversation_id, timestamp, content, conversations!inner(type)")
    .eq("organization_id", reader.orgId)
    .eq("service", service)
    .eq("organization_address", address)
    .is("sender_address", null)
    .in("content->>kind", POST_KINDS)
    .eq("conversations.type", "publication")
    .not("conversations.external_id", "is", null)
    .gte("timestamp", since)
    .order("timestamp", { ascending: false })
    .throwOnError();
  return (data ?? []) as Post[];
}

/** A post in one line, with its values at the last read. */
function postLine(post: Post, values: Value[], timeZone?: string): string {
  const head = `- ${post.conversation_id}: ${post.content.kind ?? "post"}, ${
    stamp(post.timestamp, timeZone)
  }${caption(post)}`;
  if (!values.length) return `${head}: no values yet (${WHEN_READ})`;

  const read = values.reduce(
    (last, v) => v.created_at > last ? v.created_at : last,
    values[0].created_at,
  );
  return `${head}: after ${after(post.timestamp, read)}, ${totals(values)}`;
}

/**
 * An account: its totals as last read and its recent posts; in full, its
 * values day by day and its breakdowns too.
 */
async function accountSection(
  supabase: SupabaseClient,
  reader: MetricsReader,
  address: string,
  days: number,
  full: boolean,
): Promise<string[]> {
  const { service, label } = reader.accounts.get(address)!;
  const today = Date.parse(new Date().toISOString().slice(0, 10));
  const dates = Array.from(
    { length: days },
    (_, i) => new Date(today - (days - i) * DAY_MS).toISOString().slice(0, 10),
  );
  const since = `${dates[0]}T00:00:00Z`;

  const scope = () =>
    supabase
      .from("metrics")
      .select(COLUMNS)
      .eq("organization_id", reader.orgId)
      .eq("service", service)
      .eq("organization_address", address)
      .is("conversation_id", null);

  const lines = [`## ${label} (${service})`];

  // The totals and the audience, read together once a day: the last read's.
  const { data: last } = await scope()
    .eq("period", "lifetime")
    .order("created_at", { ascending: false })
    .limit(1)
    .throwOnError();
  const lifetime = last?.length
    ? newest(
      await every(() =>
        scope()
          .eq("period", "lifetime")
          .gte(
            "created_at",
            new Date(Date.parse(last[0].created_at) - DAY_MS).toISOString(),
          )
          .order("id")
      ),
      part,
    )
    : [];

  lines.push(
    lifetime.length
      ? `Totals, read ${stamp(last![0].created_at, reader.timeZone)}: ${
        totals(lifetime)
      }`
      : "Nothing read yet: an account is read once a day.",
  );

  if (full) {
    const daily = newest(
      await every(() =>
        scope().eq("period", "day").gte("timestamp", since).order("id")
      ),
      (v) => `${part(v)}|${v.timestamp}`,
    );

    const series = new Map<string, Map<string, Value>>();
    for (const v of daily) {
      if (v.dimension !== null) continue;
      const byDay = series.get(v.metric) ?? new Map();
      series.set(v.metric, byDay.set(v.timestamp.slice(0, 10), v));
    }

    if (series.size) {
      lines.push(
        "",
        `Day by day, ${dayLabel(dates[0])} to ${
          dayLabel(dates.at(-1)!)
        } (– not read):`,
        ...[...series]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([metric, byDay]) =>
            `- ${metric}: ${
              dates.map((d) => byDay.has(d) ? amount(byDay.get(d)!) : "–")
                .join(", ")
            }`
          ),
      );
    }

    const split = breakdowns(overDays(daily));
    if (split.length) lines.push("", "Breakdowns over those days:", ...split);

    const audience = breakdowns(lifetime);
    if (audience.length) {
      lines.push("", "Breakdowns, as last read:", ...audience);
    }
  }

  const posts = await postsOf(supabase, reader, service, address, since);
  const values = posts.length
    ? newest(
      await every(() =>
        supabase
          .from("metrics")
          .select(COLUMNS)
          .in("conversation_id", posts.map((p) => p.conversation_id))
          .is("dimension", null)
          .order("id")
      ),
      (v) => `${v.conversation_id}|${v.metric}`,
    )
    : [];

  lines.push(
    "",
    posts.length
      ? `Posts since ${dayLabel(dates[0])}, newest first:`
      : `No post known to have gone out since ${dayLabel(dates[0])}.`,
    ...posts.map((post) =>
      postLine(
        post,
        values.filter((v) => v.conversation_id === post.conversation_id),
        reader.timeZone,
      )
    ),
  );

  return lines;
}

/** One publication's post: each read of it, and its breakdowns as last read. */
async function publicationSection(
  supabase: SupabaseClient,
  reader: MetricsReader,
  id: string,
): Promise<string[]> {
  const { data: conv } = await supabase
    .from("conversations")
    .select("id, service, organization_address, type")
    .eq("organization_id", reader.orgId)
    .eq("id", id)
    .maybeSingle()
    .throwOnError();
  if (!conv || conv.type !== "publication") {
    throw new Error(`No publication ${id}`);
  }

  const { data: post } = await supabase
    .from("messages")
    .select("conversation_id, timestamp, content")
    .eq("conversation_id", id)
    .is("sender_address", null)
    .in("content->>kind", POST_KINDS)
    .order("timestamp")
    .limit(1)
    .maybeSingle()
    .throwOnError();

  const label = reader.accounts.get(conv.organization_address)?.label ??
    conv.organization_address;
  const lines = [
    post
      ? `## ${post.content.kind} on ${label} (${conv.service}), ${
        stamp(post.timestamp, reader.timeZone)
      }${caption(post)}`
      : `## A post on ${label} (${conv.service})`,
  ];

  const values = await every(() =>
    supabase
      .from("metrics")
      .select(COLUMNS)
      .eq("conversation_id", id)
      .order("id")
  );

  // A read is one insert: its rows share their created_at.
  const reads = new Map<string, Value[]>();
  for (const v of values) {
    reads.set(v.created_at, [...reads.get(v.created_at) ?? [], v]);
  }
  if (!reads.size) return [...lines, `No values yet: ${WHEN_READ}.`];

  for (const [read, rows] of reads) {
    lines.push(
      `${post ? `After ${after(post.timestamp, read)}` : "Read"} (${
        stamp(read, reader.timeZone)
      }): ${totals(rows)}`,
    );
  }

  const split = breakdowns([...reads.values()].at(-1)!);
  if (split.length) lines.push("", "Breakdowns, as last read:", ...split);

  return lines;
}

/**
 * The metrics, as Claude reads them: every Instagram and TikTok account's
 * totals and recent posts; one account in full; or one publication's post.
 */
export async function readMetrics(
  supabase: SupabaseClient,
  reader: MetricsReader,
  asked: MetricsAsked = {},
): Promise<string> {
  if (asked.account && asked.publication) {
    throw new Error("Ask for an account or a publication, not both");
  }

  const days = Math.min(
    Math.max(Math.round(Number(asked.days) || METRICS_DAYS), 1),
    MAX_DAYS,
  );
  const zone = reader.timeZone ??
    Intl.DateTimeFormat().resolvedOptions().timeZone;
  const footer = `Times are in ${zone}; days are the services' UTC days.`;

  if (asked.publication) {
    return [
      ...await publicationSection(supabase, reader, asked.publication),
      "",
      footer,
    ].join("\n");
  }

  const addresses = asked.account
    ? [publishingAccount(reader.accounts, asked.account).address]
    : [...reader.accounts]
      .filter(([, a]) => a.service === "instagram" || a.service === "tiktok")
      .map(([address]) => address);

  if (!addresses.length) {
    return "No Instagram or TikTok account here: connect one to read how it does.";
  }

  const sections = [];
  for (const address of addresses) {
    sections.push(
      (await accountSection(supabase, reader, address, days, !!asked.account))
        .join("\n"),
    );
  }

  return [
    ...sections,
    asked.account
      ? footer
      : `Name an account for its values day by day and its audience, a publication for each read of its post. ${footer}`,
  ].join("\n\n");
}
