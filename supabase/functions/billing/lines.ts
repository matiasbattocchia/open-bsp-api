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
  return type === "upgrade" || type === "overage";
}

function planName(plan_id: string): string {
  return plan_id[0].toUpperCase() + plan_id.slice(1);
}

/** What a line is called on Paddle's checkout and receipts. */
export function lineName({ type, plan_id, product_id }: InvoiceLine): string {
  if (type === "plan") return planName(plan_id!);
  if (type === "upgrade") return `Upgrade to ${planName(plan_id!)}`;
  return `Extra ${product_id}`;
}
