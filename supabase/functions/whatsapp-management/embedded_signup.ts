import * as log from "../_shared/logger.ts";
import { syncTemplates } from "../_shared/whatsapp_templates.ts";
import { keepReadStanding, readBusinessProfile } from "./profile.ts";
import { Json } from "../_shared/db_types.ts";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import type {
  createClient,
  WhatsAppOrganizationAddressExtra,
} from "../_shared/supabase.ts";
import { ContentfulStatusCode } from "jsr:@hono/hono/utils/http-status";
import {
  canConnect,
  heldByMeta,
  isQuotaError,
  recordRefusedConnection,
} from "../_shared/connections.ts";
import { historyDays } from "../_shared/history.ts";

const API_VERSION = "v24.0";
const APP_ID = Deno.env.get("META_APP_ID");
const APP_SECRET = Deno.env.get("META_APP_SECRET");

/** Normalize phone number to digits only (e.g., "+54 9 260 423 7115" -> "5492604237115") */
function normalizePhoneNumber(phone: string): string {
  return phone.replace(/\D/g, "");
}

// Step 1
async function getBusinessAccessToken(
  app_id: string,
  app_secret: string,
  code: string,
): Promise<string> {
  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/oauth/access_token?client_id=${app_id}&client_secret=${app_secret}&code=${code}`,
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not get business access token",
      cause: await response.json().catch(() => ({})),
    });
  }

  return (await response.json()).access_token;
}

/**
 * Meta's own check of a callback URL, run before the customer goes through
 * Meta's login for nothing: a GET with the verify token, answered with a 200
 * whose body is the challenge, within Meta's 6 seconds. Answers why the URL
 * fails, or nothing when it passes. Meta's check, run at signup, has the
 * final word.
 */
export async function checkCallback(
  url: string,
  verify_token: string,
): Promise<string | undefined> {
  const challenge = String(crypto.getRandomValues(new Uint32Array(1))[0]);

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return "not a valid URL";
  }

  target.searchParams.set("hub.mode", "subscribe");
  target.searchParams.set("hub.verify_token", verify_token);
  target.searchParams.set("hub.challenge", challenge);

  try {
    const response = await fetch(target, {
      signal: AbortSignal.timeout(6000),
    });
    const body = (await response.text()).trim();

    if (response.status !== 200) {
      return `answered HTTP ${response.status}`;
    }

    if (body !== challenge) {
      return `answered ${
        JSON.stringify(body.slice(0, 80))
      } instead of the challenge`;
    }
  } catch (error) {
    return error instanceof DOMException && error.name === "TimeoutError"
      ? "no answer within 6 seconds"
      : `unreachable: ${error instanceof Error ? error.message : error}`;
  }
}

/** Whether the app already gets the WABA's webhooks. A failed read answers
 * no: the app is subscribed then, as signup always did. */
async function isSubscribed(
  business_access_token: string,
  waba_id: string,
  app_id: string,
): Promise<boolean> {
  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/subscribed_apps`,
    { headers: { Authorization: `Bearer ${business_access_token}` } },
  );

  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }

  const { data } = await response.json() as {
    data?: { whatsapp_business_api_data?: { id?: string } }[];
  };

  return data?.some((app) => app.whatsapp_business_api_data?.id === app_id) ??
    false;
}

// Step 2
async function postSubscribeToWebhooks(
  business_access_token: string,
  waba_id: string,
  app_id: string,
  url?: string,
  token?: string,
): Promise<boolean> {
  const override = Boolean(url && token);

  // A callback URL override needs the app subscribed first, and a plain
  // subscribe removes the WABA's override. An app already subscribed goes
  // straight to the override: one Meta refuses (it could not verify the URL)
  // leaves the previous override in place, and the number's messages keep
  // going to the integrator instead of falling back to OpenBSP.
  // https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/override
  if (
    !override ||
    !await isSubscribed(business_access_token, waba_id, app_id)
  ) {
    const subscribed = await fetch(
      `https://graph.facebook.com/${API_VERSION}/${waba_id}/subscribed_apps`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${business_access_token}`,
        },
      },
    );

    if (!subscribed.ok) {
      throw new HTTPException(subscribed.status as ContentfulStatusCode, {
        message: "Could not subscribe to webhooks",
        cause: await subscribed.json().catch(() => ({})),
      });
    }

    const { success } = await subscribed.json();

    if (!override) {
      return success;
    }
  }

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/subscribed_apps`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${business_access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        override_callback_uri: url,
        verify_token: token,
      }),
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not override callback URL",
      cause: await response.json().catch(() => ({})),
    });
  }

  return (await response.json()).success;
}

