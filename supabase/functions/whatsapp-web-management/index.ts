// Management for the 'whatsapp-web' service (self-hosted whatsmeow bridge,
// open-bsp-whatsmeow). Mirrors whatsapp-management/instagram-management: the
// UI talks to this function, never to the bridge directly; the bridge accepts
// server-to-server calls only.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Hono } from "@hono/hono";
import { cors } from "jsr:@hono/hono/cors";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import * as log from "../_shared/logger.ts";
import { timingSafeEqual } from "../_shared/crypto.ts";
import { Json } from "../_shared/db_types.ts";
import type {
  OrganizationAddressIssue,
  WhatsAppWebProfile,
} from "../_shared/types/extra_types.ts";
import { createClient, createUnsecureClient } from "../_shared/supabase.ts";
import {
  canConnect,
  isQuotaError,
  recordRefusedConnection,
} from "../_shared/connections.ts";
import { historyDays, historySince } from "../_shared/history.ts";
import {
  type ManagementEnv,
  requireRoles,
  requireRolesOrOwnAddress,
  requireScope,
} from "../_shared/management_auth.ts";

const BRIDGE_URL = Deno.env.get("WHATSAPP_WEB_URL") ?? "";
const BRIDGE_TOKEN = Deno.env.get("WHATSAPP_WEB_TOKEN") ?? "";

// The bridge authenticates session-lifecycle callbacks (paired, logged out)
// with the shared bridge token instead of a user JWT.
const PUBLIC_SUFFIXES = ["/sessions/events"];

const app = new Hono<ManagementEnv>();

app.use("*", cors());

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

// Validate the user JWT (skipped for the bridge-token routes above).
app.use("*", async (c, next) => {
  if (PUBLIC_SUFFIXES.some((suffix) => c.req.path.endsWith(suffix))) {
    await next();
    return;
  }

  const token = c.req.header("Authorization")?.replace("Bearer ", "");

  if (!token) {
    throw new HTTPException(401, { message: "Missing authorization token" });
  }

  const client = createClient(c.req.raw);
  const { data: { user }, error: userError } = await client.auth.getUser();

  if (userError || !user) {
    throw new HTTPException(401, { message: "Invalid JWT", cause: userError });
  }

  c.set("user", user);
  c.set("supabase", client);

  await next();
});

