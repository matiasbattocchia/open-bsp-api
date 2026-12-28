// The 'whatsapp-web' bridge (self-hosted whatsmeow, open-bsp-whatsmeow): how it
// is called, and what its words for a session leave on the account. The bridge
// stays a pure WhatsApp I/O process; all onboarding-related DB writes happen
// here.
import { HTTPException } from "jsr:@hono/hono/http-exception";
import { inBackground } from "./background.ts";
import { isQuotaError, recordRefusedConnection } from "./connections.ts";
import { isDatabaseUnavailable } from "./db_errors.ts";
import type { Json } from "./db_types.ts";
import * as log from "./logger.ts";
import type { createUnsecureClient } from "./supabase.ts";
import type {
  OrganizationAddressIssue,
  WhatsAppWebProfile,
} from "./types/extra_types.ts";

const BRIDGE_URL = Deno.env.get("WHATSAPP_WEB_URL") ?? "";
const BRIDGE_TOKEN = Deno.env.get("WHATSAPP_WEB_TOKEN") ?? "";

/** Asks the bridge, and answers whatever it does. */
export async function askBridge(
  method: string,
  path: string,
  body?: Json,
): Promise<Response> {
  if (!BRIDGE_URL) {
    throw new HTTPException(503, {
      message: "WHATSAPP_WEB_URL is not configured",
    });
  }

  return await fetch(`${BRIDGE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      "Bridge-Contract": "2",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function callBridge(
  method: string,
  path: string,
  body?: Json,
): Promise<Json> {
  const response = await askBridge(method, path, body);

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

/** Where the bridge has a session: the account's, in that organization, whoever
 * else holds the number. */
export function sessionPath(address: string, organization_id: string): string {
  return `/sessions/${encodeURIComponent(address)}@${
    encodeURIComponent(organization_id)
  }`;
}

/** Where the bridge posts an organization's sessions (generic-webhook): under
 * SUPABASE_URL, which the bridge has to reach. */
export function streamUrl(organization_id: string): string {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-web-webhook/${
    encodeURIComponent(organization_id)
  }`;
}

/** Whether the bridge says it has a session. */
async function hasSession(
  address: string,
  organization_id: string,
): Promise<boolean> {
  try {
    await callBridge("GET", sessionPath(address, organization_id));
    return true;
  } catch (error) {
    log.warn("No session found where a number is connected", {
      organization_id,
      address,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Logs a session out. One the bridge does not have is out already. */
export async function endSession(
  address: string,
  organization_id: string,
): Promise<void> {
  try {
    await callBridge("DELETE", sessionPath(address, organization_id));
  } catch (error) {
    if (!(error instanceof HTTPException && error.status === 404)) throw error;
  }
}

// How long each try to end a refused pairing waits, in ms. A device just linked
// drops its connection once, and cannot be logged out until it is back.
const ENDING_TRIES = [0, 5_000, 15_000];

/** Ends a session whose number is not its organization's. Not again once the
 * organization has the number connected: it paired it meanwhile, and the
 * session is the new one. */
async function endStraySession(
  client: ReturnType<typeof createUnsecureClient>,
  address: string,
  organization_id: string,
  tries: number[],
): Promise<void> {
  let failure: unknown;

  for (const wait of tries) {
    try {
      if (wait) {
        await new Promise<void>((resolve) => setTimeout(resolve, wait));

        const { data: connected } = await client
          .from("organizations_addresses")
          .select("address")
          .eq("organization_id", organization_id)
          .eq("service", "whatsapp-web")
          .eq("address", address)
          .eq("status", "connected")
          .throwOnError();
        if (connected.length) return;
      }

      return await endSession(address, organization_id);
    } catch (error) {
      failure = error;
    }
  }

  log.error("Could not log out a session whose number is not its own", {
    organization_id,
    address,
    error: failure instanceof Error ? failure.message : String(failure),
  });
}

/** Ends the sessions these organizations have of a number that is not theirs.
 * Each is another device of the phone's, which would go on relaying its
 * messages. The word being taken is answered meanwhile: when it is one of
 * these sessions that said it, the bridge ends it only once it has the answer.
 * One that cannot be ended is when it reconnects, if another organization has
 * the number connected by then (takeSessionWord), and is not tried again
 * before: by then the session can be one its organization just paired, whose
 * word is still to come. */
async function endStraySessions(
  client: ReturnType<typeof createUnsecureClient>,
  address: string,
  organizations: string[],
  tries = [0],
): Promise<void> {
  const work = Promise.all(
    organizations.map((id) => endStraySession(client, address, id, tries)),
  );

  if (!inBackground(work)) await work;
}

/** What the bridge says of a session. */
export type SessionWord = {
  /**
   * Also `replaced`, another connection took the session over,
   * `client_outdated`, WhatsApp refuses the bridge's client, and
   * `profile`, what WhatsApp shows of the account: words a newer bridge
   * may add are taken and left.
   */
  event: string;
  /** The word's own id, and when it was said, to the second. Contract 1 tells
   * neither. */
  id?: string;
  timestamp?: string;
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
   * connected: { device } on a pairing (contract 1 calls it device_jid),
   * nothing on a reconnect;
   * logged_out: { reason, cause }; temporary_ban: { code, expire } — expire in
   * seconds, when WhatsApp says; profile: { profile }, every field of it.
   */
  extra?: Record<string, Json>;
};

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

/** Writes what a word says of the account. Answers why it was `refused`, when
 * the account would be over the plan's connections. */
export async function takeSessionWord(
  client: ReturnType<typeof createUnsecureClient>,
  { event, id, timestamp, organization_id, address, agent_id, extra }:
    SessionWord,
): Promise<{ refused?: string }> {
  // The organization paired the number again, to deliver by the other contract.
  // The new pairing speaks for itself, and this can come after it.
  if (event === "logged_out" && extra?.cause === "replaced") return {};

  // A word can come again, with each try of its post, or hours late. An account
  // keeps the last word that changed it and when it was paired. That same word
  // is passed, and so is an older one, or one older than the number's latest
  // pairing, in whichever organization. Not contract 1's: they come once, and
  // their time is this clock's, not the bridge's.
  const at = Date.parse(timestamp ?? "") || Date.now();
  const said = new Date(at).toISOString();
  const last = id ? { last_word_at: said, last_word_id: id } : {};

  const { data: accounts } = await client
    .from("organizations_addresses")
    .select(
      "organization_id, status, last_word_id:extra->>last_word_id, last_word_at:extra->>last_word_at, paired_at:extra->>paired_at",
    )
    .eq("service", "whatsapp-web")
    .eq("address", address)
    .throwOnError();
  const own = accounts.find((row) => row.organization_id === organization_id);
  const since = [own?.last_word_at, ...accounts.map((row) => row.paired_at)]
    .map((time) => Date.parse(time ?? "") || 0);

  if (id && (id === own?.last_word_id || at < Math.max(...since))) {
    log.info("Session word passed, it is old", { event, address });
    return {};
  }

  if (event === "connected" && !(extra?.device ?? extra?.device_jid)) {
    // A paired session's socket back after a drop. It lifts what only a
    // reconnect mends — the session taken over, the client outdated — and
    // nothing else: a row a member disconnected, or one moved to another
    // organization, stays as it is. While another organization has the number
    // connected so does this one, and its session ends: the number is not its
    // own. Not when the other has no session, which would leave the number
    // without any. Nor when the word comes late: this one can have paired the
    // number again since, and the session that would end is the new one.
    const elsewhere = accounts.find((row) =>
      row !== own && row.status === "connected"
    );

    if (elsewhere) {
      const isLate = Date.now() - at > 10_000;
      if (!isLate && await hasSession(address, elsewhere.organization_id)) {
        await endStraySessions(client, address, [organization_id]);
      }
    } else {
      await client
        .from("organizations_addresses")
        .update({ status: "connected", extra: last })
        .eq("organization_id", organization_id)
        .eq("service", "whatsapp-web")
        .eq("address", address)
        .eq("status", "disconnected")
        .in("issue->>reason", ["replaced", "outdated"])
        .throwOnError();
    }
  } else if (event === "connected") {
    const connect = () =>
      client.from("organizations_addresses").upsert({
        organization_id,
        service: "whatsapp-web",
        address,
        agent_id: agent_id ?? null,
        status: "connected",
        // For whatsapp-web the address IS the bare phone number (unlike the
        // Cloud API, where address is an opaque phone_number_id). Mirror it into
        // extra.phone_number so consumers that key off that field work across
        // both services.
        extra: { ...extra, phone_number: address, ...last, paired_at: said },
      });

    let { error } = await connect();
    // A pairing is said only once. The database can end it in a deadlock, as
    // when another organization connects the number at once.
    if (isDatabaseUnavailable(error)) ({ error } = await connect());

    if (error) {
      if (!isQuotaError(error)) throw error;

      // Over the connections cap: a pairing that slipped past the check at
      // its start (another account connected meanwhile), or a session the
      // bridge brings back for an account disconnected here. Nobody is
      // watching, so the refusal is recorded for the organization, and the
      // session is logged out — kept, it would relay messages for an account
      // that is not connected. It is tried again: when nobody has the number
      // connected, no reconnect ends it.
      await recordRefusedConnection(
        client,
        organization_id,
        "whatsapp-web",
        address,
      );
      // Refused once, and not again each time the word comes: with a place free
      // by then, it would connect an account whose session is no more.
      await client
        .from("organizations_addresses")
        .update({ extra: last })
        .eq("organization_id", organization_id)
        .eq("service", "whatsapp-web")
        .eq("address", address)
        .throwOnError();
      await endStraySessions(
        client,
        address,
        [organization_id],
        ENDING_TRIES,
      );

      return { refused: error.message };
    }

    // The number is of the organization that has it connected, and the others'
    // sessions end. That is this one, whose pairing moved it (move_account),
    // unless another paired it meanwhile, or this one is being deleted: then
    // its own session is among those that end.
    const { data: strays } = await client
      .from("organizations_addresses")
      .select("organization_id")
      .eq("service", "whatsapp-web")
      .eq("address", address)
      .neq("status", "connected")
      .throwOnError();

    await endStraySessions(
      client,
      address,
      strays.map((row) => row.organization_id),
    );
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
        ? { until: new Date(at + expire * 1000).toISOString() }
        : {}),
    };

    const { data: rows } = await client
      .from("organizations_addresses")
      .update({ status: "disconnected", issue, extra: last })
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

  return {};
}
