// The bridges: servers of our own that keep a linked device of each account and
// speak its platform's protocol, open-bsp-whatsmeow for 'whatsapp-web' and
// open-bsp-gotd for 'telegram'. Both speak one contract (their API.md): how they
// are called, how each platform spells an address, and what their words for a
// session leave on the account. A bridge stays a pure I/O process; all
// onboarding-related DB writes happen here.
import { HTTPException } from "jsr:@hono/hono/http-exception";
import { SERVICE_NAME } from "./account_issue.ts";
import { inBackground } from "./background.ts";
import { isQuotaError, recordRefusedConnection } from "./connections.ts";
import { isDatabaseUnavailable } from "./db_errors.ts";
import type { Json } from "./db_types.ts";
import * as log from "./logger.ts";
import type { createUnsecureClient } from "./supabase.ts";
import type {
  BridgeProfile,
  OrganizationAddressIssue,
} from "./types/extra_types.ts";

/** The services with a bridge. Each one's functions are slugs of the generic
 * ones (config.toml). */
export const BRIDGED = ["whatsapp-web", "telegram"] as const;

export type BridgedService = (typeof BRIDGED)[number];

export const isBridged = (service: string): service is BridgedService =>
  (BRIDGED as readonly string[]).includes(service);

/** Where a service's bridge is, and the bearer both ways: <SERVICE>_URL and
 * <SERVICE>_TOKEN, as WHATSAPP_WEB_URL. */
export function bridgeOf(
  service: BridgedService,
): { url: string; token: string } {
  const prefix = service.toUpperCase().replaceAll("-", "_");
  return {
    url: Deno.env.get(`${prefix}_URL`) ?? "",
    token: Deno.env.get(`${prefix}_TOKEN`) ?? "",
  };
}

// ── Addresses ───────────────────────────────────────────────────────────
// How each platform spells one: the table of chat references in API.md.

/** What a chat is, when it is not one person's. A person is their phone number
 * on WhatsApp (or a LID, `@lid`) and their user id on Telegram; the rest of
 * WhatsApp's carry their server, and Telegram's groups and channels are
 * negative. */
export function containerType(
  service: BridgedService,
  address: string,
): "group" | "broadcast" | undefined {
  if (service === "telegram") {
    return address.startsWith("-") ? "group" : undefined;
  }
  return address.endsWith("@g.us")
    ? "group"
    : address.endsWith("@broadcast")
    ? "broadcast"
    : undefined;
}

/** What a person's address is on each service, by where `extra` keeps one beside
 * an address written another way: their phone number, or an id of the
 * platform's, whose number comes apart. */
export const PERSON_IS: Record<BridgedService, "phone_number" | "user_id"> = {
  "whatsapp-web": "phone_number",
  telegram: "user_id",
};

/** Whether an address is a phone number: digits alone, where people go by
 * theirs. */
export const isPhone = (service: BridgedService, address: string): boolean =>
  PERSON_IS[service] === "phone_number" && /^\d+$/.test(address);

/** Whether an address is one of WhatsApp's own bots, Meta AI among them: an id
 * with their server, or a number of the ranges kept for them (whatsmeow's
 * IsBot). */
export const isWhatsAppBot = (address: string): boolean =>
  address.endsWith("@bot") ||
  /^(1313555\d{4}|131655500\d{2})$/.test(address);

// ── Calls ───────────────────────────────────────────────────────────────