// Step 3
async function postRegisterPhoneNumber(
  business_access_token: string,
  phone_number_id: string,
  pin: string,
): Promise<boolean> {
  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}/register`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${business_access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        pin,
      }),
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not register phone number",
      cause: await response.json().catch(() => ({})),
    });
  }

  return (await response.json()).success;
}

async function getPhoneNumber(
  business_access_token: string,
  phone_number_id: string,
): Promise<{
  code_verification_status: string;
  display_phone_number: string;
  id: string;
  quality_rating: string;
  verified_name: string;
}> {
  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}`,
    {
      headers: { Authorization: `Bearer ${business_access_token}` },
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not get phone number data",
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json();
}

/**
 * The number on a WABA, for an Embedded Signup v4 coexistence finish that
 * names only the WABA. The flow onboards one app number, so anything but
 * exactly one is a WABA we cannot read the choice from.
 */
async function getWabaPhoneNumberId(
  business_access_token: string,
  waba_id: string,
): Promise<string> {
  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/phone_numbers?fields=id`,
    {
      headers: { Authorization: `Bearer ${business_access_token}` },
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not list the WABA's phone numbers",
      cause: await response.json().catch(() => ({})),
    });
  }

  const { data } = (await response.json()) as { data: { id: string }[] };

  if (data.length !== 1) {
    throw new HTTPException(422, {
      message:
        `Expected one phone number on WABA ${waba_id}, found ${data.length}`,
    });
  }

  return data[0].id;
}

/**
 * Whether Meta refused an import because the number's was asked for before, as
 * when it connects again: each can be requested once. The code, 4, is any rate
 * limit's; the details tell this one, spelled "synchronization" or
 * "synchronisation".
 */
function alreadyRequested(cause: unknown): boolean {
  const details = (cause as {
    error?: { error_data?: { details?: string } };
  } | undefined)?.error?.error_data?.details;

  return /synchroni[sz]ation request limit exceeded/i.test(details ?? "");
}

async function postInitDataSync(
  business_access_token: string,
  phone_number_id: string,
  type: "contacts" | "messages",
): Promise<{
  messaging_product: "whatsapp";
  request_id: string;
}> {
  log.info(`Initiating app data sync for ${phone_number_id} ${type}`);

  const syncTypeMap = {
    contacts: "smb_app_state_sync",
    messages: "history",
  };

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}/smb_app_data`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${business_access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        sync_type: syncTypeMap[type],
      }),
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: `Could not initiate ${type} app data synchronization`,
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json();
}

export type SignupPayload = {
  /**
   * Optional: connects the number as this member's PERSONAL channel — the
   * address row carries it, scoping its conversations to that member alone.
   * Absent is the org's shared inbox.
   */
  agent_id?: string;
  code: string;
  application_id?: string;
  organization_id: string;
  phone_number_id?: string;
  waba_id?: string;
  business_id?: string;
  flow_type?: "only_waba" | "new_phone_number" | "existing_phone_number";
  callback_url?: string;
  verify_token?: string;
  /**
   * How many days of past messages to bring, of a number that uses the
   * WhatsApp Business app: 0 (none) to 180, 30 by default.
   */
  history_days?: number;
  /** The onboarding link this signup came through; absent in the app. */
  onboarding_token_id?: string;
};

