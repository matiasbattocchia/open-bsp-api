import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Hono } from "@hono/hono";
import { cors } from "jsr:@hono/hono/cors";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import * as log from "../_shared/logger.ts";
import { inBackground } from "../_shared/background.ts";
import { canConnect } from "../_shared/connections.ts";
import { Json } from "../_shared/db_types.ts";
import {
  createUnsecureClient,
  isServiceRole,
  type TemplateData,
} from "../_shared/supabase.ts";
import {
  createTemplate,
  deleteTemplate,
  editTemplate,
  fetchTemplate,
  listTemplates,
} from "./templates.ts";
import {
  checkCallback,
  deleteSignup,
  performEmbeddedSignup,
  recordSignupPopupEvent,
  SignupPayload,
  type SignupPopupEvent,
} from "./embedded_signup.ts";
import { keepReadStanding, readProfiles } from "./profile.ts";
import {
  authenticate,
  type ManagementEnv,
  ownsAddress,
  requireRoles,
  requireScope,
} from "../_shared/management_auth.ts";
import { loggable, readBody, shortToken } from "../_shared/signup.ts";

type TemplatePayload = {
  organization_id: string;
  organization_address: string;
  template?: TemplateData;
};

type AppEnv = ManagementEnv;

const app = new Hono<AppEnv>();

// CORS middleware
app.use("*", cors());

// Surface thrown errors (and their `cause`) to the client and logs. Hono's
// default handler only serializes an HTTPException's `message`, discarding the
// `cause` where upstream details (e.g. the Graph API error) live.
app.onError((err, c) => {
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

// Validate user or key (skip for public onboard routes, and for the database's,
// which check the service-role key themselves)
app.use("*", async (c, next) => {
  if (
    c.req.path.endsWith("/onboard") ||
    c.req.path.endsWith("/onboard/events") ||
    c.req.path.endsWith("/read-profiles") ||
    c.req.path.endsWith("/read-standing")
  ) {
    await next();
    return;
  }

  await authenticate(c, next);
});

// Templates routes

app.put(
  "/whatsapp-management/templates",
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const { organization_id, organization_address, template } = await c.req
      .json<TemplatePayload>();

    const client = c.get("supabase");

    // fetch
    if (template) {
      const templateDetails = await fetchTemplate(
        client,
        organization_id,
        organization_address,
        template,
      );

      return c.json(templateDetails);
    }

    // list
    const templates = await listTemplates(
      client,
      organization_id,
      organization_address,
    );

    return c.json(templates);
  },
);

app.post(
  "/whatsapp-management/templates",
  requireRoles(["admin", "owner"]),
  async (c) => {
    const { organization_id, organization_address, template } = await c.req
      .json<TemplatePayload>();

    const client = c.get("supabase");

    const response = await createTemplate(
      client,
      organization_id,
      organization_address,
      template!,
    );

    return c.json(response);
  },
);

app.patch(
  "/whatsapp-management/templates",
  requireRoles(["admin", "owner"]),
  async (c) => {
    const { organization_id, organization_address, template } = await c.req
      .json<TemplatePayload>();

    const client = c.get("supabase");

    const response = await editTemplate(
      client,
      organization_id,
      organization_address,
      template!,
    );

    return c.json(response);
  },
);

app.delete(
  "/whatsapp-management/templates",
  requireRoles(["admin", "owner"]),
  async (c) => {
    const { organization_id, organization_address, template } = await c.req
      .json<TemplatePayload>();

    const client = c.get("supabase");

    const response = await deleteTemplate(
      client,
      organization_id,
      organization_address,
      template!,
    );

    return c.json(response);
  },
);

// Embedded signup routes

// agent_id makes the connection USER-SCOPED — the number becomes that
// member's personal channel instead of the org's shared inbox, and any
// member may connect their own (see requireScope). Absent connects the
// org's, admin+.
app.post(
  "/whatsapp-management/signup",
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const payload = await readBody<SignupPayload>(c);
    log.info("Embedded signup payload", loggable(payload));

    await requireScope(
      c,
      payload.organization_id,
      payload.agent_id,
      requireRoles(["admin", "owner"]),
    );

    // Once the user has been authorized, use the unsecure client to
    // avoid row-level security.
    // Users are not allowed to modify organizations_addresses table.
    const unsecureClient = createUnsecureClient();

    try {
      const address = await performEmbeddedSignup(unsecureClient, payload);

      log.info("Signup completed", {
        organization_id: payload.organization_id,
        address: address.address,
      });

      return c.json(address);
    } catch (error) {
      if (error instanceof HTTPException) {
        log.error(error.message, error);

        await unsecureClient
          .from("logs")
          .insert({
            organization_id: payload.organization_id,
            category: "signup",
            service: "whatsapp",
            level: "error",
            message: error.message,
            metadata: error.cause as Json,
          })
          .throwOnError();
      } else {
        log.error("Embedded signup failed", error);
      }

      throw error;
    }
  },
);

