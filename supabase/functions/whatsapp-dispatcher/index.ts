import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import {
  type Client,
  serveDispatcher,
  type Verdict,
} from "../_shared/dispatch_queue.ts";
import {
  type EndpointMessage,
  type EndpointMessageResponse,
  type EndpointStatus,
  type EndpointStatusResponse,
  type IncomingStatus,
  type MessageRow,
  type OutgoingMessage,
} from "../_shared/supabase.ts";
import { downloadFromStorage } from "../_shared/media.ts";
import { commitDispatchedMessage, refuseSend } from "../_shared/dispatch.ts";
import { Json } from "../_shared/db_types.ts";
import type { OrganizationAddressIssue } from "../_shared/types/extra_types.ts";
import type { InteractiveMediaRef } from "../_shared/types/whatsapp_endpoint_types.ts";
import { markdownToWhatsApp } from "../_shared/markdown.ts";
import { syncTemplates } from "../_shared/whatsapp_templates.ts";
import { clearDeadToken } from "../_shared/connections.ts";

const API_VERSION = "v24.0";
const DEFAULT_ACCESS_TOKEN = Deno.env.get("META_SYSTEM_USER_ACCESS_TOKEN") ||
  "";

// Template messages are checked and rendered at insert from the organization's
// copy of the account's templates (public.render_whatsapp_template), and an
// account with no copy sends them as written. The first template it sends
// copies them: the next ones are checked. Asked at most every few minutes per
// account and isolate, so a campaign does not list them once per message.
const TEMPLATES_CHECKED = new Map<string, number>();
const TEMPLATES_COOLDOWN_MS = 5 * 60 * 1000;

async function copyTemplatesIfMissing(
  client: SupabaseClient,
  organization_id: string,
  waba_id: string | null,
  access_token: string | null,
) {
  if (!waba_id || !access_token) return;

  const key = `${organization_id} ${waba_id}`;
  if (Date.now() - (TEMPLATES_CHECKED.get(key) ?? 0) < TEMPLATES_COOLDOWN_MS) {
    return;
  }
  TEMPLATES_CHECKED.set(key, Date.now());

  const { count } = await client
    .from("whatsapp_templates")
    .select("*", { count: "exact", head: true })
    .eq("organization_id", organization_id)
    .eq("waba_id", waba_id)
    .throwOnError();
  if (count) return;

  log.info("Copying the account's WhatsApp templates", {
    organization_id,
    waba_id,
  });
  await syncTemplates(client, organization_id, waba_id, access_token);
}

// A business-scoped user ID (BSUID) is the user's ISO 3166 alpha-2 country code,
// a period, then alphanumerics (e.g. US.13491208655302741918; parent BSUIDs add
// an ENT segment: US.ENT.118...). A phone number is bare digits, so the leading
// "<CC>." reliably distinguishes a BSUID from a phone number.
function isBsuid(address: string): boolean {
  const BSUID_PATTERN = /^[A-Z]{2}\.[A-Za-z0-9.]+$/;

  return BSUID_PATTERN.test(address);
}

class WhatsAppError extends Error {
  constructor(
    message: string,
    options?: { cause?: { headers: unknown; body: unknown } },
  ) {
    super(message, options);
    this.name = "WhatsAppError";
  }
}

/**
 * WhatsApp Cloud API error codes that are transient and should be retried.
 * All other codes are treated as permanent and mark the message as failed.
 *
 * Source: https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/
 *
 * Transient:
 *   1      API Unknown — "possible server error"
 *   2      API Service — downtime/overloaded (503)
 *   4      API Too Many Calls — app rate limit
 *   80007  Rate limit issues — WABA rate limit
 *   130429 Rate limit hit — throughput limit
 *   131000 Something went wrong — unknown error (500)
 *   131016 Service unavailable — temporary (500)
 *   131048 Spam rate limit hit — too many blocked
 *   131056 Pair rate limit hit — too many to same recipient
 *   131057 Account in maintenance mode (500)
 *   131064 Template classification limit — auto-lifted
 *   133004 Server Temporarily Unavailable (503)
 *
 * Permanent (everything else), including:
 *   0, 3, 10, 190, 200-299 — auth/permission
 *   33, 100, 131008, 131009 — invalid parameters
 *   131021, 131026, 131037, 131042, 131047 — undeliverable
 *   131049, 131050 — Meta chose not to deliver / user opted out
 *   131051, 131052, 131053 — media errors
 *   131062 — BSUID recipient not supported for this message (e.g. one-tap/
 *           zero-tap/copy-code auth templates require a phone number); never
 *           retry — a BSUID-only contact has no phone to fall back to
 *   132xxx — template errors
 *   368, 130497, 131031 — policy/integrity
 */
