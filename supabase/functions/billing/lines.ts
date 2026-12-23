/** A line of an invoice (billing.invoices_items), as far as Paddle needs it. */
export type InvoiceLine = {
  type: string;
  plan_id: string | null;
  product_id?: string | null;
  amount: number;
  description?: string | null;
  period_start?: string | null;
  period_end?: string | null;
};

/** To the cent, off the noise of adding decimals. */
export function toCents(amount: number): number {
  return Math.round(amount * 100) / 100;
}

/** Whether a line is charged once, on top of the plan. */
export function isExtra({ type }: InvoiceLine): boolean {
  return type === "overage";
}

function planName(plan_id: string): string {
  return plan_id[0].toUpperCase() + plan_id.slice(1);
}

/** What a line is called on Paddle's checkout and receipts. */
export function lineName(line: InvoiceLine): string {
  const { type, plan_id, product_id, description } = line;

  if (type === "plan") return planName(plan_id!);
  if (type === "credit") return `Unused days of ${planName(plan_id!)}`;
  if (type === "discount") return description ?? "Discount";
  return `Extra ${product_id}`;
}

function day(time: number): string {
  return new Date(time).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** A line's name with the days it pays for: "Starter (Dec 1 – Dec 10)". */
export function datedName(line: InvoiceLine): string {
  const { period_start, period_end } = line;
  if (!period_start || !period_end) return lineName(line);

  // The end is the day after the last one.
  const last = Date.parse(period_end) - 24 * 60 * 60 * 1000;

  return `${lineName(line)} (${day(Date.parse(period_start))} – ${day(last)})`;
}