// Whoever may launch the signup may report how its popup ended.
app.post(
  "/whatsapp-management/signup/events",
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const payload = await c.req.json<SignupPopupEvent>();

    await recordSignupPopupEvent(createUnsecureClient(), payload);

    return c.body(null, 204);
  },
);

app.delete(
  "/whatsapp-management/signup",
  // A member disconnects their own user-scoped number; admin+ any.
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const payload = await c.req.json<{
      phone_number_id: string;
      organization_id: string;
    }>();
    log.info("Embedded signup delete payload", payload);

    if (
      !await ownsAddress(
        c,
        payload.organization_id,
        "whatsapp",
        payload.phone_number_id,
      )
    ) {
      await requireRoles(["admin", "owner"])(c, () => Promise.resolve());
    }

    // Once the user has been authorized, use the unsecure client to
    // avoid row-level security.
    // Users are not allowed to modify organizations_addresses table.
    const unsecureClient = createUnsecureClient();

    const address = await deleteSignup(
      unsecureClient,
      payload,
    );

    return c.json(address);
  },
);

// Public onboard routes (no auth required, token-based)

app.get("/whatsapp-management/onboard", async (c) => {
  const token = c.req.query("token");

  if (!token) {
    throw new HTTPException(400, { message: "Missing 'token' query param" });
  }

  const client = createUnsecureClient();

  const { data, error } = await client
    .from("onboarding_tokens")
    .select(
      "id, organization_id, callback_url, verify_token, organizations(name)",
    )
    .eq("id", token)
    .eq("service", "whatsapp")
    .eq("status", "active")
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (error || !data) {
    return c.json({ valid: false });
  }

  // Whether the organization's connections cap has room for one more, so the
  // page can say so before the customer goes through Meta's login for
  // nothing. A link stays usable once the cap has room again; the POST checks
  // anew. Optimistic on a failed check: the POST has the final word.
  const can_connect = await canConnect(
    client,
    data.organization_id,
    "whatsapp",
    {},
  ).catch((error) => {
    log.warn("Onboard cap check failed", error);
    return true;
  });

  // A link with a callback URL works only if the URL answers Meta's check,
  // which Meta runs at the end of signup: checked now, the page says so before
  // the customer goes through Meta's login for nothing, and the reason goes to
  // the organization's logs.
  const callback_problem = data.callback_url && data.verify_token
    ? await checkCallback(data.callback_url, data.verify_token)
    : undefined;

  if (callback_problem) {
    await client.from("logs").insert({
      organization_id: data.organization_id,
      category: "signup",
      service: "whatsapp",
      level: "error",
      message:
        `The callback URL does not answer Meta's check: ${callback_problem}`,
      metadata: {
        onboarding_token_id: data.id,
        callback_url: data.callback_url,
      },
    }).then(({ error }) => {
      if (error) log.warn("Could not record the callback check", error);
    });
  }

  return c.json({
    valid: true,
    organization_name: data.organizations?.name,
    can_connect,
    callback_ready: !callback_problem,
    // The messages go to the provider's own callback, history included: how
    // much of it to keep is not asked for here.
    own_callback: !!data.callback_url,
  });
});