const RETRYABLE_META_CODES = new Set([
  1,
  2,
  4,
  80007,
  130429,
  131000,
  131016,
  131048,
  131056,
  131057,
  131064,
  133004,
]);

/** Uploads media to WA servers
 *
 * Allowed MIME types:
 *
 * Audio: up to 16 MB
 * - audio/aac
 * - audio/mp4
 * - audio/mpeg
 * - audio/amr
 * - audio/ogg
 * - audio/opus
 *
 * Documents: up to 100 MB
 * - application/vnd.ms-powerpoint
 * - application/msword
 * - application/vnd.openxmlformats-officedocument.wordprocessingml.document
 * - application/vnd.openxmlformats-officedocument.presentationml.presentation
 * - application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
 * - application/pdf
 * - application/vnd.ms-excel
 * - text/plain
 *
 * Images: up to 5 MB
 * - image/jpeg
 * - image/png
 *
 * Sticker: animated 500 KB / static 100 KB
 * - image/webp
 *
 * Video: up to 16 MB
 * - video/mp4
 * - video/3gpp
 */

// WhatsApp Cloud API file size limits per media type
const WHATSAPP_MAX_FILE_SIZE: Record<string, number> = {
  audio: 16 * 1000 * 1000, // 16 MB
  document: 100 * 1000 * 1000, // 100 MB
  image: 5 * 1000 * 1000, // 5 MB
  sticker: 500 * 1000, // 500 KB (animated), 100 KB static
  video: 16 * 1000 * 1000, // 16 MB
};

function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000 * 1000) return `${(bytes / 1000).toFixed(0)} KB`;
  return `${(bytes / (1000 * 1000)).toFixed(1)} MB`;
}
/**
 * Checks if a URI uses an external protocol (http/https)
 */
function isExternalUri(uri: string): boolean {
  return uri.startsWith("http://") || uri.startsWith("https://");
}

/**
 * Uploads a stored file (internal://) to WhatsApp, held to the size limit of
 * what it is sent as: the media id a message names it by. Its type is the
 * stored file's own when the message doesn't say.
 */
async function uploadToWhatsApp({
  client,
  uri,
  kind,
  mime_type,
  access_token,
  phone_number_id,
}: {
  client: SupabaseClient;
  uri: string;
  kind: string;
  mime_type?: string;
  access_token: string;
  phone_number_id: string;
}): Promise<string> {
  let file = await downloadFromStorage(client, uri);

  // Validate file size against WhatsApp limits before uploading
  const maxSize = WHATSAPP_MAX_FILE_SIZE[kind];

  if (maxSize && file.size > maxSize) {
    log.warn("File exceeds WhatsApp size limit", {
      kind,
      size: file.size,
      limit: maxSize,
    });
    throw new WhatsAppError(
      `File too large for WhatsApp: ${formatSize(file.size)} (limit: ${
        formatSize(maxSize)
      } for ${kind})`,
    );
  }

  let type = mime_type || file.type;

  // make WA accept text/csv
  if (type.startsWith("text/")) {
    type = "text/plain";
    file = new Blob([file], { type: "text/plain" });
  }

  const formData = new FormData();
  formData.append("file", file);
  formData.append("type", type);
  formData.append("messaging_product", "whatsapp");

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}/media`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${access_token}` },
      body: formData,
    },
  );

  if (!response.ok) {
    throw new WhatsAppError("Could not upload media item to WhatsApp servers", {
      cause: await response.json().catch(() => ({})),
    });
  }

  const mediaMetadata = (await response.json()) as { id: string };

  return mediaMetadata.id;
}

