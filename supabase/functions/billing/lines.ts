/** A line of an invoice (billing.invoices_items), as far as its name needs. */
export type InvoiceLine = {
  type: string;
  plan_id: string | null;
  product_id?: string | null;
  amount: number;
  period_start?: string | null;
  period_end?: string | null;
};

/** To the cent, off the noise of adding decimals. */
export function toCents(amount: number): number {
  return Math.round(amount * 100) / 100;
}

function day(time: number): string {
  return new Date(time).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** What a line charges, with its days: "Starter plan (Dec 1 – Dec 31)". */
function lineName(line: InvoiceLine): string {
  const { type, plan_id, product_id, period_start, period_end } = line;
  const name = type === "plan"
    ? `${plan_id![0].toUpperCase()}${plan_id!.slice(1)} plan`
    : `Extra ${product_id}`;

  if (!period_start || !period_end) return name;

  // The end is the day after the last one.
  const last = Date.parse(period_end) - 24 * 60 * 60 * 1000;

  return `${name} (${day(Date.parse(period_start))} – ${day(last)})`;
}

/**
 * What a payment is for, on Dodo Payments' checkout and receipt. It shows one
 * amount for all of it: what is taken off is on the invoice in the app.
 */
export function describeLines(lines: InvoiceLine[]): string {
  return lines
    .filter(({ type }) => type === "plan" || type === "overage")
    .map(lineName)
    .join(" + ");
}
