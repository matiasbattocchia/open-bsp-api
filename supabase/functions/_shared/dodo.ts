/**
 * Dodo Payments, who collects what OpenBSP charges: the merchant of record, so
 * tax and the legal invoice are its own. The key says which of its two worlds
 * this is, the test one or the live one.
 *
 * What is charged is OpenBSP's to say: one product there stands for all of it.
 * A checkout starts an on-demand subscription, which charges nothing by itself:
 * it is the payment method saved, charged later with an amount of ours.
 */
const API_KEY = Deno.env.get("DODO_API_KEY");
const PRODUCT_ID = Deno.env.get("DODO_PRODUCT_ID");

export const DODO_MODE = API_KEY?.startsWith("dodo_live_") ? "live" : "test";

const API_URL = `https://${DODO_MODE}.dodopayments.com`;

/** What a payment is for, sent with it and read when it lands (settle.ts). */
export type PaymentPurpose =
  /** billing.checkouts */
  | { checkout_id: string }
  /** billing.payments */
  | { payment_id: string };

/** Amounts are in cents; `status` is null until there is one. */
export type DodoPayment = {
  payment_id: string;
  status: string | null;
  total_amount: number;
  tax: number | null;
  currency: string;
  subscription_id: string | null;
  metadata: Record<string, unknown>;
  customer: { customer_id: string; email: string; name: string };
  billing: { country: string };
  payment_method: string | null;
  payment_method_type: string | null;
};

export type DodoSubscription = { subscription_id: string; status: string };

export type DodoRefund = { payment_id: string; is_partial: boolean };

export type DodoDispute = { payment_id: string };

/** What Dodo Payments answered when it did not do what was asked of it. */
export class DodoError extends Error {
  constructor(message: string, readonly status: number, cause: unknown) {
    super(message, { cause });
  }

  /**
   * Whether it is this charge that is refused. Anything else may go through
   * later: a payment before it that is still being made (409), too many
   * requests, a key or an account that is not in order, a fault of theirs.
   */
  get isRefusal(): boolean {
    return this.status >= 400 && this.status < 500 &&
      ![401, 403, 408, 409, 429].includes(this.status);
  }
}

/** Whether plans are paid online here. */
export function takesPayments(): boolean {
  return !!API_KEY && !!PRODUCT_ID;
}

/** An amount as Dodo Payments takes it, in cents. */
export function toMinor(amount: number): number {
  return Math.round(amount * 100);
}

/** What was paid, in cents, before the tax Dodo Payments adds. */
export function paidBeforeTax(
  { total_amount, tax }: Pick<DodoPayment, "total_amount" | "tax">,
): number {
  return total_amount - (tax ?? 0);
}

async function dodo<T>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<T> {
  if (!API_KEY) throw new Error("DODO_API_KEY environment variable not set");

  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });

  const answer = await response.json().catch(() => null);

  if (!response.ok) {
    throw new DodoError(
      `Dodo Payments ${method} ${path} \u2192 ${response.status}: ${
        answer?.message ?? "no reason given"
      }`,
      response.status,
      answer,
    );
  }

  return answer as T;
}

/** Opens the page where a payer pays, once, and leaves the payment method. */
export async function createCheckoutSession(
  { amount, currency, description, purpose, payer, language, theme, returnUrl }:
    {
      amount: number;
      currency: string;
      description: string;
      purpose: PaymentPurpose;
      payer: {
        customer_id?: string | null;
        email?: string | null;
        name?: string | null;
        country?: string | null;
      };
      language?: string;
      theme?: "dark" | "light";
      returnUrl: string;
    },
): Promise<{ checkout_url: string }> {
  const { customer_id, email, name, country } = payer;

  return await dodo("POST", "/checkouts", {
    product_cart: [{ product_id: PRODUCT_ID, quantity: 1 }],
    subscription_data: {
      on_demand: {
        mandate_only: false,
        product_price: toMinor(amount),
        product_currency: currency,
        product_description: description,
      },
    },
    ...(customer_id
      ? { customer: { customer_id } }
      : email && { customer: { email, ...(name && { name }) } }),
    ...(country && { billing_address: { country } }),
    billing_currency: currency,
    feature_flags: {
      allow_currency_selection: false,
      allow_discount_code: false,
      allow_phone_number_collection: false,
    },
    customization: {
      show_on_demand_tag: false,
      theme: theme ?? "system",
      ...(language && { force_language: language }),
    },
    metadata: purpose,
    return_url: returnUrl,
  });
}

/**
 * Charges a saved payment method. How it goes comes later, by webhook or from
 * `getPayment`. Asked twice with the same `idempotencyKey` within a day, it is
 * charged once.
 */
export async function chargeSaved(
  dodo_subscription_id: string,
  { amount, currency, description, purpose, idempotencyKey }: {
    amount: number;
    currency: string;
    description: string;
    purpose: PaymentPurpose;
    idempotencyKey: string;
  },
): Promise<{ payment_id: string }> {
  return await dodo(
    "POST",
    `/subscriptions/${dodo_subscription_id}/charge`,
    {
      product_price: toMinor(amount),
      product_currency: currency,
      product_description: description,
      metadata: purpose,
    },
    { "Idempotency-Key": idempotencyKey },
  );
}

export async function getPayment(payment_id: string): Promise<DodoPayment> {
  return await dodo("GET", `/payments/${payment_id}`);
}

/** Has Dodo Payments forget a saved payment method. */
export async function cancelSubscription(dodo_subscription_id: string) {
  await dodo("PATCH", `/subscriptions/${dodo_subscription_id}`, {
    status: "cancelled",
  });
}