/** The file a header shows, an interactive message's or a template's. */
function headerMedia(header: { type: string }) {
  switch (header.type) {
    case "image":
    case "video":
    case "document":
      return (header as Record<string, unknown>)[header.type] as
        | InteractiveMediaRef
        | undefined;
  }
}

/**
 * Uploads what a message sends from storage: a file, or the one in the header
 * of an interactive message, a template or a template's card, which then name
 * it by its media id. An external URL (http/https) is sent as a `link`
 * instead, untouched.
 */
async function uploadMediaItem({
  message,
  access_token,
  client,
}: {
  message: MessageRow;
  access_token: string;
  client: SupabaseClient;
}): Promise<MessageRow> {
  const content = message.content as OutgoingMessage;
  const phone_number_id = message.organization_address;

  if (content.type === "file") {
    if (!isExternalUri(content.file.uri)) {
      content.file.uri = await uploadToWhatsApp({
        client,
        uri: content.file.uri,
        kind: content.kind,
        mime_type: content.file.mime_type,
        access_token,
        phone_number_id,
      });
    }
    return message;
  }

  const headers: { type: string }[] = [];

  if (content.type === "data" && content.kind === "interactive") {
    if ("header" in content.data && content.data.header) {
      headers.push(content.data.header);
    }
  } else if (content.type === "data" && content.kind === "template") {
    const components = (content.data.components ?? []).flatMap((component) =>
      component.type === "carousel"
        ? component.cards.flatMap((card) => card.components ?? [])
        : component
    );

    for (const component of components) {
      if (component.type === "header") {
        headers.push(...(component.parameters ?? []));
      }
    }
  }

  for (const header of headers) {
    const media = headerMedia(header);

    if (media && "link" in media && !isExternalUri(media.link)) {
      // A document keeps its filename.
      const { link: uri, ...rest } = media;
      const id = await uploadToWhatsApp({
        client,
        uri,
        kind: header.type,
        access_token,
        phone_number_id,
      });
      Object.assign(header, { [header.type]: { ...rest, id } });
    }
  }

  return message;
}

function outgoingMessageToEndpointMessage({
  content,
  to,
  recipient,
}: {
  content: OutgoingMessage;
  to?: string;
  recipient?: string;
}): EndpointMessage {
  const baseMessage = {
    messaging_product: "whatsapp" as const,
    recipient_type: "individual" as const,
    // Send both identifiers; whichever is undefined is dropped by JSON.stringify.
    // If both are present, WhatsApp uses `to` (the phone number) and ignores
    // `recipient` (the BSUID).
    to,
    recipient,
    ...(content.kind !== "reaction" && // From the docs: You cannot send a reaction message as a contextual reply.
        content.re_message_id &&
        !content.forwarded
      ? { context: { message_id: content.re_message_id } }
      : {}),
  };

  switch (content.kind) {
    case "text": {
      return {
        ...baseMessage,
        type: "text",
        text: {
          body: markdownToWhatsApp(content.text),
        },
      };
    }
    case "reaction": {
      // Reactions are data-only: {action, unicode}. Meta's wire form is the
      // Unicode emoji; empty removes.
      const data = (content as {
        data?: { action?: "added" | "removed"; unicode?: string };
      }).data;

      return {
        ...baseMessage,
        type: "reaction",
        reaction: {
          emoji: data?.action === "removed" ? "" : data?.unicode ?? "",
          message_id: content.re_message_id!,
        },
      };
    }
    case "audio": {
      const mediaRef = isExternalUri(content.file.uri)
        ? { link: content.file.uri }
        : { id: content.file.uri };
      return {
        ...baseMessage,
        type: "audio",
        audio: mediaRef,
      };
    }
    case "image": {
      const mediaRef = isExternalUri(content.file.uri)
        ? {
          link: content.file.uri,
          caption: content.text ? markdownToWhatsApp(content.text) : undefined,
        }
        : {
          id: content.file.uri,
          caption: content.text ? markdownToWhatsApp(content.text) : undefined,
        };
      return {
        ...baseMessage,
        type: "image",
        image: mediaRef,
      };
    }
    case "video": {
      const mediaRef = isExternalUri(content.file.uri)
        ? {
          link: content.file.uri,
          caption: content.text ? markdownToWhatsApp(content.text) : undefined,
        }
        : {
          id: content.file.uri,
          caption: content.text ? markdownToWhatsApp(content.text) : undefined,
        };
      return {
        ...baseMessage,
        type: "video",
        video: mediaRef,
      };
    }
    case "sticker": {
      const mediaRef = isExternalUri(content.file.uri)
        ? { link: content.file.uri }
        : { id: content.file.uri };
      return {
        ...baseMessage,
        type: "sticker",
        sticker: mediaRef,
      };
    }
    case "document": {
      const mediaRef = isExternalUri(content.file.uri)
        ? {
          link: content.file.uri,
          caption: content.text ? markdownToWhatsApp(content.text) : undefined,
          filename: content.file.name,
        }
        : {
          id: content.file.uri,
          caption: content.text ? markdownToWhatsApp(content.text) : undefined,
          filename: content.file.name,
        };
      return {
        ...baseMessage,
        type: "document",
        document: mediaRef,
      };
    }
    case "contacts": {
      return {
        ...baseMessage,
        type: "contacts",
        contacts: content.data,
      };
    }
    case "location": {
      return {
        ...baseMessage,
        type: "location",
        location: content.data,
      };
    }
    case "template": {
      return {
        ...baseMessage,
        type: "template",
        template: content.data,
      };
    }
    case "interactive": {
      // As Meta receives it (see OutgoingInteractivePart), the body's
      // markdown in WhatsApp's formatting, as a text's is.
      const interactive = content.data;

      return {
        ...baseMessage,
        type: "interactive",
        interactive: interactive.body
          ? {
            ...interactive,
            body: {
              ...interactive.body,
              text: markdownToWhatsApp(interactive.body.text),
            },
          }
          : interactive,
      };
    }
    default: {
      throw new Error(
        `Cannot convert outgoing message of type ${content.type} and kind ${content.kind}`,
      );
    }
  }
}