/** Asks a service's bridge, and answers whatever it does. */
export async function askBridge(
  service: BridgedService,
  method: string,
  path: string,
  body?: Json,
): Promise<Response> {
  const { url, token } = bridgeOf(service);

  if (!url) {
    throw new HTTPException(503, {
      message: `${
        service.toUpperCase().replaceAll("-", "_")
      }_URL is not configured`,
    });
  }

  return await fetch(`${url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Bridge-Contract": "2",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Asks a service's bridge, and answers what it says or throws. The refusals
 * named in `passed` are the caller's to hear with the bridge's own status, as a
 * wrong code; any other is the bridge failing. */
export async function callBridge(
  service: BridgedService,
  method: string,
  path: string,
  body?: Json,
  passed: number[] = [],
): Promise<Json> {
  const response = await askBridge(service, method, path, body);

  const payload = await response.json().catch(() => ({}));

  // The bridge holds no such session or pairing: one logged out, never
  // paired, or a QR code left to expire. The caller asked for something that
  // is not there; the bridge did not fail.
  if (response.status === 404) {
    throw new HTTPException(404, {
      message: `No such ${SERVICE_NAME[service]} session`,
      cause: payload,
    });
  }

  if (passed.includes(response.status)) {
    throw new HTTPException(response.status as 422, {
      message: payload.message ?? `Bridge responded ${response.status}`,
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
 * else holds the account. */
export function sessionPath(address: string, organization_id: string): string {
  return `/sessions/${encodeURIComponent(address)}@${
    encodeURIComponent(organization_id)
  }`;
}

/** Where the bridge posts an organization's sessions (generic-webhook): under
 * SUPABASE_URL, which the bridge has to reach. */
export function streamUrl(
  service: BridgedService,
  organization_id: string,
): string {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/${service}-webhook/${
    encodeURIComponent(organization_id)
  }`;
}

/** What the bridge says of a session, or null when it says it has none.
 * `paired_at` is null when nobody noted it. */
async function readSession(
  service: BridgedService,
  address: string,
  organization_id: string,
): Promise<
  { state?: string; phone?: string; paired_at?: string | null } | null
> {
  try {
    return await callBridge(
      service,
      "GET",
      sessionPath(address, organization_id),
    ) as { state?: string; phone?: string; paired_at?: string | null };
  } catch (error) {
    if (error instanceof HTTPException && error.status === 404) return null;
    throw error;
  }
}

/** Whether the bridge says it has a session. */
async function hasSession(
  service: BridgedService,
  address: string,
  organization_id: string,
): Promise<boolean> {
  try {
    await callBridge(service, "GET", sessionPath(address, organization_id));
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

/** Whether a member disconnected an account, or deleted it: one that went down
 * otherwise says why (issue). Its session is to end, and what it brings until
 * then is not the organization's. */
export const isLeft = ({ status, reason, deleted_at }: {
  status: string;
  reason: string | null;
  deleted_at: string | null;
}): boolean => !!deleted_at || (status === "disconnected" && !reason);

/** Logs a session out. One the bridge does not have is out already. */
async function endSession(
  service: BridgedService,
  address: string,
  organization_id: string,
): Promise<void> {
  try {
    await callBridge(service, "DELETE", sessionPath(address, organization_id));
  } catch (error) {
    if (!(error instanceof HTTPException && error.status === 404)) throw error;
  }
}

/** How long each try to end a session waits, in ms, when it is a refused pairing
 * or an account its member disconnects. A device just linked drops its
 * connection once, and cannot be logged out until it is back. */
export const ENDING_TRIES = [0, 5_000, 15_000];

/** Ends a session whose number its organization does not have connected. Not
 * again once it does: it paired it meanwhile, and the session is the new one. */
async function endStraySession(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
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
          .eq("service", service)
          .eq("address", address)
          .eq("status", "connected")
          .throwOnError();
        if (connected.length) return;
      }

      return await endSession(service, address, organization_id);
    } catch (error) {
      failure = error;
    }
  }

  log.error("Could not log out a session whose number is not connected", {
    organization_id,
    address,
    error: failure instanceof Error ? failure.message : String(failure),
  });
}

/** Ends the sessions these organizations have of a number that is not theirs, or
 * that they disconnected. Each is another device of the account's, which would
 * go on relaying its messages. The word being taken is answered meanwhile: when
 * it is one of these sessions that said it, the bridge ends it only once it has
 * the answer. One that cannot be ended is when it reconnects, if another
 * organization has the number connected by then (takeSessionWord), or with
 * whatever it brings, if its member disconnected it (endLeftSession). It is not
 * tried again before: by then the session can be one its organization just
 * paired, whose word is still to come. */
export async function endStraySessions(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
  address: string,
  organizations: string[],
  tries = [0],
): Promise<void> {
  const work = Promise.all(
    organizations.map((id) =>
      endStraySession(client, service, address, id, tries)
    ),
  );

  if (!inBackground(work)) await work;
}

/** Ends the session of an account its member left (isLeft), which could not be as
 * they did, with the bridge or the way to it down. Not one paired since `known`,
 * a time in ms when the session was the one they left: it is the new one, whose
 * word is still to come. */