export async function performEmbeddedSignup(
  client: ReturnType<typeof createClient>,
  payload: SignupPayload,
) {
  if (!payload.code) {
    throw new HTTPException(400, { message: "Missing 'code' body param!" });
  }

  if (!payload.organization_id) {
    throw new HTTPException(400, {
      message: "Missing 'organization_id' body param!",
    });
  }

  if (!payload.waba_id) {
    throw new HTTPException(400, {
      message: "Missing 'waba_id' body param!",
    });
  }

  if (
    !payload.phone_number_id && payload.flow_type !== "existing_phone_number"
  ) {
    throw new HTTPException(400, {
      message: "Missing 'phone_number_id' body param!",
    });
  }

  const history_days = historyDays(payload.history_days);

  if (!APP_ID || !APP_SECRET) {
    throw new HTTPException(401, {
      message: "META_APP_ID or META_APP_SECRET environment variable not set",
    });
  }

  const ids = APP_ID.split("|");
  const secrets = APP_SECRET.split("|");

  if (ids.length !== secrets.length) {
    throw new HTTPException(500, {
      message:
        "META_APP_ID and META_APP_SECRET environment variables must have the same number of elements, separated by '|'",
    });
  }

  let idIndex = 0;

  if (payload.application_id) {
    idIndex = ids.indexOf(payload.application_id);

    if (idIndex === -1) {
      throw new HTTPException(500, {
        message:
          `Could not find application id '${payload.application_id}' in META_APP_ID environment variable`,
      });
    }
  }

  const app_id = ids[idIndex];
  const app_secret = secrets[idIndex];

  // Attached to every step log so concurrent onboardings can be told apart in
  // stdout.
  const ctx = {
    organization_id: payload.organization_id,
    phone_number_id: payload.phone_number_id,
    waba_id: payload.waba_id,
  };

  log.info("Step 1: Exchange the token code for a business token", ctx);
  const business_access_token = await getBusinessAccessToken(
    app_id,
    app_secret,
    payload.code,
  );

  if (!payload.phone_number_id) {
    log.info(
      "Coexistence finish named no number: reading it off the WABA",
      ctx,
    );
    payload.phone_number_id = await getWabaPhoneNumberId(
      business_access_token,
      payload.waba_id,
    );
    ctx.phone_number_id = payload.phone_number_id;
  }

  // Before anything changes at Meta: a refusal after step 2 would leave the
  // WABA sending its webhooks to an account that is not connected here.
  const held = await heldByMeta(client, payload.waba_id);

  if (held) {
    log.warn("Signup refused: Meta holds the WhatsApp Business account", {
      ...ctx,
      issue: held,
    });
    await client.from("logs").insert({
      organization_id: payload.organization_id,
      category: "account_update",
      service: "whatsapp",
      level: "warning",
      message:
        "Account not connected: Meta reported or disabled this WhatsApp Business account",
      metadata: { waba_id: payload.waba_id, issue: held },
    }).throwOnError();
    throw new HTTPException(403, {
      message:
        "Meta reported or disabled this WhatsApp Business account; it can't be connected unless Meta reinstates it",
    });
  }

  if (
    !(await canConnect(client, payload.organization_id, "whatsapp", {
      address: payload.phone_number_id,
    }))
  ) {
    await recordRefusedConnection(
      client,
      payload.organization_id,
      "whatsapp",
      payload.phone_number_id,
    );
    throw new HTTPException(402, {
      message: "Usage limit reached for organizations_addresses",
    });
  }

  log.info("Step 2: Subscribe to webhooks on the customer's WABA", ctx);
  await postSubscribeToWebhooks(
    business_access_token,
    payload.waba_id,
    app_id,
    payload.callback_url,
    payload.verify_token,
  );

  if (payload.flow_type === "existing_phone_number") {
    log.info("Coexistence flow: Skipping step 3", ctx);
  } else {
    log.info("Step 3: Register the customer's phone number", ctx);
    // Meta takes six digits here, and neither checks nor keeps them: a
    // registration clears the number's PIN and sets none.
    const pin = "123456";
    await postRegisterPhoneNumber(
      business_access_token,
      payload.phone_number_id,
      pin,
    );
  }

  log.info("Getting phone number data", ctx);
  const phone_number = await getPhoneNumber(
    business_access_token,
    payload.phone_number_id,
  );

  log.info("Persisting phone number data", ctx);
  const { data: rows, error } = await client
    .from("organizations_addresses")
    .upsert({
      service: "whatsapp",
      address: payload.phone_number_id,
      organization_id: payload.organization_id,
      agent_id: payload.agent_id ?? null,
      status: "connected",
      // A fresh token is what an expired one was waiting for.
      issue: null,
      extra: {
        waba_id: payload.waba_id,
        business_id: payload.business_id,
        flow_type: payload.flow_type,
        phone_number: normalizePhoneNumber(phone_number.display_phone_number),
        verified_name: phone_number.verified_name,
        callback_url: payload.callback_url || null,
        verify_token: payload.verify_token || null,
        onboarding_token_id: payload.onboarding_token_id ?? null,
        // The webhook reads it as the history comes in.
        ...(payload.flow_type === "existing_phone_number" && { history_days }),
      },
      vault: { access_token: business_access_token },
    })
    .select();

  if (error) {
    // The check above passed, but another account connected in between.
    if (isQuotaError(error)) {
      await recordRefusedConnection(
        client,
        payload.organization_id,
        "whatsapp",
        payload.phone_number_id,
      );
      throw new HTTPException(402, { message: error.message, cause: error });
    }

    throw new HTTPException(500, {
      message: "Could not persist phone number data",
      cause: error,
    });
  }

  // A reconnect that changes nothing but the token leaves the row as it was
  // (skip_unchanged) and returns none; the token is stored all the same.
  const data = rows?.[0] ?? (await client
    .from("organizations_addresses")
    .select()
    .eq("organization_id", payload.organization_id)
    .eq("service", "whatsapp")
    .eq("address", payload.phone_number_id)
    .single()
    .throwOnError()).data;

  log.info("Account connected", ctx);

  // Record the connection to public.logs (best-effort) so the org's
  // tech-provider sees good events too, not just failures.
  await client.from("logs").insert({
    organization_id: payload.organization_id,
    organization_address: data.address,
    category: "signup",
    service: "whatsapp",
    level: "info",
    message: "WhatsApp account connected",
  });

  // The account's templates, which its template messages are checked against
  // and rendered from. Best-effort: the next listing, or the first template
  // sent, brings them too.
  await syncTemplates(
    client,
    payload.organization_id,
    payload.waba_id,
    business_access_token,
  ).catch((error) =>
    log.warn("Could not sync the WhatsApp templates", {
      ...ctx,
      error: error instanceof Error ? error.message : error,
    })
  );

  // How the number shows on WhatsApp: its business profile. Best-effort: the
  // daily read brings it too.
  await readBusinessProfile(
    client,
    payload.organization_id,
    payload.phone_number_id,
    business_access_token,
  )
    .then((profile) =>
      client
        .from("organizations_addresses")
        .update({ extra: { profile } })
        .eq("organization_id", payload.organization_id)
        .eq("service", "whatsapp")
        .eq("address", payload.phone_number_id!)
        .throwOnError()
    )
    .catch((error) =>
      log.warn("Could not read the WhatsApp business profile", {
        ...ctx,
        error: error instanceof Error ? error.message : error,
      })
    );

  // Where it stands with Meta (its messaging limit, which campaigns pace by).
  // Best-effort too: the daily read brings it.
  await keepReadStanding(
    client,
    {
      organization_id: payload.organization_id,
      address: payload.phone_number_id!,
    },
    business_access_token,
  );

  // App data sync (historical contacts + message-history import) is a
  // coexistence-only, best-effort step: Meta only allows it within 24h of the
  // WABA's onboarding (error 135000 otherwise). A sync failure must NOT fail the
  // signup — the number is already connected and persisted above — so log and
  // continue. The two syncs are independent, so one failing must not skip the
  // other.
  if (payload.flow_type === "existing_phone_number") {
    for (const what of ["contacts", "messages"] as const) {
      if (what === "messages" && history_days === 0) continue;

      try {
        log.info(`Step 4: Initiating ${what} sync`, ctx);
        await postInitDataSync(
          business_access_token,
          payload.phone_number_id,
          what,
        );
      } catch (error) {
        const cause = error instanceof HTTPException ? error.cause : error;
        const requested = alreadyRequested(cause);
        const message = requested
          ? `The import of historical ${what} had already been requested`
          : `Historical ${what} were not imported (sync did not run)`;

        log[requested ? "info" : "warn"](message, { ...ctx, cause });
        await client.from("logs").insert({
          organization_id: payload.organization_id,
          organization_address: payload.phone_number_id,
          category: "signup",
          service: "whatsapp",
          level: requested ? "info" : "warning",
          message,
          metadata: cause as Json,
        });
      }
    }
  }

  return data;
}