// Overload signatures
async function postPayloadToWhatsAppEndpoint(params: {
  payload: EndpointMessage;
  phone_number_id: string;
  access_token: string;
}): Promise<EndpointMessageResponse>;
async function postPayloadToWhatsAppEndpoint(params: {
  payload: EndpointStatus;
  phone_number_id: string;
  access_token: string;
}): Promise<EndpointStatusResponse>;

async function postPayloadToWhatsAppEndpoint({
  payload,
  phone_number_id,
  access_token,
}: {
  payload: EndpointMessage | EndpointStatus;
  phone_number_id: string;
  access_token: string;
}): Promise<EndpointMessageResponse | EndpointStatusResponse> {
  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${phone_number_id}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    throw new WhatsAppError("Could not post payload to WhatsApp servers", {
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json();
}

async function dispatch(
  client: Client,
  message: MessageRow,
): Promise<void> {
  log.info(`Dispatching message ${message.id}`, message);

  // The recipient is the conversation's peer. WhatsApp Cloud only has direct
  // chats, so conversation_address is the contact.
  if (!message.conversation_address) {
    throw new Error(
      `Cannot dispatch message with id ${message.id} because conversation_address is missing`,
    );
  }

  if (await refuseSend(client, message)) return;

  const { data: account } = await client
    .from("organizations_addresses")
    .select(
      "access_token:decrypted_vault->>access_token, extra->>waba_id, issue",
    )
    .eq("organization_id", message.organization_id)
    .eq("address", message.organization_address)
    .single()
    .throwOnError();

  const access_token = account.access_token || DEFAULT_ACCESS_TOKEN;

  /** Updates the account while it's connected: one a member disconnected is theirs. */
  const updateAccount = (fields: {
    status?: string;
    issue: OrganizationAddressIssue | null;
  }) =>
    client
      .from("organizations_addresses")
      .update(fields)
      .eq("organization_id", message.organization_id)
      .eq("service", "whatsapp")
      .eq("address", message.organization_address)
      .eq("status", "connected")
      .throwOnError();

  let to: string | undefined;
  let recipient: string | undefined;

  // Resolve the recipient identifiers. The address is either a BSUID or a
  // phone number; the stored contact may also carry a phone in extra.
  // TODO: deprecate when phone numbers are not used anymore as contact addresses
  if (isBsuid(message.conversation_address)) {
    const { data: contactAddress } = await client
      .from("contacts_addresses")
      .select("phone_number:extra->>phone_number, bsuid:extra->>bsuid")
      .eq("organization_id", message.organization_id)
      .eq("organization_address", message.organization_address)
      .eq("service", "whatsapp")
      .eq("address", message.conversation_address)
      .single()
      .throwOnError();

    // A user_id_update records the contact's new BSUID beside the old one
    // their address keeps.
    to = contactAddress.phone_number;
    recipient = contactAddress.bsuid ?? message.conversation_address;
  } else {
    to = message.conversation_address;
  }

  // Authorship decides the job: a row the account itself wrote (sender null)
  // is a send; a contact's row only ever comes here for read receipts and
  // typing indicators.
  if (message.sender_address === null) {
    if ((message.content as OutgoingMessage).kind === "template") {
      // Beside the send, not before it. waitUntil exists on the deployed edge
      // runtime; local tooling waits.
      const copy = copyTemplatesIfMissing(
        client,
        message.organization_id,
        account.waba_id,
        account.access_token,
      ).catch((error) =>
        log.warn("Could not copy the WhatsApp templates", {
          organization_id: message.organization_id,
          error: error instanceof Error ? error.message : error,
        })
      );
      const runtime = globalThis as unknown as {
        EdgeRuntime?: { waitUntil(p: Promise<unknown>): void };
      };
      if (runtime.EdgeRuntime?.waitUntil) runtime.EdgeRuntime.waitUntil(copy);
      else await copy;
    }

    try {
      const patchedMessage = await uploadMediaItem({
        message,
        access_token,
        client,
      });

      const payload = await outgoingMessageToEndpointMessage({
        content: patchedMessage.content as OutgoingMessage,
        to,
        recipient,
      });

      const response = await postPayloadToWhatsAppEndpoint({
        payload,
        phone_number_id: message.organization_address,
        access_token,
      });

      await commitDispatchedMessage({
        client,
        messageId: message.id,
        externalId: response.messages[0].id,
        status: {
          [response.messages[0].message_status || "accepted"]: new Date()
            .toISOString(),
        },
      });

      // WhatsApp's ID for a number the account typed another way (a
      // Brazilian mobile with the 9 its older users go without): recorded on
      // the contact, where whatsapp-webhook's addressBook files their answers
      // and statuses.
      const named = response.contacts?.[0]?.wa_id;
      if (to && named && named !== to && to === message.conversation_address) {
        const { error } = await client
          .from("contacts_addresses")
          .upsert({
            organization_id: message.organization_id,
            organization_address: message.organization_address,
            service: "whatsapp",
            address: message.conversation_address,
            extra: { phone_number: named },
          });

        if (error) {
          log.warn("Could not record a contact's WhatsApp ID", {
            organization_id: message.organization_id,
            address: message.conversation_address,
            error: error.message,
          });
        }
      }

      // A send that went through on the account's own token: its dead token
      // is over. A lock isn't, yet: Meta takes a locked account's messages
      // and refuses them in their statuses, so the lock is over at a
      // message's `sent` status (whatsapp-webhook/refusals.ts).
      const issue = account.issue as OrganizationAddressIssue | null;
      if (issue?.reason === "expired" && account.access_token) {
        await clearDeadToken(
          client,
          message.organization_id,
          "whatsapp",
          message.organization_address,
        );
      }
    } catch (error) {
      const isWhatsAppError = error instanceof WhatsAppError;
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);
      const metaError = isWhatsAppError
        ? (error.cause as
          | { error?: { code?: number; error_subcode?: number } }
          | undefined)?.error
        : undefined;
      const metaCode = metaError?.code;
      const isRetryable = metaCode != null &&
        RETRYABLE_META_CODES.has(metaCode);
      // Meta's own words, or ours when it wasn't asked (a file too large).
      const errorDetail = (isWhatsAppError && error.cause as Json) ||
        errorMessage;

      if (isRetryable) {
        // Transient: record the error for user visibility but keep retryable (no "failed" key).
        // The merge_update trigger overwrites the errors array on each retry.
        log.warn("Dispatch failed (transient, will retry)", {
          message_id: message.id,
          code: metaCode,
          error: errorMessage,
        });

        await client
          .from("messages")
          .update({ status: { errors: [errorDetail] } })
          .eq("id", message.id)
          .throwOnError();

        // Rethrow: the dispatch queue tries it again.
        throw error;
      }

      // Permanent: mark as failed to stop retries.
      log.error("Dispatch failed (permanent)", {
        message_id: message.id,
        code: metaCode,
        error: errorMessage,
      });

      // What the error says about the account, beyond this message:
      //   190     its own token is dead (revoked, or its grant was), and it
      //           needs signing up again. Not for the fallback token, which
      //           is ours and no account's to fix.
      //   131031  Meta locked it: a policy violation, or a two-step
      //           verification PIN that doesn't match.
      //   100/33  its number doesn't exist: deleted, or, on the fallback
      //           token, no longer shared with us.
      // The first two keep it connected, as webhooks keep arriving. A lock
      // keeps its place under the connections cap; a dead token gives it back
      // until the account is reconnected.
      if (metaCode === 190 && account.access_token) {
        await updateAccount({ issue: { reason: "expired" } });
      } else if (metaCode === 131031) {
        await updateAccount({ issue: { reason: "locked" } });
      } else if (metaCode === 100 && metaError?.error_subcode === 33) {
        await updateAccount({
          status: "disconnected",
          issue: { reason: account.access_token ? "deleted" : "removed" },
        });
      }

      await client
        .from("messages")
        .update({
          status: {
            // Terminal, so the arm bit goes with it — same reason
            // commitDispatchedMessage retracts on success.
            pending: null,
            failed: new Date().toISOString(),
            errors: [errorDetail],
          },
        })
        .eq("id", message.id)
        .throwOnError();
    }
  } else {
    // A contact's row: the only statuses that dispatch back are ours to give.
    const status = message.status as IncomingStatus;

    let readReceipt = false;
    let typingIndicator = false;

    // Incoming direct-chat reads are scalar; a map (per-member team-chat
    // reads) is not a receipt owed to this service's peer.
    if (
      typeof status.read === "string" &&
      Date.now() - +new Date(status.read) <= 60 * 1000
    ) {
      readReceipt = true;
    }

    if (
      status.typing &&
      Date.now() - +new Date(status.typing) <= 60 * 1000
    ) {
      typingIndicator = true;
    }

    log.info(
      `read receipt: ${readReceipt}, typing indicator: ${typingIndicator}`,
    );

    if (!readReceipt && !typingIndicator) {
      return;
    }

    if (!message.external_id) {
      throw new Error(
        `Cannot mark message with id ${message.id} as read because its external_id is missing.`,
      );
    }

    const payload: EndpointStatus = {
      messaging_product: "whatsapp",
      status: "read",
      message_id: message.external_id,
      ...(typingIndicator && {
        typing_indicator: {
          type: "text",
        },
      }),
    };

    await postPayloadToWhatsAppEndpoint({
      payload,
      phone_number_id: message.organization_address,
      access_token,
    });
  }
}

/**
 * WhatsApp's codes for waiting, in an error a send threw: the account's
 * throughput or availability stops its batch (2 overloaded, 4 app rate
 * limit, 80007 WABA rate limit, 130429 throughput, 131048 spam rate limit,
 * 131057 maintenance, 133004 unavailable); 131056, too many messages to one
 * recipient, holds that conversation a minute.
 */
const STOP_META_CODES = new Set([
  2,
  4,
  80007,
  130429,
  131048,
  131057,
  133004,
]);

function judge(error: unknown): Verdict | undefined {
  if (!(error instanceof WhatsAppError)) return undefined;
  const code = (error.cause as { error?: { code?: number } } | undefined)
    ?.error?.code;
  if (code === 131056) return { retry_after: 60 };
  if (code != null && STOP_META_CODES.has(code)) return { stop: true };
  return undefined;
}

serveDispatcher({
  dispatch,
  judge,
  answered: (error) => error instanceof WhatsAppError,
});