async function callBridge(
  method: string,
  path: string,
  body?: Json,
): Promise<Json> {
  if (!BRIDGE_URL) {
    throw new HTTPException(503, {
      message: "WHATSAPP_WEB_URL is not configured",
    });
  }

  const response = await fetch(`${BRIDGE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const payload = await response.json().catch(() => ({}));

  // The bridge holds no such session or pairing: one logged out, never
  // paired, or a QR code left to expire. The caller asked for something that
  // is not there; the bridge did not fail.
  if (response.status === 404) {
    throw new HTTPException(404, {
      message: "No such WhatsApp Web session",
      cause: payload,
    });
  }

  if (!response.ok) {
    throw new HTTPException(502, {
      message: `Bridge responded ${response.status}`,
      cause: payload,
    });
  }

  return payload;
}

// Start pairing: the bridge creates a session and returns a QR code string
// (and/or a phone pairing code) for the UI to render.
//
// agent_id decides the scope: absent pairs the ORG'S number (shared inbox,
// admin+); set pairs a personal one — the address row will carry it, making
// its conversations visible to that member alone — and any member may pair
// their own (see requireScope).
//
// history_days is how much of the past to bring, 0 (none) to 180, 30 by
// default. The phone hears the ask when it pairs, and not again.
app.post(
  "/whatsapp-web-management/sessions",
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const { organization_id, phone_number, agent_id, ...body } = await c.req
      .json<{
        organization_id: string;
        phone_number?: string;
        agent_id?: string;
        history_days?: number;
      }>();
    const history_days = historyDays(body.history_days);

    await requireScope(
      c,
      organization_id,
      agent_id,
      requireRoles(["admin", "owner"]),
    );

    // Before a QR code is ever shown: a pairing the cap then refuses would
    // leave the phone linked to a session that is not connected here.
    const client = createUnsecureClient();
    if (
      !(await canConnect(client, organization_id, "whatsapp-web", {
        address: phone_number?.replace(/\D/g, ""),
      }))
    ) {
      await recordRefusedConnection(
        client,
        organization_id,
        "whatsapp-web",
        phone_number?.replace(/\D/g, ""),
      );
      throw new HTTPException(402, {
        message: "Usage limit reached for organizations_addresses",
      });
    }

    const result = await callBridge("POST", "/sessions", {
      organization_id,
      phone_number,
      agent_id,
      ...(history_days > 0
        ? { history_since: historySince(history_days).toISOString() }
        : { no_history: true }),
    });

    return Response.json(result);
  },
);

// Poll an in-progress pairing: QR codes rotate every ~20s, so the UI polls
// this (every 3-5s) for the latest code and for completion
// (status: pending | paired | error).
app.get(
  "/whatsapp-web-management/sessions/pending/:id",
  // Member+: whoever legitimately started a pairing (a member, for their own
  // personal session) has to be able to poll it; the id is unguessable and
  // the payload is just QR/status.
  requireRoles(["member", "admin", "owner"]),
  async (c) => {
    const id = c.req.param("id") ?? "";
    const result = await callBridge(
      "GET",
      `/sessions/pending/${encodeURIComponent(id)}`,
    );

    return Response.json(result);
  },
);

// Pairing/connection status for channel health. Own-address carve-out: a
// member reads their own personal session's health.
app.get(
  "/whatsapp-web-management/sessions/:address",
  requireRolesOrOwnAddress("whatsapp-web", requireRoles(["admin", "owner"])),
  async (c) => {
    const address = c.req.param("address") ?? "";
    const result = await callBridge(
      "GET",
      `/sessions/${encodeURIComponent(address)}`,
    );

    return Response.json(result);
  },
);

// Logout: the bridge logs the device out and deletes it from its session
// store; the organizations_addresses row is marked disconnected here — first,
// so the logged_out the bridge may post while logging out finds the row no
// longer connected and takes it for what it is, a member's own disconnect.
app.delete(
  "/whatsapp-web-management/sessions/:address",
  requireRolesOrOwnAddress("whatsapp-web", requireRoles(["admin", "owner"])),
  async (c) => {
    const organization_id = c.req.query("organization_id")!;
    const address = c.req.param("address") ?? "";
    const client = createUnsecureClient();

    const setStatus = (status: "connected" | "disconnected") =>
      client
        .from("organizations_addresses")
        .update({ status })
        .eq("organization_id", organization_id)
        .eq("service", "whatsapp-web")
        .eq("address", address)
        .throwOnError();

    await setStatus("disconnected");

    try {
      await callBridge(
        "DELETE",
        `/sessions/${encodeURIComponent(address)}`,
      );
    } catch (error) {
      // Gone from the bridge already (WhatsApp logged it out): nothing is
      // linked, as the row now says.
      if (error instanceof HTTPException && error.status === 404) {
        return c.json({});
      }

      // Still linked: the row says so again.
      await setStatus("connected");
      throw error;
    }

    return c.json({});
  },
);

// The bridge's words for a session gone down, and the issue each one is.
const SESSION_ISSUES = {
  logged_out: "logged_out",
  temporary_ban: "banned",
  replaced: "replaced",
  client_outdated: "outdated",
} as const satisfies Record<string, OrganizationAddressIssue["reason"]>;

const SESSION_LOGS: Record<
  (typeof SESSION_ISSUES)[keyof typeof SESSION_ISSUES],
  string
> = {
  logged_out: "WhatsApp Web session logged out; re-pairing required",
  banned: "WhatsApp Web number temporarily banned",
  replaced:
    "WhatsApp Web session taken over by another connection; it reconnects when the bridge restarts",
  outdated:
    "WhatsApp refuses the bridge's client as outdated; it reconnects once the bridge is upgraded",
};

// Session lifecycle callbacks from the bridge (auth: shared bridge token).
// The bridge stays a pure WhatsApp I/O process; all onboarding-related DB
// writes happen here.
app.post("/whatsapp-web-management/sessions/events", async (c) => {
  const token = c.req.header("Authorization")?.replace("Bearer ", "");

  if (!BRIDGE_TOKEN || !token || !timingSafeEqual(token, BRIDGE_TOKEN)) {
    throw new HTTPException(401, { message: "Invalid bridge token" });
  }

  const { event, organization_id, address, agent_id, extra } = await c.req
    .json<{
      /**
       * Also `replaced`, another connection took the session over,
       * `client_outdated`, WhatsApp refuses the bridge's client, and
       * `profile`, what WhatsApp shows of the account: words a newer bridge
       * may add are taken and left.
       */
      event: string;
      organization_id: string;
      /** The session's own number (canonical bare digits) */
      address: string;
      /**
       * Echoed from pairing. Set makes the address USER-SCOPED — its
       * conversations visible to that member alone; absent is the org's
       * shared inbox.
       */
      agent_id?: string;
      /**
       * connected: { device_jid } on a pairing, nothing on a reconnect;
       * logged_out: { reason }; temporary_ban: { code, expire } — expire in
       * seconds, when WhatsApp says; profile: { profile }, every field of it.
       */
      extra?: Record<string, Json>;
    }>();

  const client = createUnsecureClient();

  if (event === "connected" && !extra?.device_jid) {
    // A paired session's socket back after a drop. It lifts what only a
    // reconnect mends — the session taken over, the client outdated — and
    // nothing else: a row a member disconnected, or one moved to another
    // organization, stays as it is, and so does this one while another
    // organization has the number connected.
    const { data: elsewhere } = await client
      .from("organizations_addresses")
      .select("organization_id")
      .eq("service", "whatsapp-web")
      .eq("address", address)
      .eq("status", "connected")
      .neq("organization_id", organization_id)
      .throwOnError();

    if (elsewhere.length === 0) {
      await client
        .from("organizations_addresses")
        .update({ status: "connected" })
        .eq("organization_id", organization_id)
        .eq("service", "whatsapp-web")
        .eq("address", address)
        .eq("status", "disconnected")
        .in("issue->>reason", ["replaced", "outdated"])
        .throwOnError();
    }
  } else if (event === "connected") {
    const { error } = await client
      .from("organizations_addresses")
      .upsert({
        organization_id,
        service: "whatsapp-web",
        address,
        agent_id: agent_id ?? null,
        status: "connected",
        // For whatsapp-web the address IS the bare phone number (unlike the
        // Cloud API, where address is an opaque phone_number_id). Mirror it into
        // extra.phone_number so consumers that key off that field work across
        // both services.
        extra: { ...extra, phone_number: address },
      });

    if (error) {
      if (!isQuotaError(error)) throw error;

      // Over the connections cap: a pairing that slipped past the check at
      // its start (another account connected meanwhile), or a session the
      // bridge brings back for an account disconnected here. Nobody is
      // watching, so the refusal is recorded for the organization, and the
      // session is logged out — kept, it would relay messages for an account
      // that is not connected.
      await recordRefusedConnection(
        client,
        organization_id,
        "whatsapp-web",
        address,
      );
      await callBridge("DELETE", `/sessions/${encodeURIComponent(address)}`)
        .catch((e) => log.error("Could not log out a refused session", e));

      return c.json({ error: error.message }, 402);
    }
  } else if (Object.hasOwn(SESSION_ISSUES, event)) {
    // The account is down: the phone unlinked the device or WhatsApp evicted
    // it (the bridge can't tell the two apart, both arrive as reason 401),
    // WhatsApp barred the number for a while, another connection took the
    // session over, or WhatsApp refuses the bridge's client until it is
    // upgraded. Either way nothing goes in or out, and the issue is what the
    // UI warns about and the email reports. The last two lift on the
    // session's reconnect (above). Only a connected row: one a member just
    // disconnected is theirs, not the service's.
    const expire = typeof extra?.expire === "number" ? extra.expire : null;
    const reason = SESSION_ISSUES[event as keyof typeof SESSION_ISSUES];
    const issue: OrganizationAddressIssue = {
      reason,
      ...(reason === "banned" && expire
        ? { until: new Date(Date.now() + expire * 1000).toISOString() }
        : {}),
    };

    const { data: rows } = await client
      .from("organizations_addresses")
      .update({ status: "disconnected", issue })
      .eq("organization_id", organization_id)
      .eq("service", "whatsapp-web")
      .eq("address", address)
      .eq("status", "connected")
      .select("address")
      .throwOnError();

    if (rows.length) {
      await client
        .from("logs")
        .insert({
          organization_id,
          organization_address: address,
          category: "session",
          service: "whatsapp-web",
          level: "warning",
          message: SESSION_LOGS[reason],
          metadata: (extra ?? {}) as Json,
        })
        .throwOnError();
    }
  } else if (event === "profile" && extra?.profile) {
    // The account's own about, picture and the rest, as the bridge read them:
    // when the session connects, daily, and when WhatsApp says the picture or
    // the about changed. Each read is whole and replaces the one before.
    await client
      .from("organizations_addresses")
      .update({ extra: { profile: extra.profile as WhatsAppWebProfile } })
      .eq("organization_id", organization_id)
      .eq("service", "whatsapp-web")
      .eq("address", address)
      .throwOnError();
  } else if (event === "disconnected") {
    // The contract's link-state word whatsmeow answers by reconnecting on its
    // own: nothing to read, and no news.
    log.info("Session disconnected, reconnecting", { address });
  } else {
    // One a newer bridge added: read nothing of, and said.
    log.warn("Session event not read", { event, address });
  }

  return c.json({});
});

Deno.serve(app.fetch);
