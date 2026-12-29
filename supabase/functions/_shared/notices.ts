/**
 * What the app heads its chat list with, for whoever reads elsewhere: the
 * invitations waiting, the quotas near their cap or at it, and the accounts
 * the service broke, each with what to do about it. The inbox and the status
 * of the Claude Code plugin, the CLI and the remote MCP server start with
 * them; neither Node nor Deno.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { activeIssue } from "./inbox.ts";
import { describeIssue, type IssueRow } from "./account_issue.ts";
import { type Invitation, listInvitations } from "./organizations.ts";
import { describeQuota, type Product, quotaLevel } from "./quota.ts";
import { startOf } from "./split_text.ts";

export type Notice = {
  /** What it is about, the same for as long as that stands. */
  id: string;
  text: string;
  /**
   * An inbox tells it once, as its email comes once: a limit may be where the
   * organization means to stay (three accounts of three).
   */
  once?: boolean;
};

/** Who reads the notices, and what they have at hand to act on them. */
export type NoticeReader = {
  supabase: SupabaseClient;
  org?: { id: string; name: string };
  /** The member reading; none for an API key. */
  agentId?: string;
  /** Theirs, for the invitations; none for an API key. */
  email?: string;
  /** The OpenBSP app, where each notice links to. */
  appUrl: string;
  /** How they accept an invitation, as a sentence. */
  join?: (invitation: Invitation) => string;
  /** What connects an account again, besides the app ("the setup tool"). */
  reconnect?: string;
};

/** When each notice was last told, by its id. */
export type Told = Record<string, string>;

/** A notice that still stands is told again after this long, but for `once`. */
const AGAIN_MS = 24 * 60 * 60 * 1000;

/** The accounts the tools connect; the rest, only the app. */
const CONNECTABLE = ["whatsapp", "whatsapp-web", "instagram", "tiktok"];

/**
 * A name someone else chose, in a text Claude takes as OpenBSP's: on one line,
 * short, and quoted.
 */
function quoted(name: string): string {
  const line = name.replace(/\s+/g, " ").replaceAll('"', "'").trim();
  return `"${line.length > 60 ? `${startOf(line, 60)}…` : line}"`;
}

async function invitationNotices(reader: NoticeReader): Promise<Notice[]> {
  const invitations = await listInvitations(reader.supabase, reader.email);

  return invitations.map((i) => ({
    id: `invitation:${i.id}`,
    text: [
      `You're invited to join ${
        i.organization_name ? quoted(i.organization_name) : "an organization"
      } as ${i.role === "member" ? "a member" : `an ${i.role}`}${
        i.invited_by_name ? `, by ${quoted(i.invited_by_name)}` : ""
      }.`,
      reader.join?.(i),
    ].filter(Boolean).join(" "),
  }));
}

type Subscription = {
  cycle_start: string;
  cycle_end: string;
  tiers: {
    tiers_products: {
      product_id: string;
      interval: string;
      cap: number | null;
      products: Product;
    }[];
  };
  plans: {
    plans_products: { product_id: string; included: number | null }[];
  } | null;
};

