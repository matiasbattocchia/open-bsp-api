import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../_shared/supabase.ts";

export type SubscriptionChange =
  Database["billing"]["Tables"]["subscription_changes"]["Row"];

/** An upgrade's invoice, calculated and not issued (billing.upgrade_invoice). */
export type UpgradeInvoice =
  Database["billing"]["Functions"]["upgrade_invoice"]["Returns"][number];

/** A plan change the request cannot make, with the HTTP status that says so. */
export class PlanChangeError extends Error {
  constructor(message: string, readonly status: 402 | 404 | 409 | 501) {
    super(message);
  }
}

/** The plan, to move an organization to. */
export async function activePlan(
  db: SupabaseClient<Database>,
  plan_id: string,
) {
  const { data: plan } = await db
    .schema("billing")
    .from("plans")
    .select("id, price, currency")
    .eq("id", plan_id)
    .eq("active", true)
    .maybeSingle()
    .throwOnError();

  if (!plan) throw new PlanChangeError(`No plan ${plan_id}`, 404);

  return plan;
}

/** The plan the organization is on, and when its billing cycle ends. */
export async function currentPlan(
  db: SupabaseClient<Database>,
  organization_id: string,
) {
  const { data: subscription } = await db
    .schema("billing")
    .from("subscriptions")
    .select("plan_id, plans(price), cycle_end")
    .eq("organization_id", organization_id)
    .maybeSingle()
    .throwOnError();

  if (!subscription) {
    throw new PlanChangeError(
      "The organization has no subscription: billing does not apply to it",
      409,
    );
  }

  return {
    id: subscription.plan_id,
    price: subscription.plans?.price ?? 0,
    cycle_end: subscription.cycle_end!,
  };
}

/**
 * What moving the organization to a pricier plan charges now. The invoice of
 * a cycle that just ended is issued first, for this one to take in.
 */
export async function upgradeInvoice(
  db: SupabaseClient<Database>,
  { organization_id, plan_id }: { organization_id: string; plan_id: string },
): Promise<UpgradeInvoice> {
  const billing = db.schema("billing");

  await billing
    .rpc("issue_cycle_invoices", { _organization_id: organization_id })
    .throwOnError();

  const { data: invoice } = await billing
    .rpc("upgrade_invoice", {
      _organization_id: organization_id,
      _plan_id: plan_id,
    })
    .maybeSingle()
    .throwOnError();

  if (!invoice) {
    throw new PlanChangeError(`Plan ${plan_id} is not an upgrade`, 409);
  }

  if (invoice.blocked === "charging") {
    throw new PlanChangeError(
      "The organization has an invoice about to be charged: once it is paid, try again",
      409,
    );
  }

  if (invoice.blocked === "partly_paid") {
    throw new PlanChangeError(
      "The organization has an invoice paid in part: the rest of it goes first",
      402,
    );
  }

  return invoice;
}

/**
 * Moves an organization to a plan (billing.subscription_changes): a pricier
 * one now, with its invoice; any other when the billing cycle ends. A new
 * change cancels the one waiting, and picking the current plan only cancels
 * it. An upgrade is paid upfront, through a checkout (openCheckout), or made
 * with `paid`: an operator vouching for it, whose invoice is left to pay.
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

  const current = await currentPlan(db, organization_id);
  const plan = await activePlan(db, plan_id);
  const upgrade = plan.price > current.price;

  if (upgrade) {
    if (!paid) {
      throw new PlanChangeError(
        "An upgrade is paid upfront, through a checkout",
        402,
      );
    }

    // Refused for what blocks it: its invoice is calculated as it is made.
    await upgradeInvoice(db, { organization_id, plan_id });
  }

  await billing
    .from("subscription_changes")
    .update({ status: "canceled" })
    .eq("organization_id", organization_id)
    .eq("status", "scheduled")
    .throwOnError();

  if (plan.id === current.id) return null;

  const { data: change, error } = await billing
    .from("subscription_changes")
    .insert({
      organization_id,
      from_plan_id: current.id,
      to_plan_id: plan.id,
      agent_id,
      effective_at: upgrade
        ? new Date().toISOString()
        : `${current.cycle_end}T00:00:00Z`,
      amount: upgrade ? plan.price : 0,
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
