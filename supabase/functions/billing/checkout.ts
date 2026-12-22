import type { SupabaseClient } from "@supabase/supabase-js";
import {
  paddle,
  paddleClientToken,
  paddleItem,
  type PaddleSubscription,
  type PaddleTransaction,
  toMinor,
} from "../_shared/paddle.ts";
import type { Database } from "../_shared/supabase.ts";
import { endSubscription } from "./collect.ts";
import { type InvoiceLine, isExtra, lineName, toCents } from "./lines.ts";
import { PlanChangeError } from "./plans.ts";

/** What the browser opens Paddle's checkout with. */
export type Checkout = { transaction_id: string; client_token: string };

/** An unpaid invoice. */
export type Outstanding = {
  id: string;
  number: number;
  /** What its succeeded payments have not covered. */
  due: number;
  /** Handed over to the subscription at Paddle, which has yet to charge it. */
  pending: boolean;
  /** A payment of it was refused. */
  failed: boolean;
  /** Left unpaid past its last day, it cost the organization its plan. */
  ended: boolean;
  /** Its lines, when nothing was paid of it. */
  lines: InvoiceLine[];
};

/** The organization's unpaid invoices, oldest first. */
export async function outstandingInvoices(
  db: SupabaseClient<Database>,
  organization_id: string,
): Promise<Outstanding[]> {
  const { data } = await db
    .schema("billing")
    .from("invoices")
    .select(
      "id, number, subtotal, ended_plan_id, payments(amount, status), invoices_items(type, plan_id, product_id, amount, description, period_start, period_end)",
    )
    .eq("organization_id", organization_id)
    .eq("status", "issued")
    .order("number")
    .throwOnError();

  return data.map((invoice) => {
    const { id, number, subtotal, payments, invoices_items } = invoice;
    const paid = payments
      .filter((p) => p.status === "succeeded")
      .reduce((sum, p) => sum + p.amount, 0);

    return {
      id,
      number,
      due: toCents(subtotal - paid),
      pending: payments.some((p) => p.status === "pending"),
      failed: payments.some((p) => p.status === "failed"),
      ended: invoice.ended_plan_id !== null,
      lines: paid ? [] : invoices_items,
    };
  });
}

/**
 * The checkout of an organization with a subscription at Paddle, which pays
 * its invoices: the payment it failed to make, to make with another card (and
 * the ones after with it), so it is never charged twice. Null when there is
 * none to retry: what is owed takes a payment of its own.
 */
async function retryCollection(
  paddle_subscription_id: string,
  invoices: Outstanding[],
): Promise<PaddleTransaction | null> {
  if (invoices.some((invoice) => invoice.pending || !invoice.failed)) {
    throw new PlanChangeError(
      "The invoice is about to be charged to the saved payment method",
      409,
    );
  }

  const { status } = await paddle<PaddleSubscription>(
    "GET",
    `/subscriptions/${paddle_subscription_id}`,
  );

  if (status !== "past_due") return null;

  return await paddle<PaddleTransaction>(
    "GET",
    `/subscriptions/${paddle_subscription_id}/update-payment-method-transaction`,
  );
}

/**
 * The period a plan's line pays for, as Paddle takes it: from noon to noon
 * (UTC), when it renews (alignRenewal in paddle-webhook), which is the day its
 * checkout says. It takes no start in the future, as a morning's would be.
 */
function billingPeriod({ period_start, period_end }: InvoiceLine) {
  const start = Math.min(
    Date.parse(`${period_start}T12:00:00Z`),
    Date.now() - 60_000,
  );

  return {
    starts_at: new Date(start).toISOString(),
    ends_at: `${period_end}T12:00:00Z`,
  };
}

/**
 * Opens a checkout at Paddle, in one payment: every unpaid invoice of the
 * organization and, with `plan_id`, its move from a free plan to that one.
 * The plan starts a subscription there, which pays the invoices that follow;
 * so does the invoice of the cycle in course, for an organization that pays
 * for a plan without one. What it is for is kept in billing.checkouts, which
 * the webhook settles from.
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
        .select("cycle_end, plans(price)")
        .eq("organization_id", organization_id)
        .maybeSingle()
        .throwOnError(),
      billing
        .from("accounts")
        .select("paddle_customer_id, paddle_subscription_id")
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

  let paddle_subscription_id = account?.paddle_subscription_id ?? null;

  // On a free plan, with nothing left for the subscription to charge: it ends
  // now, as it would within the hour (collect), so what it failed to charge is
  // not tried again next to this payment.
  if (
    paddle_subscription_id && !((subscription.plans?.price ?? 0) > 0) &&
    invoices.every(({ pending, failed, ended }) =>
      !pending && (failed || ended)
    )
  ) {
    await endSubscription(db, { organization_id, paddle_subscription_id });
    paddle_subscription_id = null;
  }

  if (paddle_subscription_id) {
    if (plan) {
      throw new PlanChangeError(
        "The subscription to the last plan is ending: try again in an hour",
        409,
      );
    }

    const retry = await retryCollection(paddle_subscription_id, invoices);

    if (retry) return { transaction_id: retry.id, client_token };
  }

  const currency = plan?.currency ?? "USD";
  let lines: InvoiceLine[] = [];

  if (plan) {
    const today = new Date().toISOString().slice(0, 10);
    const { data: end } = await billing
      .rpc("cycle_start_at", { _anchor: today, _on: today, _cycles: 1 })
      .throwOnError();

    const { data } = await billing
      .rpc("discounted", {
        _organization_id: organization_id,
        _lines: [{
          type: "plan",
          plan_id: plan.id,
          amount: plan.price,
          period_start: today,
          period_end: end,
        }],
      })
      .throwOnError();

    lines = data as InvoiceLine[];
  }

  // The invoice that charges the plan for the cycle in course.
  const current = plan || paddle_subscription_id
    ? undefined
    : invoices.find(({ lines }) =>
      lines.some((line) =>
        line.type === "plan" && line.period_end === subscription.cycle_end
      )
    );

  if (current) lines = current.lines;

  const planLine = lines.find((line) => line.type === "plan");
  const discount = lines.find((line) => line.type === "discount");

  const amount = lines.reduce((sum, line) => sum + line.amount, 0) +
    invoices
      .filter((invoice) => invoice !== current)
      .reduce((sum, invoice) => sum + invoice.due, 0);

  const transaction = await paddle<PaddleTransaction>("POST", "/transactions", {
    currency_code: currency,
    items: [
      ...(planLine
        ? [paddleItem(lineName(planLine), planLine.amount, currency, true)]
        : []),
      ...lines
        .filter(isExtra)
        .map((line) => paddleItem(lineName(line), line.amount, currency)),
      ...invoices
        .filter((invoice) => invoice !== current)
        .map(({ number, due }) =>
          paddleItem(`Invoice ${number}`, due, currency)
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
    ...(planLine && { billing_period: billingPeriod(planLine) }),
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
      amount: toCents(amount),
    })
    .throwOnError();

  return { transaction_id: transaction.id, client_token };
}