/** The quotas as the app's useQuotas works them out: usage against the tier. */
async function quotaNotices(reader: NoticeReader): Promise<Notice[]> {
  const { id, name } = reader.org!;
  const billing = reader.supabase.schema("billing");
  // A cycle is a month long: the current one's usage starts within this.
  const since = new Date(Date.now() - 32 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);

  const [{ data: subscription }, { data: usage }] = await Promise.all([
    billing.from("subscriptions")
      .select(
        "cycle_start, cycle_end, tiers(tiers_products(product_id, interval, cap, products(name, kind, unit))), plans(plans_products(product_id, included))",
      )
      .eq("organization_id", id)
      .maybeSingle()
      .throwOnError(),
    billing.from("usage")
      .select("product_id, interval, period, quantity")
      .eq("organization_id", id)
      .or(
        `interval.eq.lifetime,and(interval.eq.cycle,period.gte.${since})`,
      )
      .throwOnError(),
  ]);
  // Billing doesn't apply to it.
  if (!subscription) return [];

  const { cycle_start, cycle_end, tiers, plans } =
    subscription as unknown as Subscription;

  return tiers.tiers_products.flatMap((tier) => {
    const { product_id, interval, cap, products: product } = tier;
    const quantity = (usage ?? []).find((u) =>
      u.product_id === product_id && u.interval === interval &&
      (interval === "lifetime" || u.period === cycle_start)
    )?.quantity ?? 0;
    const grant = plans?.plans_products.find((p) =>
      p.product_id === product_id
    )?.included ?? null;

    const level = quotaLevel(product.kind, quantity, cap, grant);
    if (cap === null || !level) {
      return [];
    }

    const { lines, action } = describeQuota(
      name,
      product,
      { product_id, interval, level, quantity, cap },
      cycle_end,
      reader.appUrl,
    );
    return {
      id: `quota:${product_id}:${level}:${
        interval === "cycle" ? cycle_start : interval
      }`,
      text: `${lines.join(" ")} ${action.label}: ${action.url}`,
      once: true,
    };
  });
}

/**
 * The organization's accounts and the member's own: a colleague's personal
 * account is theirs to hear about.
 */
async function accountNotices(reader: NoticeReader): Promise<Notice[]> {
  const { id, name } = reader.org!;
  const { data } = await reader.supabase
    .from("organizations_addresses")
    .select("service, address, agent_id, extra, issue")
    .eq("organization_id", id)
    .not("issue", "is", null)
    .order("service")
    .throwOnError();

  return ((data ?? []) as IssueRow[]).flatMap((row) => {
    const issue = activeIssue(row);
    if (!issue || (row.agent_id && row.agent_id !== reader.agentId)) return [];

    const { subject, lines, action, reconnect } = describeIssue(
      name,
      row,
      reader.appUrl,
    );
    const what = reconnect && reader.reconnect &&
        CONNECTABLE.includes(row.service)
      ? `Reconnect it with ${reader.reconnect}, or at`
      : `${action.label}:`;
    return {
      id: `account:${row.service}:${row.address}:${issue.reason}`,
      text: `${subject}. ${lines.join(" ")} ${what} ${action.url}`,
    };
  });
}

/**
 * The notices that stand for the reader. One that can't be read (a backend
 * without billing) is left out: the rest, and the inbox they head, still come.
 */
export async function readNotices(reader: NoticeReader): Promise<Notice[]> {
  const read = await Promise.allSettled([
    invitationNotices(reader),
    ...(reader.org ? [quotaNotices(reader), accountNotices(reader)] : []),
  ]);
  return read.flatMap((r) => r.status === "fulfilled" ? r.value : []);
}

/**
 * The notices an inbox tells, which may be checked every few minutes: the new
 * ones, and those not told in the last day. With them, what to remember as
 * told, when it changed: one that no longer stands is forgotten, so it is new
 * if it comes back.
 */
export function dueNotices(
  notices: Notice[],
  told: Told,
  now: Date = new Date(),
): { due: Notice[]; told?: Told } {
  const due = notices.filter(({ id, once }) => {
    const at = Date.parse(told[id]);
    return isNaN(at) || (!once && now.getTime() - at >= AGAIN_MS);
  });
  const standing = Object.fromEntries(
    notices.map(({ id }) => [
      id,
      due.some((d) => d.id === id) ? now.toISOString() : told[id],
    ]),
  );
  const changed = due.length > 0 ||
    Object.keys(told).some((id) => !(id in standing));

  return { due, ...(changed && { told: standing }) };
}

/** The notices as a text starts with them; nothing when there are none. */
export function describeNotices(notices: Notice[]): string[] {
  return notices.length
    ? [
      "From OpenBSP, for the user to know:",
      ...notices.map(({ text }) => `- ${text}`),
      "",
    ]
    : [];
}
