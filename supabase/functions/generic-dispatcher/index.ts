// Generic dispatcher for connector-based services (self-hosted bridges such
// as the whatsmeow one). Where the Meta dispatchers adapt OpenBSP messages to
// the Graph API dialect, a connector adapts to OpenBSP: the message row is
// forwarded as-is and the connector translates it to its own protocol.
//
// The dispatch queue and the receipt trigger route by naming convention
// (`/{service}-dispatcher`), so each connector service is registered in
// config.toml as its own slug pointing at THIS entrypoint; the message names
// its service. Adding a connector = a config.toml block + an env case in
// connectorConfig().
//
// Contract (single endpoint on the connector, bearer-authenticated):
//
//   POST {url}/dispatch  { type: "message", record: MessageRow, media_url? }
//     → 2xx { external_id: string, status?: "accepted" | "sent",
//             conversation_address?: string }
//       Defaults to `accepted` — the connector took the message, same as
//       every other dispatcher says. A connector that can tell the two apart
//       may answer `sent` instead, and report `delivered`/`read` later
//       through the statuses batch. `conversation_address` is the address the
//       service files the person under, when the record's is written another
//       way (a Brazilian mobile with the 9 an older WhatsApp user goes
//       without): recorded on the contact, where the webhook's address book
//       files what comes from it.
//     → 4xx permanent failure (message marked failed, no retry), but
//     → 429 or 503: wait (Retry-After, in seconds, when given), holding the
//       account's other sends back; other 5xx: transient (kept pending,
//       tried again)
//
//   POST {url}/dispatch  { type: "status", record: MessageRow }
//     read receipt / typing indicator for an incoming message; response body
//     is ignored.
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

/** Per-service connector location: <SERVICE>_URL is the bridge base URL,
 * <SERVICE>_TOKEN the shared bearer used in both directions. */
function connectorConfig(
  service: string,
): { url: string; token: string } | null {
  if (service === "whatsapp-web") {
    return {
      url: Deno.env.get("WHATSAPP_WEB_URL") ?? "",
      token: Deno.env.get("WHATSAPP_WEB_TOKEN") ?? "",
    };
  }
  return null;
}

class ConnectorError extends Error {
  transient: boolean;
  status: number;
  /** Seconds the connector asked to wait (Retry-After). */
  retryAfter?: number;

  constructor(
    message: string,
    options: { transient: boolean; status: number; retryAfter?: number },
  ) {
    super(message);
    this.name = "ConnectorError";
    this.transient = options.transient;
    this.status = options.status;
    this.retryAfter = options.retryAfter;
  }
}

/** A connector's 429 or 503 holds the account's batch back. */
function judge(error: unknown): Verdict | undefined {
  if (
    error instanceof ConnectorError &&
    (error.status === 429 || error.status === 503)
  ) {
    return { stop: true, retry_after: error.retryAfter };
  }
  return undefined;
}

async function dispatch(client: Client, message: MessageRow): Promise<void> {
  const service = message.service;
  const connector = connectorConfig(service);

  if (!connector || !connector.url) {
    throw new Error(`No connector configured for service '${service}'`);
  }

  log.info(`Dispatching message ${message.id} to ${service} connector`, {
    message_id: message.id,
    service,
  });

  if (await refuseDisconnected(client, message)) return;

  const postToConnector = async (body: Json): Promise<Response> => {
    return await fetch(`${connector.url}/dispatch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${connector.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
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
        record: message as unknown as Json,
        ...(media_url && { media_url }),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        const retryAfter = Number(response.headers.get("retry-after"));
        throw new ConnectorError(
          `Connector responded ${response.status}: ${body}`,
          {
            transient: response.status >= 500 || response.status === 429,
            status: response.status,
            ...(Number.isInteger(retryAfter) && retryAfter > 0 &&
              { retryAfter }),
          },
        );
      }

      const result = (await response.json()) as {
        external_id?: string;
        status?: string;
        conversation_address?: string;
      };

      await commitDispatchedMessage({
        client,
        messageId: message.id,
        externalId: result.external_id,
        status: { [result.status || "accepted"]: new Date().toISOString() },
      });

      // The address the service files the person under, where the record's
      // is written another way: recorded on the contact, where the webhook's
      // addressBook files their answers, as whatsapp-dispatcher does.
      const named = result.conversation_address;
      const written = message.conversation_address;
      if (named && written && named !== written) {
        const { error } = await client
          .from("contacts_addresses")
          .upsert({
            organization_id: message.organization_id,
            organization_address: message.organization_address,
            service: message.service,
            address: written,
            extra: { phone_number: named },
          });

        if (error) {
          log.warn("Could not record a contact's address on the service", {
            organization_id: message.organization_id,
            address: message.conversation_address,
            error: error.message,
          });
        }
      }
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

    const response = await postToConnector({
      type: "status",
      record: message as unknown as Json,
    });

    if (!response.ok) {
      throw new ConnectorError(
        `Connector responded ${response.status} to status forward`,
        {
          transient: response.status >= 500 || response.status === 429,
          status: response.status,
        },
      );
    }
  }
}

serveDispatcher({
  dispatch,
  judge,
  answered: (error) => error instanceof ConnectorError,
});
