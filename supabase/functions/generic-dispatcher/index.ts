// Generic dispatcher for the services with a bridge (_shared/bridge.ts):
// whatsapp-web and telegram. Where the Meta dispatchers adapt OpenBSP messages
// to the Graph API dialect, a connector adapts to OpenBSP: it takes the
// message's content as it is, its Markdown too, and translates it to its own
// protocol.
//
// The dispatch queue and the receipt trigger route by naming convention
// (`/{service}-dispatcher`), so each connector service is registered in
// config.toml as its own slug pointing at THIS entrypoint; the message names
// its service. Adding a connector = a config.toml block + its name among
// BRIDGED.
//
// Contract 2 of the bridges' API.md (bearer-authenticated), the session being
// the account's in its organization:
//
//   POST {url}/sessions/{address}@{organization_id}/dispatch
//
//   { type: "message", media_url?, record: { id, organization_address,
//     conversation_address, content } }, with `Idempotency-Key: <message id>`
//     A message tried again is the same request under the same key, so one whose
//     answer was lost goes out once. The record is those fields and not the row:
//     what changes between tries (status) would make it another request, which
//     the connector refuses.
//     → 2xx { external_id: string, status?: "accepted" | "sent",
//             conversation_address?: string }
//       Defaults to `accepted` — the connector took the message, same as
//       every other dispatcher says. A connector that can tell the two apart
//       may answer `sent` instead, and report `delivered`/`read` later
//       through the statuses batch. `conversation_address` is the address the
//       service files the person under, when the record's is written another
//       way (a Brazilian mobile with the 9 an older WhatsApp user goes
//       without; on Telegram, a number, `+5491155551234`, or a @handle, of
//       somebody whose id the account did not know): recorded on the contact,
//       where the webhook's address book files what comes from it.
//     → 5xx, 429, Retry-After (seconds) on any refusal, or a 404 with no code or
//       `not_found`, which is no such route: later (kept pending, tried again).
//       All but a 5xx other than 503 hold the account's other sends back too.
//     → any other 4xx: permanent (message marked failed, no retry)
//
//   { type: "status", record: { id, external_id, organization_address,
//     conversation_address, status } }
//     read receipt / typing indicator for an incoming message, with no key: one
//     message has several. The response body is ignored.
//
// `media_url` is a short-lived signed download URL for `content.file.uri`
// (`internal://media/...`) so the connector never needs storage credentials.
import * as log from "../_shared/logger.ts";
import type { MessageRow } from "../_shared/supabase.ts";
import {
  type Client,
  serveDispatcher,
  type Verdict,
} from "../_shared/dispatch_queue.ts";
import { createSignedUrl } from "../_shared/media.ts";
import {
  commitDispatchedMessage,
  refuseDisconnected,
} from "../_shared/dispatch.ts";
import type { Json } from "../_shared/db_types.ts";
import {
  type BridgedService,
  bridgeOf,
  isBridged,
  PERSON_IS,
} from "../_shared/bridge.ts";

/** What the connector refused: its code for it, and in how many seconds it said
 * to come back (Retry-After), when it gave them. */
class ConnectorError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "ConnectorError";
  }

  /** Whether it is the account that has to wait, and not this message alone: the
   * connector says when to come back, has too many sends or no connection, or has
   * no such route, being older than this dispatcher. Its own 404s name what is
   * unknown, a session or a person, and are for good. */
  get wait(): boolean {
    return this.retryAfter !== undefined ||
      this.status === 429 || this.status === 503 ||
      (this.status === 404 && (this.code ?? "not_found") === "not_found");
  }

  /** Whether the same request is worth another try. */
  get transient(): boolean {
    return this.status >= 500 || this.wait;
  }
}

/** An account that has to wait holds the rest of its batch back. */
function judge(error: unknown): Verdict | undefined {
  return error instanceof ConnectorError && error.wait
    ? { stop: true, retry_after: error.retryAfter }
    : undefined;
}

/**
 * Records the address the service files a person under, `named`, on the contact
 * the account wrote to another way, where the webhook's address book files
 * their answers (filedAddresses): a number as whatsapp-dispatcher does, and a
 * Telegram id as `user_id`. Somebody who has a chat under that address already
 * keeps it, and their answers go there: the address book looks for a number
 * first, and an id is not recorded.
 */
async function recordAddress(
  client: Client,
  service: BridgedService,
  { organization_id, organization_address }: MessageRow,
  address: string,
  named: string,
  external_id: string | undefined,
): Promise<void> {
  const kind = PERSON_IS[service];

  if (kind === "user_id") {
    // The message itself can be there: the bridge says it back, too.
    const { data: chat, error } = await client
      .from("messages")
      .select("id")
      .eq("organization_id", organization_id)
      .eq("organization_address", organization_address)
      .eq("service", service)
      .eq("conversation_address", named)
      .or(`external_id.is.null,external_id.neq."${external_id}"`)
      .limit(1);
    if (error || chat.length) return;
  }

  const { error } = await client
    .from("contacts_addresses")
    .upsert({
      organization_id,
      organization_address,
      service,
      address,
      extra: { [kind]: named },
    });

  if (error) {
    log.warn("Could not record a contact's address on the service", {
      organization_id,
      address,
      error: error.message,
    });
  }
}

