import type { SupabaseClient } from "@supabase/supabase-js";
import {
  paddle,
  paddleClientToken,
  type PaddleTransaction,
  toMinor,
} from "../_shared/paddle.ts";
import type { Database } from "../_shared/supabase.ts";
import { PlanChangeError } from "./plans.ts";

/** What the browser opens Paddle's checkout with. */
export type Checkout = { transaction_id: string; client_token: string };

type Line = {
  type: "plan" | "discount";
  amount: number;
  description?: string | null;
};

/** An unpaid invoice, and what its succeeded payments have not covered. */
export type Outstanding = { id: string; number: number; due: number };

/** The organization's unpaid invoices, oldest first. */
export async function outstandingInvoices(
  db: SupabaseClient<Database>,
  organization_id: string,
): Promise<Outstanding[]> {
  const { data } = await db
    .schema("billing")
    .from("invoices")
    .select("id, number, subtotal, payments(amount, status)")
    .eq("organization_id", organization_id)
    .eq("status", "issued")
    .order("number")
    .throwOnError();

  return data.map(({ id, number, subtotal, payments }) => ({
    id,
    number,
    due: Math.round(
      (subtotal - payments
        .filter((p) => p.status === "succeeded")
        .reduce((sum, p) => sum + p.amount, 0)) * 100,
    ) / 100,
  }));
}

/** An item Paddle charges with no catalog behind it: the price is ours. */
function item(
  name: string,
  amount: number,
  currency: string,
  monthly: boolean,
) {
  return {
    quantity: 1,
    price: {
      name,
      description: name,
      unit_price: {
        amount: toMinor(amount, currency),
        currency_code: currency,
      },
      ...(monthly && { billing_cycle: { interval: "month", frequency: 1 } }),
      quantity: { minimum: 1, maximum: 1 },
      product: { name: `OpenBSP ${name}`, tax_category: "saas" },
    },
  };
}

/**
 * Opens a checkout at Paddle, in one payment: every unpaid invoice of the
 * organization and, with `plan_id`, its move from a free plan to that one,
 * which starts a subscription there. What it is for is kept in
 * billing.checkouts, which the webhook settles from.
 */
export async function openCheckout(
  db: SupabaseClient<Database>,
  { organization_id, plan_id, agent_id }: {
    organization_id: string;
    plan_id: string | null;
    agent_id: string | null;
  },
): Promise<Checkout> {
  const client_token = paddleClientToken();

  if (!client_token) {
    throw new PlanChangeError("Online payments are not set up", 501);
  }

  const billing = db.schema("billing");

  const [{ data: subscription }, { data: account }, { data: plan }, invoices] =
    await Promise.all([
      billing
        .from("subscriptions")
        .select("plans(price)")
        .eq("organization_id", organization_id)
        .maybeSingle()
        .throwOnError(),
      billing
        .from("accounts")
        .select("paddle_customer_id")
        .eq("organization_id", organization_id)
        .maybeSingle()
        .throwOnError(),
      billing
        .from("plans")
        .select("id, price, currency")
        .eq("id", plan_id ?? "")
        .eq("active", true)
        .maybeSingle()
        .throwOnError(),
      outstandingInvoices(db, organization_id),
    ]);

  if (!subscription) {
    throw new PlanChangeError(
      "The organization has no subscription: billing does not apply to it",
      409,
    );
  }

  if (plan_id && !plan) throw new PlanChangeError(`No plan ${plan_id}`, 404);

  if (plan && !(plan.price > 0)) {
    throw new PlanChangeError(`Plan ${plan.id} costs nothing`, 409);
  }

  if (plan && (subscription.plans?.price ?? 0) > 0) {
    throw new PlanChangeError(
      "The organization pays for a plan already: change it instead",
      409,
    );
  }

  if (!plan && !invoices.length) {
    throw new PlanChangeError("The organization owes nothing", 409);
  }

  const currency = plan?.currency ?? "USD";
  let discount: Line | undefined;

  if (plan) {
    const today = new Date().toISOString().slice(0, 10);
    const { data: lines } = await billing
      .rpc("discounted", {
        _organization_id: organization_id,
        _lines: [{
          type: "plan",
          plan_id: plan.id,
          amount: plan.price,
          period_start: today,
        }],
      })
      .throwOnError();

    discount = (lines as Line[]).find((line) => line.type === "discount");
  }

  const amount = (plan?.price ?? 0) + (discount?.amount ?? 0) +
    invoices.reduce((sum, invoice) => sum + invoice.due, 0);

  const planName = plan && plan.id[0].toUpperCase() + plan.id.slice(1);

  const transaction = await paddle<PaddleTransaction>("POST", "/transactions", {
    currency_code: currency,
    items: [
      ...(plan ? [item(planName!, plan.price, currency, true)] : []),
      ...invoices.map((invoice) =>
        item(`Invoice ${invoice.number}`, invoice.due, currency, false)
      ),
    ],
    ...(discount && {
      discount: {
        type: "flat",
        amount: toMinor(-discount.amount, currency),
        description: discount.description ?? "Discount",
        recur: false,
      },
    }),
    ...(account?.paddle_customer_id && {
      customer_id: account.paddle_customer_id,
    }),
    // For whoever reads it in Paddle's dashboard.
    custom_data: { organization_id },
  });

  await billing
    .from("checkouts")
    .insert({
      id: transaction.id,
      organization_id,
      agent_id,
      plan_id: plan?.id ?? null,
      price: plan?.price ?? null,
      invoices: invoices.map(({ id, due }) => ({
        invoice_id: id,
        amount: due,
      })),
      currency,
      amount: Math.round(amount * 100) / 100,
    })
    .throwOnError();

  return { transaction_id: transaction.id, client_token };
}
