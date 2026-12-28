// Management for the services with a bridge (_shared/bridge.ts). Mirrors
// whatsapp-management/instagram-management: the UI talks to this function,
// never to the bridge directly; the bridge accepts server-to-server calls only.
//
// Each service is registered in config.toml as its own slug pointing at THIS
// entrypoint (whatsapp-web-management, telegram-management), and its routes are
// under it.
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
  BRIDGED,
  type BridgedService,
  bridgeOf,
  callBridge,
  endSession,
  isPhone,
  sessionPath,
  type SessionWord,
  streamUrl,
  takeSessionWord,
} from "../_shared/bridge.ts";

// The bridge authenticates session-lifecycle callbacks (paired, logged out)
// with the shared bridge token instead of a user JWT.
const PUBLIC_SUFFIXES = ["/sessions/events"];

/** What the bridge refuses of a pairing's step, which is for whoever gave it to
 * hear: no step at all, one the pairing does not wait for, a wrong code or
 * password, a resend too soon, or a bridge whose pairings have no steps. */
const STEP_REFUSALS = [400, 409, 422, 429, 501];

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

/** A service's routes. */
function routes(service: BridgedService) {
  const app = new Hono<ManagementEnv>().basePath(`/${service}-management`);

  // Start pairing: the bridge creates a session and returns a QR code string
  // for the UI to render, or, given a phone number, what comes next: a pairing
  // code to type on the phone (WhatsApp), or the code the platform sent there,
  // to be given back (Telegram, below).
  //
  // agent_id decides the scope: absent pairs the ORG'S account (shared inbox,
  // admin+); set pairs a personal one — the address row will carry it, making
  // its conversations visible to that member alone — and any member may pair
  // their own (see requireScope).
  //
  // history_days is how much of the past to bring, 0 (none) to 180, 30 by
  // default. It is asked for with the pairing, and not again: of the phone on
  // WhatsApp, of the platform by the bridge itself on Telegram.
  app.post(
    "/sessions",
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
      const digits = phone_number?.replace(/\D/g, "");
      const address = digits && isPhone(service, digits) ? digits : undefined;
      if (
        !(await canConnect(client, organization_id, service, {
          address,
          phone_number: digits,
        }))
      ) {
        await recordRefusedConnection(
          client,
          organization_id,
          service,
          address,
        );
        throw new HTTPException(402, {
          message: "Usage limit reached for organizations_addresses",
        });
      }

      const result = await callBridge(service, "POST", "/sessions", {
        owner: organization_id,
        phone_number,
        agent_id,
        webhook_url: streamUrl(service, organization_id),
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
  // (status: pending | needs_code | needs_password | paired | error).
  app.get(
    "/sessions/pending/:id",
    // Member+: whoever legitimately started a pairing (a member, for their own
    // personal session) has to be able to poll it; the id is unguessable and
    // the payload is just QR/status.
    requireRoles(["member", "admin", "owner"]),
    async (c) => {
      const id = c.req.param("id") ?? "";
      const result = await callBridge(
        service,
        "GET",
        `/sessions/pending/${encodeURIComponent(id)}`,
      );

      return Response.json(result);
    },
  );

  // A step of the pairing, where the platform has them: the code it sent
  // (needs_code), that code once more by its next way, or the account's
  // two-step password (needs_password). Answers the new state. It is somebody's
  // secret, given to the bridge and kept nowhere: not logged either, so a body
  // that is not a step is refused without being quoted.
  app.post(
    "/sessions/pending/:id",
    requireRoles(["member", "admin", "owner"]),
    async (c) => {
      const step = await c.req
        .json<{ code?: string; password?: string; resend?: boolean } | null>()
        .catch(() => null);
      if (!step) {
        throw new HTTPException(400, { message: "The body is not a step" });
      }
      const { code, password, resend } = step;
      const id = c.req.param("id") ?? "";
      const result = await callBridge(
        service,
        "POST",
        `/sessions/pending/${encodeURIComponent(id)}`,
        { code, password, resend },
        STEP_REFUSALS,
      );

      return Response.json(result);
    },
  );

  // Pairing/connection status for channel health. Own-address carve-out: a
  // member reads their own personal session's health.
  app.get(
    "/sessions/:address",
    requireRolesOrOwnAddress(service, requireRoles(["admin", "owner"])),
    async (c) => {
      const organization_id = c.req.query("organization_id")!;
      const address = c.req.param("address") ?? "";
      const result = await callBridge(
        service,
        "GET",
        sessionPath(address, organization_id),
      );

      return Response.json(result);
    },
  );

  // Logout: the bridge logs the organization's device out, whoever else has one
  // of the account, and deletes it from its session store; the
  // organizations_addresses row is marked disconnected here — first, so the
  // logged_out the bridge may post while logging out finds the row no longer
  // connected and takes it for what it is, a member's own disconnect.
  app.delete(
    "/sessions/:address",
    requireRolesOrOwnAddress(service, requireRoles(["admin", "owner"])),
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
          .eq("service", service)
          .eq("address", address)
          .eq("status", from)
          .select("address")
          .throwOnError();
        return data.length > 0;
      };

      const disconnected = await changeStatus("connected", "disconnected");

      try {
        await endSession(service, address, organization_id);
      } catch (error) {
        // Still linked: the row says so again, if it did. Connecting one that
        // did not would take the number from the organization that has it.
        if (disconnected) await changeStatus("disconnected", "connected");
        throw error;
      }

      return c.json({});
    },
  );

  // Session lifecycle callbacks from the bridge (auth: shared bridge token).
  app.post("/sessions/events", async (c) => {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    const expected = bridgeOf(service).token;

    if (!expected || !token || !timingSafeEqual(token, expected)) {
      throw new HTTPException(401, { message: "Invalid bridge token" });
    }

    const { refused } = await takeSessionWord(
      createUnsecureClient(),
      service,
      await c.req.json<SessionWord>(),
    );

    return refused ? c.json({ error: refused }, 402) : c.json({});
  });

  return app;
}

for (const service of BRIDGED) app.route("/", routes(service));

Deno.serve(app.fetch);