export async function endLeftSession(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
  address: string,
  organization_id: string,
  known: number,
): Promise<void> {
  try {
    const session = await readSession(service, address, organization_id);
    const paired = Date.parse(session?.paired_at ?? "") || 0;
    // to the second, as what is known of it
    if (!session || Math.floor(paired / 1000) * 1000 > known) return;
  } catch (error) {
    // The next thing it brings asks again.
    log.warn("Could not ask for the session of an account that was left", {
      organization_id,
      address,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  await endStraySessions(client, service, address, [organization_id]);
}

/** What the bridge says of a session. */
export type SessionWord = {
  /**
   * Also `replaced`, another connection took the session over,
   * `client_outdated`, WhatsApp refuses the bridge's client, `profile`, what
   * the platform shows of the account, and `history_done`, a chat's history
   * came whole: words a newer bridge may add are taken and left.
   */
  event: string;
  /** The word's own id, and when it was said, to the second. Contract 1 tells
   * neither. */
  id?: string;
  timestamp?: string;
  organization_id: string;
  /** The session's own account (canonical bare digits) */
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
   * logged_out: { reason, cause }; banned: { reason };
   * temporary_ban: { code, expire } — expire in seconds, when WhatsApp says;
   * profile: { name, username, profile }, every field of the profile; a name
   * and a username when the platform gives them.
   */
  extra?: Record<string, Json>;
};

// The bridge's words for a session gone down, and the issue each one is.
const SESSION_ISSUES = {
  logged_out: "logged_out",
  banned: "banned",
  temporary_ban: "banned",
  replaced: "replaced",
  client_outdated: "outdated",
} as const satisfies Record<string, OrganizationAddressIssue["reason"]>;

const SESSION_LOGS: Record<
  keyof typeof SESSION_ISSUES | "restricted",
  (name: string) => string
> = {
  logged_out: (name) => `${name} session logged out; re-pairing required`,
  banned: (name) => `${name} banned the account`,
  temporary_ban: (name) => `${name} number temporarily banned`,
  replaced: (name) =>
    `${name} session taken over by another connection; it reconnects when the bridge restarts`,
  client_outdated: () =>
    "WhatsApp refuses the bridge's client as outdated; it reconnects once the bridge is upgraded",
  restricted: (name) =>
    `${name} froze the account: it receives, and cannot send`,
};

/** Writes what a word says of the account. Answers why it was `refused`, when
 * the account would be over the plan's connections. */
export async function takeSessionWord(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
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
      "organization_id, status, deleted_at, reason:issue->>reason, last_word_id:extra->>last_word_id, last_word_at:extra->>last_word_at, paired_at:extra->>paired_at",
    )
    .eq("service", service)
    .eq("address", address)
    .throwOnError();
  const own = accounts.find((row) => row.organization_id === organization_id);
  const since = [own?.last_word_at, ...accounts.map((row) => row.paired_at)]
    .map((time) => Date.parse(time ?? "") || 0);

  if (id && (id === own?.last_word_id || at < Math.max(...since))) {
    log.info("Session word passed, it is old", { event, address });
    return {};
  }

  /** Changes the account as it stands, `from` a status, and writes it down in
   * the organization's log when it did. */
  const change = async (
    from: "connected" | "disconnected",
    patch: {
      status?: "connected" | "disconnected";
      issue: OrganizationAddressIssue | null;
    },
    message?: string,
  ) => {
    const { data: rows } = await client
      .from("organizations_addresses")
      .update({ ...patch, extra: last })
      .eq("organization_id", organization_id)
      .eq("service", service)
      .eq("address", address)
      .eq("status", from)
      .select("address")
      .throwOnError();

    if (rows.length && message) {
      await client
        .from("logs")
        .insert({
          organization_id,
          organization_address: address,
          category: "session",
          service,
          level: "warning",
          message,
          metadata: (extra ?? {}) as Json,
        })
        .throwOnError();
    }
  };

  if (event === "connected" && !(extra?.device ?? extra?.device_jid)) {
    // A paired session's socket back after a drop. It lifts what only a
    // reconnect mends — the session taken over, the client outdated — and
    // nothing else: a row a member disconnected, or one moved to another
    // organization, stays as it is. While another organization has the number
    // connected so does this one, and its session ends: the number is not its
    // own. Not when the other has no session, which would leave the number
    // without any. Nor when the word comes late: this one can have paired the
    // number again since, and the session that would end is the new one.
    //
    // The session of an account a member disconnected ends too, however late the
    // word comes, behind what the bridge owed.
    const elsewhere = accounts.find((row) =>
      row !== own && row.status === "connected"
    );

    if (elsewhere) {
      const isLate = Date.now() - at > 10_000;
      if (
        !isLate &&
        await hasSession(service, address, elsewhere.organization_id)
      ) {
        await endStraySessions(client, service, address, [organization_id]);
      }
    } else if (own && isLeft(own)) {
      await endLeftSession(client, service, address, organization_id, at);
    } else if (own?.status === "connected" && own.reason === "restricted") {
      // It is how the bridge says that the platform lifted a restriction, and
      // what a session says of itself after a drop, restricted or not.
      const session = await readSession(service, address, organization_id);
      if (session && session.state !== "restricted") {
        await change("connected", { issue: null });
      }
    } else {
      await client
        .from("organizations_addresses")
        .update({ status: "connected", extra: last })
        .eq("organization_id", organization_id)
        .eq("service", service)
        .eq("address", address)
        .eq("status", "disconnected")
        .in("issue->>reason", ["replaced", "outdated"])
        .throwOnError();
    }
  } else if (event === "connected") {
    // Mirrored into extra.phone_number where the address is the number, as on
    // whatsapp-web (unlike the Cloud API, where address is an opaque
    // phone_number_id), so consumers that key off that field work across the
    // services. Elsewhere the session says it, once the bridge has read it.
    const phone_number = isPhone(service, address)
      ? address
      : (await readSession(service, address, organization_id))?.phone;

    const connect = () =>
      client.from("organizations_addresses").upsert({
        organization_id,
        service,
        address,
        agent_id: agent_id ?? null,
        status: "connected",
        // One that was connected can have been restricted, and the new session
        // says so if it still is.
        issue: null,
        extra: {
          ...extra,
          ...(phone_number && { phone_number }),
          ...last,
          paired_at: said,
        },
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
      await recordRefusedConnection(client, organization_id, service, address);
      // Refused once, and not again each time the word comes: with a place free
      // by then, it would connect an account whose session is no more.
      await client
        .from("organizations_addresses")
        .update({ extra: last })
        .eq("organization_id", organization_id)
        .eq("service", service)
        .eq("address", address)
        .throwOnError();
      await endStraySessions(
        client,
        service,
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
      .eq("service", service)
      .eq("address", address)
      .neq("status", "connected")
      .throwOnError();

    await endStraySessions(
      client,
      service,
      address,
      strays.map((row) => row.organization_id),
    );
  } else if (Object.hasOwn(SESSION_ISSUES, event)) {
    // The account is down: its owner unlinked the device or the platform
    // evicted it (the bridge can't tell the two apart, both arrive alike),
    // the platform barred the account, WhatsApp's for a while, another
    // connection took the session over, or WhatsApp refuses the bridge's
    // client until it is upgraded. Either way nothing goes in or out, and the
    // issue is what the UI warns about and the email reports. The last two
    // lift on the session's reconnect (above). Only a connected row: one a
    // member just disconnected is theirs, not the service's.
    const word = event as keyof typeof SESSION_ISSUES;
    const expire = typeof extra?.expire === "number" ? extra.expire : null;
    const reason = SESSION_ISSUES[word];

    await change("connected", {
      status: "disconnected",
      issue: {
        reason,
        ...(reason === "banned" && expire
          ? { until: new Date(at + expire * 1000).toISOString() }
          : {}),
      },
    }, SESSION_LOGS[word](SERVICE_NAME[service]));
  } else if (event === "restricted") {
    // The account goes on receiving, and every send is refused: it stays
    // connected, as one Meta restricts.
    await change(
      "connected",
      { issue: { reason: "restricted" } },
      SESSION_LOGS.restricted(SERVICE_NAME[service]),
    );
  } else if (event === "profile" && extra?.profile) {
    // The account's own name, about, picture and the rest, as the bridge read
    // them: when the session connects, daily, and when the platform says the
    // picture or the about changed. Each profile is whole and replaces the one
    // before. The name and the username are the bridge's to say: null when the
    // account has none, absent (which leaves them as they are) when it doesn't
    // read them.
    await client
      .from("organizations_addresses")
      .update({
        extra: {
          name: extra.name,
          username: extra.username,
          profile: {
            birthday: null,
            visibility: null,
            ...(extra.profile as BridgeProfile),
          },
        },
      })
      .eq("organization_id", organization_id)
      .eq("service", service)
      .eq("address", address)
      .throwOnError();
  } else if (event === "disconnected") {
    // The contract's link-state word, which the bridge answers by reconnecting
    // on its own: nothing to read, and no news.
    log.info("Session disconnected, reconnecting", { address });
  } else if (event === "history_done") {
    // One chat's part of a pairing's history is all here (Telegram): nobody
    // waits for it.
  } else {
    // One a newer bridge added: read nothing of, and said.
    log.warn("Session event not read", { event, address });
  }

  return {};
}
