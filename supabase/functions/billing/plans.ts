import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../_shared/supabase.ts";

export type SubscriptionChange =
  Database["billing"]["Tables"]["subscription_changes"]["Row"];

/** A plan change the request cannot make, with the HTTP status that says so. */
export class PlanChangeError extends Error {
  constructor(message: string, readonly status: 402 | 404 | 409 | 501) {
    super(message);
  }
}

/** A billing cycle: the UTC day it starts and the day the next one starts. */
export type Cycle = { start: string; end: string };

/** Days from one UTC date (YYYY-MM-DD) to another. */
function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

/**
 * What an upgrade charges. From a free plan, the plan's price: the upgrade
 * starts a cycle (billing.apply_subscription_changes). Between paid plans,
 * the price difference for the days left in the cycle, the day of the change
 * included, to the cent.
 */
export function upgradeAmount(
  fromPrice: number,
  toPrice: number,
  cycle: Cycle,
  at: Date,
): number {
  if (fromPrice === 0) return toPrice;

  const left = daysBetween(at.toISOString().slice(0, 10), cycle.end);
  const length = daysBetween(cycle.start, cycle.end);

  return Math.round((toPrice - fromPrice) * left / length * 100) / 100;
}

/**
 * Moves an organization to a plan (billing.subscription_changes): a pricier
 * one now, charging upgradeAmount; any other when the billing cycle ends. A
 * new change cancels the one waiting, and picking the current plan only
 * cancels it. A move from a free plan is paid upfront, through a checkout
 * (openCheckout), or with `paid`: an operator vouching for it. An upgrade
 * between paid plans goes on the cycle's invoice, so an organization that
 * owes one already settles it first, unless it is about to be charged.
 */
export async function changePlan(
  db: SupabaseClient<Database>,
  { organization_id, plan_id, agent_id, paid }: {
    organization_id: string;
    plan_id: string;
    agent_id: string | null;
    paid: boolean;
  },
): Promise<SubscriptionChange | null> {
  const billing = db.schema("billing");

  const { data: subscription } = await billing
    .from("subscriptions")
    .select("plan_id, plans(price), cycle_start, cycle_end")
    .eq("organization_id", organization_id)
    .maybeSingle()
    .throwOnError();

  if (!subscription) {
    throw new PlanChangeError(
      "The organization has no subscription: billing does not apply to it",
      409,
    );
  }

  const { data: plan } = await billing
    .from("plans")
    .select("id, price")
    .eq("id", plan_id)
    .eq("active", true)
    .maybeSingle()
    .throwOnError();

  if (!plan) {
    throw new PlanChangeError(`No plan ${plan_id}`, 404);
  }

  const fromPrice = subscription.plans?.price ?? 0;
  const upgrade = plan.price > fromPrice;

  if (upgrade && !paid) {
    if (fromPrice === 0) {
      throw new PlanChangeError(
        "A move from a free plan is paid upfront, through a checkout",
        402,
      );
    }

    const { data: invoices } = await billing
      .from("invoices")
      .select("payments(status)")
      .eq("organization_id", organization_id)
      .eq("status", "issued")
      .throwOnError();

    if (
      invoices.some(({ payments }) =>
        !payments.some((payment) => payment.status === "pending")
      )
    ) {
      throw new PlanChangeError(
        "The organization has an unpaid invoice: it goes first",
        402,
      );
    }
  }

  await billing
    .from("subscription_changes")
    .update({ status: "canceled" })
    .eq("organization_id", organization_id)
    .eq("status", "scheduled")
    .throwOnError();

  if (plan.id === subscription.plan_id) return null;

  const now = new Date();
  const cycle = {
    start: subscription.cycle_start!,
    end: subscription.cycle_end!,
  };

  const { data: change, error } = await billing
    .from("subscription_changes")
    .insert({
      organization_id,
      from_plan_id: subscription.plan_id,
      to_plan_id: plan.id,
      agent_id,
      effective_at: upgrade ? now.toISOString() : `${cycle.end}T00:00:00Z`,
      amount: upgrade ? upgradeAmount(fromPrice, plan.price, cycle, now) : 0,
    })
    .select()
    .single();

  // The one change that waits at a time: a concurrent request wrote it.
  if (error?.code === "23505") {
    throw new PlanChangeError("Another plan change is being made", 409);
  }

  if (error) throw error;

  if (!upgrade) return change;

  await billing
    .rpc("apply_subscription_changes", { _organization_id: organization_id })
    .throwOnError();

  const { data: applied } = await billing
    .from("subscription_changes")
    .select()
    .eq("id", change.id)
    .single()
    .throwOnError();

  return applied;
}
