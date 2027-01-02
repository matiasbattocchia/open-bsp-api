/**
 * A quota about to meet its cap or capped already, in words: the figures, what
 * stops and when it renews. The email about it says this, and so do the
 * notices of the plugin, the CLI and the remote MCP server (notices.ts);
 * neither Node nor Deno.
 */

export type Product = { name: string; kind: string; unit: string };

export type QuotaLevel = "near" | "capped";

/** A billing.alerts row, or the same worked out from the usage. */
export type Quota = {
  product_id: string;
  interval: string;
  level: string;
  quantity: number;
  cap: number;
};

/**
 * How close a quantity is to its cap, as billing.quota_level (what emails) and
 * the app's quotaStatus read it. Undefined with room to spare, or no cap.
 */
export function quotaLevel(
  kind: string,
  quantity: number,
  cap: number | null,
  grant: number | null,
): QuotaLevel | undefined {
  if (cap === null) return undefined;

  // A balance runs down: its cap is a floor.
  if (kind === "balance") {
    if (quantity <= cap) return "capped";
    const spendable = (grant ?? 0) - cap;
    return spendable > 0 && quantity - cap <= spendable * 0.2
      ? "near"
      : undefined;
  }

  if (quantity >= cap) return "capped";
  return quantity >= cap * 0.8 ? "near" : undefined;
}

/** What stops working at the cap, by the trigger that enforces it. */
const CONSEQUENCE: Record<string, string> = {
  messages: "sending messages pauses; incoming messages keep arriving",
  conversations: "new conversations can't be started",
  storage:
    "files can't be uploaded, and incoming media arrives without its file",
  organizations_addresses: "no more accounts can be connected",
  ai_credits: "AI agents without their own API key stop replying",
};

// Rounded down, so usage short of the cap never reads as the cap itself
// (0.998 GB is "0.99 GB of 1 GB", not "1 GB of 1 GB" at 99%).
function amount(quantity: number, unit: string) {
  const number = (Math.floor(quantity * 100) / 100).toLocaleString("en-US", {
    maximumFractionDigits: 2,
  });
  if (unit === "usd") return `$${number}`;
  if (unit === "count") return number;
  return `${number} ${unit.toUpperCase()}`;
}

/**
 * A quota near its cap or at it, the same for every member who hears of it.
 * `cycleEnd` is the day the organization's billing cycle ends (YYYY-MM-DD),
 * when a cycle's quota renews.
 */
export function describeQuota(
  org: string,
  product: Product,
  alert: Quota,
  cycleEnd: string | null,
  appUrl: string,
): {
  subject: string;
  lines: string[];
  action: { label: string; url: string };
} {
  const name = product.name;
  const capped = alert.level === "capped";
  const perCycle = alert.interval === "cycle";
  const used = amount(alert.quantity, product.unit);
  const cap = amount(alert.cap, product.unit);
  const consequence = CONSEQUENCE[alert.product_id] ??
    "it can't be used any further";

  let subject: string;
  let summary: string;

  if (product.kind === "balance") {
    subject = capped
      ? `${org} has run out of ${name}`
      : `${org} is running low on ${name}`;
    summary = capped
      ? `${org} has no ${name} left.`
      : `${org} has ${used} of ${name} left.`;
  } else {
    const percent = Math.floor((alert.quantity / alert.cap) * 100);
    subject = capped
      ? `${org} reached its ${name.toLowerCase()} limit`
      : `${org} is at ${percent}% of its ${name.toLowerCase()} limit`;
    summary = `${org} has used ${used} of ${cap} ${name.toLowerCase()}${
      perCycle ? " this billing period" : ""
    }.`;
  }

  const effect = capped
    ? `${consequence[0].toUpperCase()}${consequence.slice(1)}.`
    : `At the limit, ${consequence}.`;

  const renewal = perCycle && cycleEnd
    ? `The quota renews on ${
      new Date(cycleEnd).toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        timeZone: "UTC",
      })
    }.`
    : null;

  // AI credits come once, and no plan brings more of them.
  const solution = alert.product_id === "ai_credits"
    ? {
      line:
        "Add your AI provider's API key to each agent and it goes on answering, on any plan.",
      action: { label: "See agents", url: `${appUrl}/agents` },
    }
    : {
      line: "A higher plan raises the limit.",
      action: { label: "See plans", url: `${appUrl}/settings/plans` },
    };

  return {
    subject,
    lines: [summary, effect, ...(renewal ? [renewal] : []), solution.line],
    action: solution.action,
  };
}
