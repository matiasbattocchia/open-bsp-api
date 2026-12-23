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
import { datedName, type InvoiceLine, lineName, toCents } from "./lines.ts";
import {
  activePlan,
  currentPlan,
  PlanChangeError,
  upgradeInvoice,
} from "./plans.ts";

type Client = SupabaseClient<Database>;

/** What the browser opens Paddle's checkout with. */
export type Checkout = { transaction_id: string; client_token: string };

/** An unpaid invoice. */
type Outstanding = {
  id: string;
  number: number;
  currency: string;
  /** What its succeeded payments have not covered. */
  due: number;
  /** Handed over to the subscription at Paddle, which has yet to charge it. */
  pending: boolean;
  /** A payment of it was refused. */
  failed: boolean;
  /** Paddle's transactions that were refused. */
  refused: string[];
  /** Left unpaid past its last day, it cost the organization its plan. */
  ended: boolean;
  /** Its lines, when nothing was paid of it. */
  lines: InvoiceLine[];
};

/** What a checkout charges: the one invoice it pays. */
type Charge = {
  currency: string;
  amount: number;
  /** What Paddle shows; the charge is a single item when there are none. */
  lines: InvoiceLine[];
  name: string;
  /**
   * The line of the plan it goes on with: it starts a subscription at Paddle,
   * which pays the invoices that follow.
   */
  plan?: InvoiceLine;
};

/** What a checkout is for, as billing.checkouts keeps it. */
type Purpose = Omit<
  Database["billing"]["Tables"]["checkouts"]["Insert"],
  "id" | "organization_id" | "agent_id" | "currency" | "amount"
>;

/** The organization's unpaid invoices, oldest first. */
async function outstandingInvoices(
  db: Client,
  organization_id: string,
): Promise<Outstanding[]> {
  const { data } = await db
    .schema("billing")
    .from("invoices")
    .select(
      "id, number, currency, subtotal, ended_plan_id, payments(amount, status, external_id), invoices_items(type, plan_id, product_id, amount, description, period_start, period_end)",
    )
    .eq("organization_id", organization_id)
    .eq("status", "issued")
    .order("number")
    .throwOnError();

  return data.map((invoice) => {
    const { id, number, currency, subtotal, payments } = invoice;
    const paid = payments
      .filter((p) => p.status === "succeeded")
      .reduce((sum, p) => sum + p.amount, 0);
    const failed = payments.filter((p) => p.status === "failed");

    return {
      id,
      number,
      currency,
      due: toCents(subtotal - paid),
      pending: payments.some((p) => p.status === "pending"),
      failed: failed.length > 0,
      refused: failed.flatMap((p) => p.external_id ?? []),
      ended: invoice.ended_plan_id !== null,
      lines: paid ? [] : invoice.invoices_items,
    };
  });
}

/**
 * The payment of this invoice that the organization's subscription at Paddle
 * failed to make, to make with another card (and the ones after with it), so
 * it is never charged twice. Null when there is none to retry: the invoice
 * takes a payment of its own.
 */