/** Whether Meta released the number. Its refusal, as of a number that another
 * integration uses too, is logged; Meta failing is thrown, to be tried again. */
async function deregisterPhoneNumber(
  business_access_token: string,
  phone_number_id: string,
): Promise<boolean> {
  log.info(`Deregistering phone number: ${phone_number_id}`);

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}/deregister`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${business_access_token}`,
        "Content-Type": "application/json",
      },
    },
  );

  if (response.status >= 500) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not deregister phone number",
      cause: await response.json().catch(() => ({})),
    });
  }

  if (!response.ok) {
    log.warn("Meta refused to deregister the phone number", {
      phone_number_id,
      status: response.status,
      error: await response.json().catch(() => ({})),
    });
    return false;
  }

  return (await response.json()).success;
}

// Meta stops sending the WABA's webhooks to the app. A token Meta no longer
// takes cannot, and is no reason to keep the account connected: the refusal
// is logged and the disconnection goes on.
async function unsubscribeFromWebhooks(
  business_access_token: string,
  waba_id: string,
): Promise<void> {
  log.info(`Unsubscribing from the webhooks of WABA ${waba_id}`);

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/subscribed_apps`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${business_access_token}` },
    },
  );

  if (!response.ok) {
    log.warn("Could not unsubscribe from the WABA's webhooks", {
      waba_id,
      status: response.status,
      error: await response.json().catch(() => ({})),
    });
    return;
  }

  await response.body?.cancel();
}