async function dispatch(client: Client, message: MessageRow): Promise<void> {
  const { service } = message;

  if (!isBridged(service) || !bridgeOf(service).url) {
    throw new Error(`No connector configured for service '${service}'`);
  }

  const connector = bridgeOf(service);

  log.info(`Dispatching message ${message.id} to ${service} connector`, {
    message_id: message.id,
    service,
  });

  if (await refuseDisconnected(client, message)) return;

  const session = `${encodeURIComponent(message.organization_address)}@${
    encodeURIComponent(message.organization_id)
  }`;

  const postToConnector = async (
    body: Json,
    key?: string,
  ): Promise<Response> => {
    const response = await fetch(
      `${connector.url}/sessions/${session}/dispatch`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${connector.token}`,
          "Bridge-Contract": "2",
          "Content-Type": "application/json",
          ...(key && { "Idempotency-Key": key }),
        },
        body: JSON.stringify(body),
      },
    );

    if (response.ok) return response;

    const refusal: { code?: string; message?: string } | null = await response
      .json().catch(() => null);
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new ConnectorError(
      `Connector responded ${response.status}: ${
        refusal?.message ?? response.statusText
      }`,
      response.status,
      refusal?.code,
      Number.isInteger(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  };

  // Authorship decides the job: a row the account itself wrote (sender null)
  // is a send; a contact's row only ever comes here for read receipts and
  // typing indicators.
  if (message.sender_address === null) {
    try {
      // Hand the connector a signed download URL for internal media so it
      // can fetch the bytes with a plain GET.
      let media_url: string | undefined;
      if (
        message.content.type === "file" &&
        message.content.file.uri.startsWith("internal://")
      ) {
        media_url = await createSignedUrl(client, message.content.file.uri);
      }

      const response = await postToConnector({
        type: "message",
        record: {
          id: message.id,
          organization_address: message.organization_address,
          conversation_address: message.conversation_address,
          content: message.content as unknown as Json,
        },
        ...(media_url && { media_url }),
      }, message.id);

      const result = (await response.json()) as {
        external_id?: string;
        status?: string;
        conversation_address?: string;
      };

      // Before the message is, which the bridge can say back meanwhile: it
      // comes under the address recorded.
      const named = result.conversation_address;
      const written = message.conversation_address;
      if (named && written && named !== written) {
        await recordAddress(
          client,
          service,
          message,
          written,
          named,
          result.external_id,
        );
      }

      await commitDispatchedMessage({
        client,
        messageId: message.id,
        externalId: result.external_id,
        status: { [result.status || "accepted"]: new Date().toISOString() },
      });
    } catch (error) {
      // Network failures (connector down/unreachable) are transient.
      const transient = !(error instanceof ConnectorError) || error.transient;
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);

      if (transient) {
        // Record the error for user visibility but keep retryable (no
        // "failed" key); the dispatch queue tries it again.
        log.warn("Connector dispatch failed (transient, will retry)", {
          message_id: message.id,
          error: errorMessage,
        });

        await client
          .from("messages")
          .update({ status: { errors: [errorMessage] } })
          .eq("id", message.id)
          .throwOnError();

        throw error;
      }

      log.error("Connector dispatch failed (permanent)", {
        message_id: message.id,
        error: errorMessage,
      });

      await client
        .from("messages")
        .update({
          status: {
            // Terminal, so the arm bit goes with it — same reason
            // commitDispatchedMessage retracts on success.
            pending: null,
            failed: new Date().toISOString(),
            errors: [errorMessage],
          },
        })
        .eq("id", message.id)
        .throwOnError();
    }
  } else {
    // Read receipt / typing indicator, mirroring whatsapp-dispatcher's
    // recency window.
    const recent = (ts: string | undefined) =>
      !!ts && Date.now() - +new Date(ts) <= 60 * 1000;

    const status = message.status as Record<string, string | undefined>;
    if (!recent(status.read) && !recent(status.typing)) {
      return;
    }

    if (!message.external_id) {
      throw new Error(
        `Cannot send receipt for message ${message.id}: external_id is missing`,
      );
    }

    await postToConnector({
      type: "status",
      record: {
        id: message.id,
        external_id: message.external_id,
        organization_address: message.organization_address,
        conversation_address: message.conversation_address,
        status: message.status as unknown as Json,
      },
    });
  }
}

serveDispatcher({
  dispatch,
  judge,
  answered: (error) => error instanceof ConnectorError,
});
