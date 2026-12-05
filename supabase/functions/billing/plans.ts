import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../_shared/supabase.ts";

export type SubscriptionChange =
  Database["billing"]["Tables"]["subscription_changes"]["Row"];

/** A plan change the request cannot make, with the HTTP status that says so. */
export class PlanChangeError extends Error {
  constructor(message: string, readonly status: 402 | 404 | 409) {
    super(message);
  }
}

/** The 1st of the month after `at`, 00:00 UTC: when a downgrade takes effect. */
export function nextFirst(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

/**
 * What an upgrade charges: the price difference for the days left in the
 * month (UTC), the day of the change included, to the cent.
 */
export function proratedAmount(
  fromPrice: number,
  toPrice: number,
  at: Date,
): number {
  const days = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0))
    .getUTCDate();
  const left = days - at.getUTCDate() + 1;

  return Math.round((toPrice - fromPrice) * left / days * 100) / 100;
}

/**
 * Moves an organization to a plan (billing.subscription_changes): a pricier
 * one now, charging the prorated difference; any other on the next 1st. A
 * new change cancels the one waiting, and picking the current plan only
 * cancels it. An upgrade is paid, so it needs `paid`: the caller vouching
 * that the charge is settled.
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
    .select("plan_id, plans(price)")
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
    throw new PlanChangeError(
      "An upgrade is paid, and there is no checkout yet",
      402,
    );
  }

  await billing
    .from("subscription_changes")
    .update({ status: "canceled" })
    .eq("organization_id", organization_id)
    .eq("status", "scheduled")
    .throwOnError();

  if (plan.id === subscription.plan_id) return null;

  const now = new Date();

  const { data: change, error } = await billing
    .from("subscription_changes")
    .insert({
      organization_id,
      from_plan_id: subscription.plan_id,
      to_plan_id: plan.id,
      agent_id,
      effective_at: (upgrade ? now : nextFirst(now)).toISOString(),
      amount: upgrade ? proratedAmount(fromPrice, plan.price, now) : 0,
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