async function retryCollection(
  paddle_subscription_id: string,
  invoice: Outstanding,
): Promise<PaddleTransaction | null> {
  if (invoice.pending || !(invoice.failed || invoice.ended)) {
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

  const transaction = await paddle<PaddleTransaction>(
    "GET",
    `/subscriptions/${paddle_subscription_id}/update-payment-method-transaction`,
  );

  return invoice.refused.includes(transaction.id) ? transaction : null;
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

/** Has Paddle open the payment of a charge. */
async function createTransaction(
  { currency, amount, lines, name, plan }: Charge,
  { organization_id, customer_id }: {
    organization_id: string;
    customer_id: string | null;
  },
): Promise<PaddleTransaction> {
  // Paddle takes no negative items: discounts and credits go as a discount.
  const charged = lines.filter((line) => line !== plan && line.amount > 0);
  const taken = lines.filter((line) => line.amount < 0);

  return await paddle<PaddleTransaction>("POST", "/transactions", {
    currency_code: currency,
    items: lines.length
      ? [
        ...(plan
          ? [paddleItem(lineName(plan), plan.amount, currency, true)]
          : []),
        ...charged.map((line) =>
          paddleItem(datedName(line), line.amount, currency)
        ),
      ]
      : [paddleItem(name, amount, currency)],
    ...(taken.length && {
      discount: {
        type: "flat",
        amount: toMinor(
          -taken.reduce((sum, line) => sum + line.amount, 0),
          currency,
        ),
        description: [...new Set(taken.map(lineName))].join(" + "),
        recur: false,
      },
    }),
    ...(customer_id && { customer_id }),
    ...(plan && { billing_period: billingPeriod(plan) }),
    // For whoever reads it in Paddle's dashboard.
    custom_data: { organization_id },
  });
}

/**
 * Opens a checkout at Paddle for one invoice: an unpaid one (`invoice_id`), or
 * the one of an upgrade (`plan_id`), which takes in every unpaid one and is
 * issued when it is paid. An organization without a subscription there starts
 * one with an upgrade, or with the invoice of the cycle in course; it pays the
 * invoices that follow. What the checkout is for is kept in billing.checkouts,
 * which the webhook settles from.
 */
export async function openCheckout(
  db: Client,
  { organization_id, plan_id, invoice_id, agent_id }: {
    organization_id: string;
    plan_id: string | null;
    invoice_id: string | null;
    agent_id: string | null;
  },
): Promise<Checkout> {
  const client_token = paddleClientToken();

  if (!client_token) {
    throw new PlanChangeError("Online payments are not set up", 501);
  }

  const billing = db.schema("billing");

  const [current, { data: account }, invoices] = await Promise.all([
    currentPlan(db, organization_id),
    billing
      .from("accounts")
      .select("paddle_customer_id, paddle_subscription_id")
      .eq("organization_id", organization_id)
      .maybeSingle()
      .throwOnError(),
    outstandingInvoices(db, organization_id),
  ]);

  let paddle_subscription_id = account?.paddle_subscription_id ?? null;

  // On a free plan, with nothing left for the subscription to charge: it ends
  // now, as it would within the hour (collect), so what it failed to charge is
  // not tried again next to this payment.
  if (
    paddle_subscription_id && !(current.price > 0) &&
    invoices.every(({ pending, failed, ended }) =>
      !pending && (failed || ended)
    )
  ) {
    await endSubscription(db, { organization_id, paddle_subscription_id });
    paddle_subscription_id = null;
  }

  let charge: Charge;
  let purpose: Purpose;

  if (plan_id) {
    const plan = await activePlan(db, plan_id);
    const upgrade = await upgradeInvoice(db, { organization_id, plan_id });

    if (paddle_subscription_id) {
      throw current.price > 0
        ? new PlanChangeError(
          "An upgrade can't be charged to the saved payment method yet",
          501,
        )
        : new PlanChangeError(
          "The subscription to the last plan is ending: try again in an hour",
          409,
        );
    }

    const lines = upgrade.items as InvoiceLine[];

    charge = {
      currency: upgrade.currency,
      amount: upgrade.subtotal,
      lines,
      name: lineName({ type: "plan", plan_id, amount: plan.price }),
      plan: lines.find((line) =>
        line.type === "plan" && line.period_end === upgrade.period_end
      ),
    };
    purpose = {
      plan_id,
      price: plan.price,
      quoted_at: upgrade.quoted_at,
      period_start: upgrade.period_start,
      period_end: upgrade.period_end,
      items: upgrade.items,
      counted: upgrade.counted,
    };
  } else {
    const invoice = invoices.find(({ id }) => id === invoice_id);

    if (!invoice) {
      throw new PlanChangeError(`No unpaid invoice ${invoice_id}`, 404);
    }

    if (paddle_subscription_id) {
      const retry = await retryCollection(paddle_subscription_id, invoice);

      if (retry) return { transaction_id: retry.id, client_token };
    }

    charge = {
      currency: invoice.currency,
      amount: invoice.due,
      lines: invoice.lines,
      name: `Invoice ${invoice.number}`,
      // The invoice that charges the plan for the cycle in course.
      plan: paddle_subscription_id
        ? undefined
        : invoice.lines.find((line) =>
          line.type === "plan" && line.period_end === current.cycle_end
        ),
    };
    purpose = { invoice_id: invoice.id };
  }

  const transaction = await createTransaction(charge, {
    organization_id,
    customer_id: account?.paddle_customer_id ?? null,
  });

  await billing
    .from("checkouts")
    .insert({
      id: transaction.id,
      organization_id,
      agent_id,
      currency: charge.currency,
      amount: charge.amount,
      ...purpose,
    })
    .throwOnError();

  return { transaction_id: transaction.id, client_token };
}
