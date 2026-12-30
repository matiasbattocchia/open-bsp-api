import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Hono } from "@hono/hono";
import { cors } from "jsr:@hono/hono/cors";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import * as log from "../_shared/logger.ts";
import type { Json } from "../_shared/db_types.ts";
import { createUnsecureClient, isServiceRole } from "../_shared/supabase.ts";
import {
  authenticate,
  getOwnAgentId,
  type ManagementEnv,
  requireRoles,
} from "../_shared/management_auth.ts";
import { openCheckout } from "./checkout.ts";
import { collect } from "./collect.ts";
import { changePlan, PlanChangeError } from "./plans.ts";

// The service role (an operator) or an organization's owner: a plan is money,
// on the control side of the admin line, like API keys and webhooks.
const app = new Hono<ManagementEnv>();

app.use("*", cors());

app.onError((err, c) => {
  if (err instanceof PlanChangeError) {
    err = new HTTPException(err.status, { message: err.message });
  }

  if (err instanceof HTTPException) {
    log.error(
      `${c.req.method} ${c.req.path} → ${err.status}: ${err.message}`,
      err.cause,
    );
    return c.json(
      { message: err.message, cause: err.cause as Json },
      err.status,
    );
  }

  log.error(`Unhandled error on ${c.req.method} ${c.req.path}`, err);
  return c.json({ message: "Internal Server Error" }, 500);
});

app.use("*", async (c, next) => {
  if (isServiceRole(c.req.header("Authorization"))) {
    await next();
    return;
  }

  await authenticate(c, () => requireRoles(["owner"])(c, next));
});

// Moves the organization to a plan: a pricier one now, any other when the
// billing cycle ends. An upgrade is the service role's here: an owner makes it
// by paying for it (/billing/checkout). Picking the current plan cancels a
// change waiting for it. Answers the change made or scheduled, or null when
// none waits.
app.post("/billing/plan", async (c) => {
  const { organization_id, plan_id } = await c.req.json<{
    organization_id?: string;
    plan_id?: string;
  }>();

  if (!organization_id || !plan_id) {
    throw new HTTPException(400, {
      message: "organization_id and plan_id are required",
    });
  }

  const service = isServiceRole(c.req.header("Authorization"));
  const agent_id = service ? null : await getOwnAgentId(c, organization_id);

  const change = await changePlan(createUnsecureClient(), {
    organization_id,
    plan_id,
    agent_id,
    paid: service,
  });

  log.info(`Plan change for organization ${organization_id}`, change);

  return c.json({ change });
});

// Has one invoice of the organization paid: an unpaid one (`invoice_id`), or
// the one of its upgrade to a plan (`plan_id`), which takes in every unpaid one
// (billing.upgrade_invoice). Answers where to pay it, at Dodo Payments and in
// the app's `language` and `theme`, or that the saved payment method is paying
// it; the plan moves when the payment lands.
app.post("/billing/checkout", async (c) => {
  const { organization_id, plan_id, invoice_id, language, theme } = await c.req
    .json<{
      organization_id?: string;
      plan_id?: string;
      invoice_id?: string;
      language?: string;
      theme?: "dark" | "light";
    }>();

  if (!organization_id || !plan_id === !invoice_id) {
    throw new HTTPException(400, {
      message: "organization_id and either plan_id or invoice_id are required",
    });
  }

  const service = isServiceRole(c.req.header("Authorization"));

  const checkout = await openCheckout(createUnsecureClient(), {
    organization_id,
    plan_id: plan_id ?? null,
    invoice_id: invoice_id ?? null,
    agent_id: service ? null : await getOwnAgentId(c, organization_id),
    email: c.get("user")?.email,
    language,
    theme,
  });

  log.info(`Checkout for organization ${organization_id}`, {
    plan_id,
    invoice_id,
    saved: !checkout.checkout_url,
    declined: checkout.declined,
  });

  return c.json(checkout);
});

// Charges the unpaid invoices of the organizations with a saved payment
// method, and lets go of the ones of those that left their plan: the hourly
// collect-invoices job.
app.post("/billing/collect", async (c) => {
  if (!isServiceRole(c.req.header("Authorization"))) {
    throw new HTTPException(403, { message: "For the service role only" });
  }

  return c.json({ collections: await collect(createUnsecureClient()) });
});

Deno.serve(app.fetch);