export async function deleteSignup(
  client: ReturnType<typeof createClient>,
  payload: { phone_number_id: string; organization_id: string },
) {
  const { phone_number_id, organization_id } = payload;

  const { data: organization_address } = await client
    .from("organizations_addresses")
    .select("*, decrypted_vault")
    .eq("organization_id", organization_id)
    .eq("address", phone_number_id)
    .single()
    .throwOnError();

  const extra =
    (organization_address.extra as WhatsAppOrganizationAddressExtra | null) ||
    {};

  const token = organization_address.decrypted_vault?.access_token || "";

  const released = extra.flow_type === "new_phone_number" &&
    await deregisterPhoneNumber(token, phone_number_id);

  if (!released && extra.waba_id) {
    // A number the business also uses in the WhatsApp Business app
    // (coexistence), or one connected before the flow was recorded: Meta
    // refuses to deregister it, and only the business offboards it, in the
    // app (Settings > Account > Business Platform). Nor does Meta deregister
    // one that another integration uses too. OpenBSP stops listening instead:
    // the app leaves the WABA's webhooks, unless another connected account
    // still lives on it.
    const { count } = await client
      .from("organizations_addresses")
      .select("address", { count: "exact", head: true })
      .eq("service", "whatsapp")
      .eq("status", "connected")
      .eq("extra->>waba_id", extra.waba_id)
      .neq("address", phone_number_id)
      .throwOnError();

    if (!count) {
      await unsubscribeFromWebhooks(token, extra.waba_id);
    }
  }

  // A deregistered number connects again by signing up, with a fresh token:
  // the one held goes.
  // Read apart: an account already so is left as it is (skip_unchanged) and
  // returns no row.
  await client
    .from("organizations_addresses")
    .update({ status: "disconnected", vault: null })
    .eq("organization_id", organization_id)
    .eq("address", phone_number_id)
    .throwOnError();

  const { data } = await client
    .from("organizations_addresses")
    .select()
    .eq("organization_id", organization_id)
    .eq("address", phone_number_id)
    .single()
    .throwOnError();

  return data;
}

/**
 * What Embedded Signup's popup posts to the page when it closes without a
 * finish the page knows: the step the user left at, Meta's own error, or an
 * event name the page does not handle. Nothing of it reaches the signup
 * route, so it is the only record of an attempt that Meta stopped — a
 * coexistence option Meta did not offer, a number it refused. `CLOSED` is the
 * page's own word: the popup closed with neither the code nor a reason, and
 * the data is what Meta said it had finished, if it did.
 */
export type SignupPopupEvent = {
  organization_id: string;
  event?: unknown;
  data?: unknown;
};

const POPUP_FIELDS = [
  "current_step",
  "error_message",
  "error_id",
  "session_id",
  "timestamp",
  "waba_id",
  "phone_number_id",
  "business_id",
] as const;

// The browser relays the popup's message as is, so only Meta's known fields
// are kept, as bounded strings.
function popupField(value: unknown): string | undefined {
  if (typeof value === "string") return value.slice(0, 500);
  if (typeof value === "number") return String(value);
  return undefined;
}

export async function recordSignupPopupEvent(
  client: ReturnType<typeof createClient>,
  payload: SignupPopupEvent,
) {
  const event = popupField(payload.event)?.slice(0, 64);

  if (!event) {
    throw new HTTPException(400, { message: "Missing 'event' body param!" });
  }

  const data =
    (payload.data && typeof payload.data === "object"
      ? payload.data
      : {}) as Record<string, unknown>;

  const metadata: Record<string, string> = { event };

  for (const field of POPUP_FIELDS) {
    const value = popupField(data[field]);
    if (value !== undefined) metadata[field] = value;
  }

  const { level, message } = metadata.error_message
    ? {
      level: "error" as const,
      message: `Meta signup error: ${metadata.error_message}`,
    }
    : event === "CANCEL"
    ? {
      level: "warning" as const,
      message: `Signup abandoned at step ${metadata.current_step ?? "unknown"}`,
    }
    : event === "CLOSED"
    ? metadata.waba_id
      ? {
        level: "error" as const,
        message: "Meta finished the signup without giving its code",
      }
      : {
        level: "warning" as const,
        message: "Signup window closed without a result",
      }
    : {
      level: "warning" as const,
      message: `Unhandled signup event ${event}`,
    };

  log.info("Signup popup event", {
    organization_id: payload.organization_id,
    ...metadata,
  });

  await client
    .from("logs")
    .insert({
      organization_id: payload.organization_id,
      category: "signup",
      service: "whatsapp",
      level,
      message,
      metadata,
    })
    .throwOnError();
}
