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
import { createClient, createUnsecureClient } from "../_shared/supabase.ts";
import { canConnect, recordRefusedConnection } from "../_shared/connections.ts";
import { historyDays, historySince } from "../_shared/history.ts";
import {
  type ManagementEnv,
  requireRoles,
  requireRolesOrOwnAddress,
  requireScope,
} from "../_shared/management_auth.ts";
import {
  callBridge,
  endSession,
  sessionPath,
  type SessionWord,
  streamUrl,
  takeSessionWord,
} from "../_shared/whatsapp_web.ts";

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
      owner: organization_id,
      phone_number,
      agent_id,
      webhook_url: streamUrl(organization_id),
      // One item a post: 20 large ones do not fit a function's CPU.
      limit: 1,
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
    const organization_id = c.req.query("organization_id")!;
    const address = c.req.param("address") ?? "";
    const result = await callBridge(
      "GET",
      sessionPath(address, organization_id),
    );

    return Response.json(result);
  },
);

// Logout: the bridge logs the organization's device out, whoever else has one of
// the number, and deletes it from its session store; the
// organizations_addresses row is marked disconnected here — first, so the
// logged_out the bridge may post while logging out finds the row no longer
// connected and takes it for what it is, a member's own disconnect.
app.delete(
  "/whatsapp-web-management/sessions/:address",
  requireRolesOrOwnAddress("whatsapp-web", requireRoles(["admin", "owner"])),
  async (c) => {
    const organization_id = c.req.query("organization_id")!;
    const address = c.req.param("address") ?? "";
    const client = createUnsecureClient();

    const changeStatus = async (
      from: "connected" | "disconnected",
      to: "connected" | "disconnected",
    ) => {
      const { data } = await client
        .from("organizations_addresses")
        .update({ status: to })
        .eq("organization_id", organization_id)
        .eq("service", "whatsapp-web")
        .eq("address", address)
        .eq("status", from)
        .select("address")
        .throwOnError();
      return data.length > 0;
    };

    const disconnected = await changeStatus("connected", "disconnected");

    try {
      await endSession(address, organization_id);
    } catch (error) {
      // Still linked: the row says so again, if it did. Connecting one that did
      // not would take the number from the organization that has it.
      if (disconnected) await changeStatus("disconnected", "connected");
      throw error;
    }

    return c.json({});
  },
);

// Session lifecycle callbacks from the bridge (auth: shared bridge token).
app.post("/whatsapp-web-management/sessions/events", async (c) => {
  const token = c.req.header("Authorization")?.replace("Bearer ", "");

  if (!BRIDGE_TOKEN || !token || !timingSafeEqual(token, BRIDGE_TOKEN)) {
    throw new HTTPException(401, { message: "Invalid bridge token" });
  }

  const { refused } = await takeSessionWord(
    createUnsecureClient(),
    await c.req.json<SessionWord>(),
  );

  return refused ? c.json({ error: refused }, 402) : c.json({});
});

Deno.serve(app.fetch);