app.post("/whatsapp-management/onboard", async (c) => {
  const body = await readBody<{
    token: string;
    code: string;
    application_id?: string;
    phone_number_id?: string;
    waba_id?: string;
    business_id?: string;
    flow_type?: "only_waba" | "new_phone_number" | "existing_phone_number";
    history_days?: number;
  }>(c);

  if (!body.token) {
    throw new HTTPException(400, { message: "Missing 'token' body param" });
  }

  log.info("Public onboard payload", loggable(body));

  const client = createUnsecureClient();

  // Read the token once and validate it in code — don't consume it; the link is
  // marked used only after the account connects (below). A single read also lets
  // us log exactly why a token was rejected when an onboard link "was used" but
  // nothing happened on our side.
  const { data: tokenData, error: tokenError } = await client
    .from("onboarding_tokens")
    .select(
      "status, service, expires_at, organization_id, callback_url, verify_token",
    )
    .eq("id", body.token)
    .maybeSingle();

  const reason = tokenError
    ? `db error: ${tokenError.message}`
    : !tokenData
    ? "token not found"
    : tokenData.service !== "whatsapp"
    ? `service mismatch (token is '${tokenData.service}')`
    : tokenData.status !== "active"
    ? `not active (status '${tokenData.status}')`
    : new Date(tokenData.expires_at) <= new Date()
    ? `expired at ${tokenData.expires_at}`
    : null;

  if (reason || !tokenData) {
    log.warn("Onboard token rejected", {
      token: shortToken(body.token),
      reason,
      organization_id: tokenData?.organization_id,
    });

    throw new HTTPException(400, {
      message: "Invalid or expired onboarding token",
    });
  }

  log.info("Onboard token validated", {
    token: shortToken(body.token),
    organization_id: tokenData.organization_id,
  });

  const payload: SignupPayload = {
    code: body.code,
    application_id: body.application_id,
    organization_id: tokenData.organization_id,
    phone_number_id: body.phone_number_id,
    waba_id: body.waba_id,
    business_id: body.business_id,
    flow_type: body.flow_type,
    callback_url: tokenData.callback_url ?? undefined,
    verify_token: tokenData.verify_token ?? undefined,
    history_days: body.history_days,
    onboarding_token_id: body.token,
  };

  // Connect the account, then mark the link used on success. Same try/catch as
  // the authenticated /signup route: on failure record it (with the Meta cause)
  // to public.logs so the org's tech-provider can self-debug a bad
  // callback_url/verify_token — not just OpenBSP operators reading stdout. The
  // token stays active on failure, so the customer can retry.
  try {
    const address = await performEmbeddedSignup(client, payload);

    // Connected — mark the link used. This is the function's authoritative
    // status write, derived from the actual onboarding outcome. The status guard
    // keeps it idempotent under a double submit.
    await client
      .from("onboarding_tokens")
      .update({ status: "used", used_at: new Date().toISOString() })
      .eq("id", body.token)
      .eq("status", "active");

    log.info("Onboard completed", {
      token: shortToken(body.token),
      organization_id: tokenData.organization_id,
      address: address.address,
    });

    return c.json(address);
  } catch (error) {
    if (error instanceof HTTPException) {
      log.error(error.message, error);
      await client
        .from("logs")
        .insert({
          organization_id: tokenData.organization_id,
          category: "signup",
          service: "whatsapp",
          level: "error",
          message: error.message,
          metadata: error.cause as Json,
        })
        .throwOnError();
    } else {
      log.error("Embedded signup failed", error);
    }

    throw error;
  }
});

// The onboard page's popup report, on the same token the page was opened with.
app.post("/whatsapp-management/onboard/events", async (c) => {
  const body = await c.req.json<
    Omit<SignupPopupEvent, "organization_id"> & { token?: string }
  >();

  if (!body.token) {
    throw new HTTPException(400, { message: "Missing 'token' body param" });
  }

  const client = createUnsecureClient();

  const { data: tokenData } = await client
    .from("onboarding_tokens")
    .select("organization_id")
    .eq("id", body.token)
    .eq("service", "whatsapp")
    .eq("status", "active")
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();

  if (!tokenData) {
    throw new HTTPException(400, {
      message: "Invalid or expired onboarding token",
    });
  }

  await recordSignupPopupEvent(client, {
    organization_id: tokenData.organization_id,
    event: body.event,
    data: body.data,
  });

  return c.body(null, 204);
});

// The business profiles due a read (invoked by the daily cron with the
// service-role key). Reading every number takes longer than the cron waits:
// it answers at once and reads beside it.
app.post("/whatsapp-management/read-profiles", async (c) => {
  if (!isServiceRole(c.req.header("Authorization"))) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }

  const work = readProfiles(createUnsecureClient()).then(
    (summary) => {
      log.info("Read the WhatsApp business profiles", summary);
      return summary;
    },
    (error) => {
      log.error("Could not read the WhatsApp business profiles", error);
      throw error;
    },
  );

  if (inBackground(work.catch(() => {}))) return c.body(null, 202);
  return c.json(await work);
});

// Where one number stands with Meta now (invoked by public.run_campaign with
// the service-role key, for a campaign that reached the messaging limit).
app.post("/whatsapp-management/read-standing", async (c) => {
  if (!isServiceRole(c.req.header("Authorization"))) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }

  const { organization_id, organization_address } = await readBody<
    { organization_id?: string; organization_address?: string }
  >(c);

  if (!organization_id || !organization_address) {
    throw new HTTPException(400, {
      message: "Missing 'organization_id' or 'organization_address' body param",
    });
  }

  const client = createUnsecureClient();

  const { data: account } = await client
    .from("organizations_addresses")
    .select("decrypted_vault")
    .eq("organization_id", organization_id)
    .eq("service", "whatsapp")
    .eq("address", organization_address)
    .eq("status", "connected")
    .maybeSingle()
    .throwOnError();

  const access_token = account?.decrypted_vault?.access_token;

  if (!access_token) {
    throw new HTTPException(404, { message: "No connected account" });
  }

  await keepReadStanding(
    client,
    { organization_id, address: organization_address },
    access_token,
  );

  return c.body(null, 204);
});

Deno.serve(app.fetch);
