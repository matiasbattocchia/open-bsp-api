import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { timingSafeEqual } from "../_shared/crypto.ts";
import {
  type ContactAddressInsert,
  createUnsecureClient,
  type Database,
  type EditedMessage,
  type IncomingMessage,
  type MessageInsert,
  type MetaWebhookPayload,
  type OrganizationAddressRow,
  type OutgoingMessage,
  type WebhookEchoMessage,
  type WebhookError,
  type WebhookHistoryMessage,
  type WebhookIncomingMessage,
  type WhatsAppOrganizationAddressExtra,
} from "../_shared/supabase.ts";
import {
  fetchMedia,
  logUnstored,
  MAX_STORAGE_UPLOAD_SIZE,
  retrying,
  uploadToStorage,
  withoutMedia,
} from "../_shared/media.ts";
import { whatsappToMarkdown } from "../_shared/markdown.ts";
import { handleAccountUpdate } from "./account_update.ts";
import { rescheduleHeldBack } from "./reschedule.ts";
import { addressBook, identitiesOf } from "./addresses.ts";
import { noteRefusals, recordRefusals, type Refusals } from "./refusals.ts";
import { syncWabaTemplates } from "../_shared/whatsapp_templates.ts";
import {
  type MarketingPreference,
  recordAccountAlert,
  recordAccountReview,
  recordBusinessCapability,
  recordMarketingPreference,
  recordPhoneNumberName,
  recordPhoneNumberQuality,
  recordSecurity,
  recordTemplateQuality,
  recordTemplateStatus,
} from "./standing.ts";

const API_VERSION = "v24.0";
const VERIFY_TOKEN = Deno.env.get("WHATSAPP_VERIFY_TOKEN");
const APP_ID = Deno.env.get("META_APP_ID");
const APP_SECRET = Deno.env.get("META_APP_SECRET");
const DEFAULT_ACCESS_TOKEN = Deno.env.get("META_SYSTEM_USER_ACCESS_TOKEN") ||
  "";

/**
 * Queries the database for organization addresses and returns a map.
 * Fetches first active address per address value (ordered by created_at desc).
 */
async function buildOrgAddressMap(
  client: SupabaseClient<Database>,
  addresses: string[],
): Promise<Map<string, OrganizationAddressRow>> {
  const { data } = await client
    .from("organizations_addresses")
    .select("*, decrypted_vault")
    .in("address", addresses)
    .eq("status", "connected")
    .eq("service", "whatsapp")
    .order("created_at", { ascending: false })
    .throwOnError();

  // Build map, keeping only the first (most recent) address per address value
  const map = new Map<string, OrganizationAddressRow>();

  for (const row of data) {
    // Narrow the discriminated union — SELECT filtered to "whatsapp".
    //if (row.service !== "whatsapp") continue;
    if (!map.has(row.address)) {
      map.set(row.address, row);
    }
  }

  return map;
}

/**
 * Collects all unique organization addresses from a webhook payload.
 */
function collectOrgAddresses(payload: MetaWebhookPayload): Array<string> {
  const addresses = new Set<string>();

  for (const entry of payload.entry) {
    for (const { value } of entry.changes) {
      if ("metadata" in value && value.metadata?.phone_number_id) {
        addresses.add(value.metadata.phone_number_id);
      }
    }
  }

  return Array.from(addresses);
}

// Concurrent batches lock the same rows: a history import arrives as parallel
// chunks, and a message for a new contact creates its conversation from the
// insert trigger. Taken in key order, one batch waits for the other instead of
// the two deadlocking.
function byKey<T>(key: (row: T) => string) {
  return (a: T, b: T) => {
    const [ka, kb] = [key(a), key(b)];
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  };
}

const byMessageKey = byKey<MessageInsert>((m) =>
  `${m.organization_id}|${m.organization_address}|${
    m.conversation_address ?? ""
  }|${m.external_id ?? ""}`
);

/**
 * Two merge patches as one, the later over the earlier: an object merges key
 * by key, anything else (a null that removes, an array) replaces. Writing the
 * result once does what writing the two in turn would.
 */
function composePatches(earlier: unknown, later: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  if (!isObject(earlier) || !isObject(later)) {
    return later === undefined ? earlier : later;
  }

  const out: Record<string, unknown> = { ...earlier };
  for (const [key, value] of Object.entries(later)) {
    out[key] = key in out ? composePatches(out[key], value) : value;
  }
  return out;
}

/**
 * The rows for one message, as one. A webhook can name a message twice (a
 * history import repeats some), and ON CONFLICT cannot touch a row twice in
 * one statement. They merge as the database merges a row written again:
 * content and status merge-patched, any other field the later row's.
 */
function mergeRepeats(rows: MessageInsert[]): MessageInsert[] {
  const at = new Map<string, number>();
  const out: MessageInsert[] = [];

  for (const row of rows) {
    const key = row.external_id && `${row.organization_id}|${row.external_id}`;
    const i = key ? at.get(key) : undefined;

    if (i === undefined) {
      if (key) at.set(key, out.length);
      out.push(row);
      continue;
    }

    const earlier = out[i];
    out[i] = {
      ...earlier,
      ...row,
      content: composePatches(earlier.content, row.content),
      status: composePatches(earlier.status, row.status),
    } as MessageInsert;
  }

  return out;
}

Deno.serve(async (request) => {
  switch (request.method) {
    case "GET":
      return verifyToken(request);
    case "POST":
      return await processMessage(request);
  }

  return new Response("Method not implemented", { status: 501 });
});

function verifyToken(request: Request): Response {
  if (!VERIFY_TOKEN) {
    log.warn("WHATSAPP_VERIFY_TOKEN environment variable not set");
  }

  const params = new URL(request.url).searchParams;

  if (
    params.get("hub.mode") === "subscribe" &&
    params.get("hub.verify_token") === VERIFY_TOKEN
  ) {
    return new Response(params.get("hub.challenge"));
  }

  return new Response("Verification failed, tokens do not match", {
    status: 403,
  });
}

/**
 * Validates the WhatsApp webhook signature to ensure the request comes from Meta
 * @param request The incoming request
 * @param body The raw body of the request
 * @returns Promise<boolean> true if signature is valid, false otherwise
 */
async function validateWebhookSignature(
  request: Request,
  body: string,
): Promise<boolean> {
  if (!APP_ID || !APP_SECRET) {
    log.warn("META_APP_ID or META_APP_SECRET environment variable not set");
    return false;
  }

  const ids = APP_ID.split("|");
  const secrets = APP_SECRET.split("|");

  if (ids.length !== secrets.length) {
    log.warn(
      "META_APP_ID and META_APP_SECRET environment variables must have the same number of elements, separated by '|'",
    );
    return false;
  }

  let idIndex = 0;

  const url = new URL(request.url);
  const appId = url.searchParams.get("app_id");

  if (appId) {
    idIndex = ids.indexOf(appId);

    if (idIndex === -1) {
      log.warn(
        `Could not find app_id '${appId}' in META_APP_ID environment variable`,
      );
      return false;
    }
  }

  const signature = request.headers.get("X-Hub-Signature-256");

  if (!signature) {
    log.warn("Missing X-Hub-Signature-256 header");
    return false;
  }

  const signatureValue = signature.replace("sha256=", "");

  try {
    // Create HMAC-SHA256 signature
    const encoder = new TextEncoder();
    const key = encoder.encode(secrets[idIndex]);
    const data = encoder.encode(body);

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      key,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const signature = await crypto.subtle.sign("HMAC", cryptoKey, data);
    const expectedSignature = Array.from(new Uint8Array(signature))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const isValid = timingSafeEqual(signatureValue, expectedSignature);

    // Never log the expected signature: it is a valid signature for this
    // body, and anyone reading the logs could replay the request with it.
    if (!isValid) {
      log.warn("Invalid webhook signature", { received: signatureValue });
    }

    return isValid;
  } catch (error) {
    log.error(
      "Error validating webhook signature",
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

async function downloadMediaItem({
  organization_id,
  access_token,
  message,
  client,
}: {
  organization_id: string;
  access_token: string;
  message: MessageInsert;
  client: SupabaseClient;
}): Promise<MessageInsert> {
  if (message.content.type !== "file") {
    return message;
  }

  const media_id = message.content.file.uri;
  const filename = message.content.file.name;

  // Fetch part 1: Get the download url using the media id
  const response = await retrying(() =>
    fetch(`https://graph.facebook.com/${API_VERSION}/${media_id}`, {
      headers: { Authorization: `Bearer ${access_token}` },
    })
  );

  if (!response.ok) {
    throw Error("Could not download media item from WhatsApp servers", {
      cause: await response.json().catch(() => ({})),
    });
  }

  const mediaMetadata = (await response.json()) as {
    messaging_product: "whatsapp";
    url: string;
    mime_type: string;
    sha256: string;
    file_size: number;
    id: string;
  };

  log.info("Downloading media", {
    media_id,
    file_size: mediaMetadata.file_size,
    mime_type: mediaMetadata.mime_type,
  });

  message.content.file.size = mediaMetadata.file_size;

  // Check storage upload size limit before downloading
  if (mediaMetadata.file_size > MAX_STORAGE_UPLOAD_SIZE) {
    const sizeMB = (mediaMetadata.file_size / (1000 * 1000)).toFixed(1);
    const limitMB = (MAX_STORAGE_UPLOAD_SIZE / (1000 * 1000)).toFixed(0);

    log.warn("Media file exceeds storage upload limit", {
      media_id,
      file_size: mediaMetadata.file_size,
      limit: MAX_STORAGE_UPLOAD_SIZE,
    });

    return withoutMedia(
      message,
      `File too large: ${sizeMB} MB (limit: ${limitMB} MB)`,
    );
  }

  // Fetch part 2: Get the file using the download url
  const file = await fetchMedia(mediaMetadata.url, access_token);

  // Store the file
  const uri = await uploadToStorage(
    client,
    organization_id,
    "attachments",
    file,
    filename,
  );

  message.content.file.uri = uri; // Overwrite WA media id with the internal uri

  return message;
}

function webhookMessageToIncomingMessage(
  message: WebhookIncomingMessage | WebhookEchoMessage | WebhookHistoryMessage,
): IncomingMessage | undefined {
  let re_message_id: string | undefined;
  let forwarded: boolean | undefined;

  // Handle context information for incoming messages
  if ("context" in message && message.context) {
    if (message.context.id) {
      re_message_id = message.context.id;
    }
    if (message.context.forwarded || message.context.frequently_forwarded) {
      forwarded = true;
    }
  }

  // Handle reactions - they reference a message differently
  if (message.type === "reaction") {
    re_message_id = message.reaction.message_id;
  }

  const baseMessage = {
    version: "1" as const,
    ...(re_message_id && { re_message_id }),
    ...(forwarded && { forwarded }),
    ...("referral" in message && { referral: message.referral }),
    ...("context" in message && message.context?.referred_product &&
      { referred_product: message.context.referred_product }),
  };

  switch (message.type) {
    case "text": {
      return {
        ...baseMessage,
        type: "text",
        kind: "text",
        text: whatsappToMarkdown(message.text.body),
      };
    }

    case "reaction": {
      // Cross-service reaction shape (see ReactionPart), data-only;
      // removals carry no emoji on WhatsApp (single reaction per user),
      // hence no name/unicode then.
      const emoji = message.reaction.emoji;
      return {
        ...baseMessage,
        type: "data",
        kind: "reaction",
        data: emoji
          ? { action: "added", name: emoji, unicode: emoji }
          : { action: "removed" },
      };
    }

    case "audio": {
      return {
        ...baseMessage,
        type: "file",
        kind: "audio",
        file: {
          mime_type: message.audio.mime_type,
          uri: message.audio.id, // Will be replaced with internal URI after download
          size: 0, // Will be updated after download
        },
      };
    }

    case "image": {
      return {
        ...baseMessage,
        type: "file",
        kind: "image",
        file: {
          mime_type: message.image.mime_type,
          uri: message.image.id, // Will be replaced with internal URI after download
          size: 0, // Will be updated after download
        },
        ...(message.image.caption &&
          { text: whatsappToMarkdown(message.image.caption) }),
      };
    }

    case "video": {
      return {
        ...baseMessage,
        type: "file",
        kind: "video",
        file: {
          mime_type: message.video.mime_type,
          uri: message.video.id, // Will be replaced with internal URI after download
          name: message.video.filename,
          size: 0, // Will be updated after download
        },
        ...(message.video.caption &&
          { text: whatsappToMarkdown(message.video.caption) }),
      };
    }

    case "document": {
      return {
        ...baseMessage,
        type: "file",
        kind: "document",
        file: {
          mime_type: message.document.mime_type,
          uri: message.document.id, // Will be replaced with internal URI after download
          name: message.document.filename,
          size: 0, // Will be updated after download
        },
        ...(message.document.caption &&
          { text: whatsappToMarkdown(message.document.caption) }),
      };
    }

    case "sticker": {
      return {
        ...baseMessage,
        type: "file",
        kind: "sticker",
        file: {
          mime_type: message.sticker.mime_type,
          uri: message.sticker.id, // Will be replaced with internal URI after download
          size: 0, // Will be updated after download
        },
      };
    }

    case "contacts": {
      return {
        ...baseMessage,
        type: "data",
        kind: "contacts",
        data: message.contacts,
      };
    }

    case "location": {
      return {
        ...baseMessage,
        type: "data",
        kind: "location",
        data: message.location,
      };
    }

    case "order": {
      return {
        ...baseMessage,
        type: "data",
        kind: "order",
        data: message.order,
      };
    }

    case "interactive": {
      return {
        ...baseMessage,
        type: "data",
        kind: "interactive",
        data: message.interactive,
      };
    }

    case "button": {
      return {
        ...baseMessage,
        type: "data",
        kind: "button",
        data: message.button,
      };
    }

    case "media_placeholder": {
      return {
        ...baseMessage,
        type: "data",
        kind: "media_placeholder",
        data: {},
      };
    }

    case "unsupported":
      return {
        ...baseMessage,
        type: "data",
        kind: "unsupported",
        data: message.unsupported,
      };

    case "system": {
      // System messages (user_changed_number / user_changed_user_id) announce a
      // phone-number / BSUID change. No-op: we never re-key here. Identifier
      // relinking is driven by the user_id_update webhook. Log for visibility.
      log.info("System message (no-op)", message);
      break;
    }

    case "errors":
    default: {
      // System and unsupported messages are not converted to IncomingMessage
      // They should be handled separately or filtered out before calling this function
      log.warn(
        `Message type "${message.type}" cannot be converted to IncomingMessage`,
        message,
      );
    }
  }
}

/**
 * Extracts the new text/caption from an edited message. WhatsApp only allows
 * editing text bodies and media captions, so that is the only field that can
 * change; returns undefined for message types we do not edit in place.
 */
function extractEditedText(message: EditedMessage): string | undefined {
  switch (message.type) {
    case "text":
      return whatsappToMarkdown(message.text.body);
    case "image":
      return message.image.caption
        ? whatsappToMarkdown(message.image.caption)
        : "";
    case "video":
      return message.video.caption
        ? whatsappToMarkdown(message.video.caption)
        : "";
    case "document":
      return message.document.caption
        ? whatsappToMarkdown(message.document.caption)
        : "";
    default:
      return undefined;
  }
}

/** Where an edit or a delete lands: the chat and author of its message. */
type Addressing = {
  organization_id: string;
  organization_address: string;
  conversation_address: string;
  sender_address: string | null;
};

/**
 * An edit as a row keyed by its message's id. Upserted, it merges into the
 * message, or holds the edited text until the message arrives (keep_edits).
 */
function editRow(
  at: Addressing,
  original_message_id: string,
  text: string,
  timestamp: number | string,
): MessageInsert {
  const stamp = new Date(Number(timestamp) * 1000).toISOString();
  return {
    ...at,
    service: "whatsapp",
    external_id: original_message_id,
    content: { version: "1", type: "text", kind: "text", text },
    status: { edited: stamp },
    timestamp: stamp,
  } as MessageInsert;
}

/** A delete as a row keyed by its message's id, as editRow. */
function revokeRow(
  at: Addressing,
  original_message_id: string,
  timestamp: number | string,
): MessageInsert {
  const stamp = new Date(Number(timestamp) * 1000).toISOString();
  return {
    ...at,
    service: "whatsapp",
    external_id: original_message_id,
    content: {},
    status: { deleted: stamp },
    timestamp: stamp,
  } as MessageInsert;
}

async function processMessage(request: Request): Promise<Response> {
  const body = await request.text();

  // Validate that the request comes from Meta
  const isValidSignature = await validateWebhookSignature(request, body);

  if (!isValidSignature) {
    // Return 200 to prevent Meta from retrying. Common cause: the user deleted
    // their org but didn't remove the webhook from their Meta app configuration.
    return new Response();
  }

  const client = createUnsecureClient();

  const payload = JSON.parse(body) as MetaWebhookPayload;

  if (payload.object !== "whatsapp_business_account") {
    return new Response("Unexpected object", { status: 400 });
  }

  // Collect all unique organization addresses and build lookup map
  const uniqueOrgAddresses = collectOrgAddresses(payload);
  const orgAddressMap = await buildOrgAddressMap(client, uniqueOrgAddresses);

  const messages: MessageInsert[] = [];
  const statuses: MessageInsert[] = [];
  const contacts_addresses: ContactAddressInsert[] = [];
  // Coexistence edits and revokes, as rows keyed by their message's id
  // (editRow, revokeRow), upserted after the messages one at a time: two can
  // name the same message.
  const changes: MessageInsert[] = [];
  // Recorded after the contacts are, so a contact named in the same payload
  // keeps what it said there.
  const preferences: MarketingPreference[] = [];
  const refusals = new Map<string, Refusals>();

  for (const entry of payload.entry) {
    const waba_id = entry.id; // WhatsApp business account ID (WABA ID)
    let templatesChanged = false;

    for (const { value, field } of entry.changes) {
      log.info(`WhatsApp ${field} payload`, value);

      // Told before the copies are re-read: a copy still holding the old
      // status is how a new one is told apart from a delivery again.
      if (field === "message_template_status_update") {
        await recordTemplateStatus(client, waba_id, value);
      }

      // A template was approved, rejected, paused, edited or recategorized:
      // the organizations' copies are re-read, once for the whole entry.
      if (
        field === "message_template_status_update" ||
        field === "message_template_components_update" ||
        field === "template_category_update"
      ) {
        templatesChanged = true;
      }

      // Where a template, a number or its portfolio stands: kept as Meta
      // says it (./standing.ts).
      if (field === "message_template_quality_update") {
        await recordTemplateQuality(client, waba_id, value);
        continue;
      }

      if (field === "phone_number_quality_update") {
        await recordPhoneNumberQuality(client, waba_id, value, entry.time);
        continue;
      }

      if (field === "business_capability_update") {
        await recordBusinessCapability(client, waba_id, value, entry.time);
        continue;
      }

      if (field === "phone_number_name_update") {
        await recordPhoneNumberName(client, waba_id, value, entry.time);
        continue;
      }

      if (field === "security") {
        await recordSecurity(client, waba_id, value, entry.time);
        continue;
      }

      if (field === "account_alerts") {
        await recordAccountAlert(client, waba_id, value, entry.time);
        continue;
      }

      if (field === "account_review_update") {
        await recordAccountReview(client, waba_id, value, entry.time);
        continue;
      }

      // A contact stopped or resumed the account's marketing messages.
      if (field === "user_preferences") {
        const org = orgAddressMap.get(value.metadata.phone_number_id);

        if (!org) {
          log.warn("user_preferences: no organization for phone number", value);
          continue;
        }

        const addressOf = await addressBook(
          client,
          org.organization_id,
          org.address,
          "whatsapp",
          value.user_preferences.map((preference) => ({
            phone: preference.wa_id,
            bsuid: preference.user_id,
          })),
        );

        for (const preference of value.user_preferences) {
          const address = addressOf({
            phone: preference.wa_id,
            bsuid: preference.user_id,
          })?.address;
          if (preference.category !== "marketing_messages" || !address) {
            continue;
          }

          preferences.push({
            organization_id: org.organization_id,
            organization_address: org.address,
            address,
            phone_number: preference.wa_id,
            bsuid: preference.user_id,
            value: preference.value,
            timestamp: new Date(preference.timestamp * 1000).toISOString(),
          });
        }
        continue;
      }

      if (field === "account_update") {
        // Partner and app events name their WABA in waba_info — entry.id is
        // then a business, not the WABA. The rest carry no waba_info, and
        // there entry.id is the WABA.
        await handleAccountUpdate(
          client,
          "waba_info" in value && value.waba_info
            ? value.waba_info.waba_id
            : waba_id,
          value,
        );
      }

      // A user's BSUID changed (previous → current), e.g. after a phone-number
      // change. The contact keeps its address and records the new BSUID: a
      // message that names only the new one is filed under that address (see
      // addressBook), and the dispatcher sends to the BSUID recorded.
      if (field === "user_id_update") {
        const org = orgAddressMap.get(value.metadata.phone_number_id);

        if (!org) {
          log.warn("user_id_update: no organization for phone number", value);
          continue;
        }

        for (const update of value.user_id_update) {
          const { previous, current } = update.user_id;

          const { count } = await client
            .from("contacts_addresses")
            .update({ extra: { bsuid: current } }, { count: "exact" })
            .eq("organization_id", org.organization_id)
            .eq("organization_address", org.address)
            .eq("service", "whatsapp")
            .eq("extra->>bsuid", previous)
            .throwOnError();

          log.info("user_id_update: recorded the new BSUID", {
            organization_id: org.organization_id,
            previous,
            current,
            count,
          });
        }
        continue;
      }

      if (!("metadata" in value)) {
        continue;
      }

      const errors: Omit<WebhookError, "href">[] = [];

      const orgAddressRow = orgAddressMap.get(value.metadata!.phone_number_id); // WhatsApp business account phone number id

      if (!orgAddressRow) {
        log.warn("No organization address", {
          phone_number_id: value.metadata!.phone_number_id,
        });
        continue;
      }

      // TODO: whatsapp coexistence privacy feature: skip storing messages from stored contacts

      const organization_id = orgAddressRow.organization_id;
      const organization_address = orgAddressRow.address;

      // The address each contact the change names is filed under.
      const addressOf = await addressBook(
        client,
        organization_id,
        organization_address,
        "whatsapp",
        identitiesOf(value),
      );

      if (
        (field === "messages" || field === "smb_message_echoes" ||
          field === "history") && "contacts" in value
      ) {
        // Both incoming and status (sent/delivered/read) payloads carry contacts;
        // status contacts is optional (omitted for failed), hence `?? []`.
        for (const contact of value.contacts ?? []) {
          const filed = addressOf({
            phone: contact.wa_id,
            bsuid: contact.user_id,
          });
          if (!filed) continue;

          contacts_addresses.push({
            organization_id,
            organization_address,
            address: filed.address,
            service: "whatsapp",
            extra: {
              name: contact.profile?.name,
              username: contact.profile?.username,
              phone_number: contact.wa_id,
              bsuid: contact.user_id,
              address_type: filed.address_type,
            },
          });
        }
      }

      if (
        (field === "messages" || field === "history") && "messages" in value
      ) {
        for (const webhookMessage of value.messages ?? []) {
          // Filed under the address the account knows the contact by (see
          // addressBook). The conversation is created/looked up on this
          // address and never re-keyed.
          const contact_address = addressOf({
            phone: webhookMessage.from,
            bsuid: webhookMessage.from_user_id,
          })?.address!;

          if (webhookMessage.type === "errors") {
            errors.push(...webhookMessage.errors);
            continue;
          }

          // ---- Revoke (deletion): a `deleted` status on its message's row
          // (revokeRow). Coexistence-only event.
          if (webhookMessage.type === "revoke") {
            changes.push(
              revokeRow(
                {
                  organization_id,
                  organization_address,
                  conversation_address: contact_address,
                  sender_address: contact_address,
                },
                webhookMessage.revoke.original_message_id,
                webhookMessage.timestamp,
              ),
            );
            continue;
          }

          // ---- Edit: the new text/caption of its message's row (editRow).
          // Coexistence-only event. WhatsApp only lets users edit text or media
          // captions, so the media itself is unchanged: keep_edits merges just
          // the text and leaves the stored file alone.
          if (webhookMessage.type === "edit") {
            const text = extractEditedText(webhookMessage.edit.message);
            if (text === undefined) {
              log.warn(
                "Unsupported edited message type",
                webhookMessage.edit.message,
              );
              continue;
            }
            changes.push(
              editRow(
                {
                  organization_id,
                  organization_address,
                  conversation_address: contact_address,
                  sender_address: contact_address,
                },
                webhookMessage.edit.original_message_id,
                text,
                webhookMessage.timestamp,
              ),
            );
            continue;
          }

          const content = webhookMessageToIncomingMessage(webhookMessage);

          if (!content) {
            continue;
          }

          const message = {
            organization_id,
            // id is the internal (aka surrogate) identifier given by the DB, while
            // external_id is the one given by the service, such as the WhatsApp message id (WAMID)
            external_id: webhookMessage.id,
            service: "whatsapp" as const,
            organization_address,
            // Direct chats only on WhatsApp Cloud: the contact is both the
            // conversation's peer and the author.
            conversation_address: contact_address,
            sender_address: contact_address,
            content,
            // A history media asset describes a message that already
            // happened: stating `pending` null leaves it unarmed, so neither
            // agent-client nor the media preprocessor wakes for a backfill.
            // The threaded replay fills in its delivery status. A live
            // message takes the column default, the arm bit.
            ...(field === "history" && { status: { pending: null } }),
            timestamp: new Date(webhookMessage.timestamp * 1000).toISOString(),
          };

          messages.push(message);
        }
      }

      if (field === "messages" && "statuses" in value) {
        for (const status of value.statuses) {
          statuses.push({
            organization_id:
              orgAddressMap.get(organization_address)!.organization_id,
            external_id: status.id,
            service: "whatsapp",
            organization_address,
            conversation_address: addressOf({
              phone: status.recipient_id,
              bsuid: status.recipient_user_id,
            })?.address,
            content: {} as OutgoingMessage, // this will get merged (it won't overwrite)
            status: {
              [status.status]: new Date(
                parseInt(status.timestamp) * 1000,
              ).toISOString(),
              errors: status.errors,
            },
          });

          noteRefusals(
            refusals,
            orgAddressMap.get(organization_address)!.organization_id,
            organization_address,
            status,
          );

          // A marketing template refused because the contact stopped the
          // account's marketing messages says what user_preferences would.
          const address = addressOf({
            phone: status.recipient_id,
            bsuid: status.recipient_user_id,
          })?.address;
          if (
            status.status === "failed" && address &&
            status.errors?.some((error) => error.code === 131050)
          ) {
            preferences.push({
              organization_id:
                orgAddressMap.get(organization_address)!.organization_id,
              organization_address,
              address,
              phone_number: status.recipient_id,
              bsuid: status.recipient_user_id,
              value: "stop",
              timestamp: new Date(parseInt(status.timestamp) * 1000)
                .toISOString(),
            });
          }
        }
      }

      if (field === "messages" && "errors" in value) {
        for (const error of value.errors) {
          log.error("WhatsApp messages error", {
            organization_id,
            organization_address,
            error_code: error.code,
            error_title: error.title,
          });

          await client
            .from("logs")
            .insert({
              organization_id,
              organization_address,
              category: "messages",
              service: "whatsapp",
              level: "error",
              message: error.message,
              metadata: error,
            })
            .throwOnError();
        }
      }

      if (
        (field === "smb_message_echoes" || field === "history") &&
        "message_echoes" in value
      ) {
        for (const webhookMessage of value.message_echoes ?? []) {
          const contact_address = addressOf({
            phone: webhookMessage.to,
            bsuid: webhookMessage.to_user_id,
          })?.address!;

          if (webhookMessage.type === "errors") {
            errors.push(...webhookMessage.errors);
            continue;
          }

          // ---- Revoke (deletion) by the business customer via the WhatsApp
          // Business app, as an incoming revoke.
          if (webhookMessage.type === "revoke") {
            changes.push(
              revokeRow(
                {
                  organization_id,
                  organization_address,
                  conversation_address: contact_address,
                  sender_address: null,
                },
                webhookMessage.revoke.original_message_id,
                webhookMessage.timestamp,
              ),
            );
            continue;
          }

          // ---- Edit by the business customer via the WhatsApp Business app,
          // as an incoming edit.
          if (webhookMessage.type === "edit") {
            const text = extractEditedText(webhookMessage.edit.message);
            if (text === undefined) {
              log.warn(
                "Unsupported edited message type",
                webhookMessage.edit.message,
              );
              continue;
            }
            changes.push(
              editRow(
                {
                  organization_id,
                  organization_address,
                  conversation_address: contact_address,
                  sender_address: null,
                },
                webhookMessage.edit.original_message_id,
                text,
                webhookMessage.timestamp,
              ),
            );
            continue;
          }

          const content = webhookMessageToIncomingMessage(webhookMessage);

          if (!content) {
            continue;
          }

          const message = {
            organization_id,
            // id is the internal (aka surrogate) identifier given by the DB, while
            // external_id is the one given by the service, such as the WhatsApp message id (WAMID)
            external_id: webhookMessage.id,
            service: "whatsapp" as const,
            organization_address,
            conversation_address: contact_address,
            content: content as OutgoingMessage, // Incoming are a superset of outgoing, except for templates
            status: {
              sent: new Date(webhookMessage.timestamp * 1000).toISOString(),
              // Replayed by the history sync, so the same disarming applies as
              // in the threads branch below: the live echo may already have
              // minted the row with the default arm bit.
              ...(field === "history" && { pending: null }),
            },
            timestamp: new Date(webhookMessage.timestamp * 1000).toISOString(),
          };

          messages.push(message);
        }
      }

      if (field === "history" && "history" in value) {
        for (const history of value.history) {
          if ("threads" in history) {
            const convCount = history.threads.length;
            const msgCount = history.threads.reduce(
              (acc, thread) => acc + thread.messages.length,
              0,
            );

            log.info("History sync (threaded)", {
              organization_id,
              organization_address,
              conversations: convCount,
              messages: msgCount,
            });

            await client
              .from("logs")
              .insert({
                organization_id,
                organization_address,
                category: "history",
                service: "whatsapp",
                level: "info",
                message:
                  `Syncing ${convCount} conversations and ${msgCount} messages`,
                metadata: history.metadata,
              })
              .throwOnError();

            for (const thread of history.threads) {
              // The thread's context identifies the contact for the whole
              // conversation. Register the address it is filed under and key
              // every message in the thread to it. A thread without one names
              // no single contact (a group's carries group_id on its
              // messages): it is left out, and the rest of the history goes
              // in.
              const filed = thread.context && addressOf({
                phone: thread.context.wa_id,
                bsuid: thread.context.user_id,
              });

              if (!thread.context || !filed) {
                log.warn("History thread without a contact, skipped", {
                  organization_id,
                  organization_address,
                  thread_id: thread.id,
                  messages: thread.messages.length,
                  group: thread.messages.some((m) => m.group_id),
                });
                continue;
              }

              const contact_address = filed.address;

              contacts_addresses.push({
                organization_id,
                organization_address,
                address: contact_address,
                service: "whatsapp",
                extra: {
                  username: thread.context.username,
                  phone_number: thread.context.wa_id,
                  bsuid: thread.context.user_id,
                  address_type: filed.address_type,
                },
              });

              for (const webhookMessage of thread.messages) {
                // Echoes (business → user) carry a recipient; incoming messages
                // (user → business) do not.
                const isEcho = "to" in webhookMessage ||
                  "to_user_id" in webhookMessage;

                if (webhookMessage.type === "errors") {
                  errors.push(...webhookMessage.errors);
                  continue;
                }

                // Edits/revokes can appear in history too (coexistence), as on
                // the live and echo paths; otherwise they would hit
                // webhookMessageToIncomingMessage's default branch and be
                // dropped with a warning.
                if (webhookMessage.type === "revoke") {
                  changes.push(
                    revokeRow(
                      {
                        organization_id,
                        organization_address,
                        conversation_address: contact_address,
                        sender_address: isEcho ? null : contact_address,
                      },
                      webhookMessage.revoke.original_message_id,
                      webhookMessage.timestamp,
                    ),
                  );
                  continue;
                }

                if (webhookMessage.type === "edit") {
                  const text = extractEditedText(webhookMessage.edit.message);
                  if (text === undefined) {
                    log.warn(
                      "Unsupported edited message type",
                      webhookMessage.edit.message,
                    );
                    continue;
                  }
                  changes.push(
                    editRow(
                      {
                        organization_id,
                        organization_address,
                        conversation_address: contact_address,
                        sender_address: isEcho ? null : contact_address,
                      },
                      webhookMessage.edit.original_message_id,
                      text,
                      webhookMessage.timestamp,
                    ),
                  );
                  continue;
                }

                const content = webhookMessageToIncomingMessage(webhookMessage);

                if (!content) {
                  continue;
                }

                const historyStatusMap = {
                  read: "read",
                  delivered: "delivered",
                  sent: "sent",
                  error: "failed",
                  played: "read",
                  pending: "accepted",
                };

                const originalStatus = webhookMessage.history_context.status
                  .toLowerCase() as keyof typeof historyStatusMap;

                const status = historyStatusMap[originalStatus] ||
                  originalStatus;

                // Coexistence overlaps: a message recent enough to arrive live
                // (`messages`/`smb_message_echoes`) is ALSO replayed by the
                // history sync. The live row is minted first and takes the
                // column default `{pending: now()}` — the arm bit — and the
                // history row that follows only merges its own key in, leaving
                // `pending` set on a message that was delivered months ago.
                // That is what woke the dispatcher and agent-client on a
                // backfill. A null in a merge patch REMOVES the key
                // (merge_update_jsonb, RFC 7396), so stating it here disarms
                // the row the sync is describing as already-happened.
                const historyStatus = {
                  [status]: new Date(webhookMessage.timestamp * 1000)
                    .toISOString(),
                  pending: null,
                };

                const message = isEcho
                  ? {
                    organization_id,
                    // id is the internal (aka surrogate) identifier given by the DB, while
                    // external_id is the one given by the service, such as the WhatsApp message id (WAMID)
                    external_id: webhookMessage.id,
                    service: "whatsapp" as const,
                    organization_address,
                    conversation_address: contact_address,
                    content: content as OutgoingMessage, // Incoming is a superset of outgoing, except for templates
                    status: historyStatus,
                    timestamp: new Date(
                      webhookMessage.timestamp * 1000,
                    ).toISOString(),
                  }
                  : {
                    organization_id,
                    // id is the internal (aka surrogate) identifier given by the DB, while
                    // external_id is the one given by the service, such as the WhatsApp message id (WAMID)
                    external_id: webhookMessage.id,
                    service: "whatsapp" as const,
                    organization_address,
                    conversation_address: contact_address,
                    sender_address: contact_address,
                    content, // Incoming is a superset of outgoing, except for templates
                    status: historyStatus,
                    timestamp: new Date(
                      webhookMessage.timestamp * 1000,
                    ).toISOString(),
                  };

                messages.push(message);
              }
            }
          }

          if ("errors" in history) {
            for (const error of history.errors) {
              log.error("History sync error", {
                organization_id,
                organization_address,
                error_code: error.code,
                error_message: error.message,
              });

              await client
                .from("logs")
                .insert({
                  organization_id,
                  organization_address,
                  category: "history",
                  service: "whatsapp",
                  level: "error",
                  message: error.message,
                  metadata: error,
                })
                .throwOnError();
            }
          }
        }
      }

      if (field === "smb_app_state_sync") {
        for (const syncItem of value.state_sync) {
          if (syncItem.type === "contact") {
            const filed = addressOf({
              phone: syncItem.contact.phone_number,
              bsuid: syncItem.contact.user_id,
            });
            if (!filed) continue;

            contacts_addresses.push({
              organization_id,
              organization_address,
              address: filed.address,
              service: "whatsapp" as const,
              extra: {
                phone_number: syncItem.contact.phone_number,
                bsuid: syncItem.contact.user_id,
                address_type: filed.address_type,
                username: syncItem.contact.username,
                synced: {
                  name: syncItem.contact.full_name,
                  action: syncItem.action,
                },
              },
            });
          }
        }
      }

      if (errors.length > 0) {
        const errorCounts = errors.reduce(
          (acc, curr) => {
            const code = curr.code;

            if (!acc[code]) {
              acc[code] = { count: 0, error: curr };
            }

            acc[code].count += 1;

            return acc;
          },
          {} as Record<
            string,
            { count: number; error: Omit<WebhookError, "href"> }
          >,
        );

        for (const { count, error } of Object.values(errorCounts)) {
          log.warn(`Received ${count} error messages with code ${error.code}`, {
            organization_id,
            organization_address,
            error_code: error.code,
            error_message: error.message,
          });

          await client
            .from("logs")
            .insert({
              organization_id,
              organization_address,
              category: field,
              service: "whatsapp",
              level: "error",
              message:
                `Received ${count} error messages with code ${error.code}`,
              metadata: error,
            })
            .throwOnError();
        }
      }
    }

    if (templatesChanged) await syncWabaTemplates(client, waba_id);
  }

  const orgSummary = Array.from(orgAddressMap.entries()).map((
    [address, row],
  ) => ({
    organization_id: row.organization_id,
    organization_address: address,
    waba_id: (row.extra as WhatsAppOrganizationAddressExtra)?.waba_id,
  }));

  log.info("Webhook processing summary", {
    messages: messages.length,
    statuses: statuses.length,
    changes: changes.length,
    contacts_addresses: contacts_addresses.length,
    organizations: orgSummary,
  });

  const downloadMediaPromise = Promise.all(
    messages.map(async (message) => {
      const orgAddress = orgAddressMap.get(message.organization_address)!;

      try {
        return await downloadMediaItem({
          organization_id: orgAddress.organization_id,
          access_token: orgAddress.decrypted_vault?.access_token ||
            DEFAULT_ACCESS_TOKEN,
          message,
          client,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);

        logUnstored("Failed to download media, storing a placeholder", error, {
          message_id: message.external_id,
        });

        return withoutMedia(message, reason);
      }
    }),
  );

  if (contacts_addresses.length > 0) {
    // Deduplicate by the PK: Meta may send the same contact multiple times in
    // one payload (e.g. accumulated state sync events). PostgreSQL's ON
    // CONFLICT cannot affect the same row twice in a single statement. Keep
    // the last entry — most recent event wins.
    const dedupedContactsAddresses = Array.from(
      new Map(
        contacts_addresses.map((ca) => [
          `${ca.organization_id}|${ca.organization_address}|${ca.address}|${ca.service}`,
          ca,
        ]),
      ).values(),
    ).sort(
      byKey<ContactAddressInsert>((ca) =>
        `${ca.organization_id}|${ca.organization_address}|${ca.service}|${ca.address}`
      ),
    );

    const { error: contactsError } = await client
      .from("contacts_addresses")
      .upsert(dedupedContactsAddresses);

    if (contactsError) {
      log.error("Failed to upsert contacts_addresses", {
        error: contactsError,
        organizations: orgSummary,
        contacts_addresses: dedupedContactsAddresses,
      });
      throw contactsError;
    }

    log.info("Persisted contacts_addresses", {
      count: contacts_addresses.length,
    });
  }

  // Notes for statuses:
  // 1. Upsert is needed because there is no bulk update
  // 2. Insert operation is not expected, because statuses come
  //    after outgoing messages are inserted
  // 3. Only the `status` field should be updated based on external_id,
  //    but upsert requires records to be prepared for insertion (which won't happen)
  // 4. `content` field is set to empty object {}, it will be merged
  //    with existing content during update (inocuous)

  // Notes for messages:
  // Download media before upserting incoming messages
  // Patched messages include media local id and file size
  const patchedMessages = await downloadMediaPromise;

  // A status row (content `{}`) and a message row can carry the same
  // external_id within one webhook (e.g. an echo plus a status/edit/revoke for
  // the same WAMID). We upsert statuses and messages in two separate statements
  // rather than deduping: Postgres' ON CONFLICT cannot affect the same row twice
  // in one statement, and a last-wins dedup would drop the complementary half
  // (content vs status) that the merge trigger is meant to combine. Within
  // each, a message named twice is one row (mergeRepeats).
  const upsertBatch = async (label: string, rows: MessageInsert[]) => {
    if (rows.length === 0) return;

    const { error } = await client
      .from("messages")
      .upsert(mergeRepeats(rows).toSorted(byMessageKey), {
        onConflict: "organization_id,external_id",
      });

    if (error) {
      log.error(`Failed to upsert ${label}`, {
        error,
        organizations: orgSummary,
        count: rows.length,
      });
      throw error;
    }

    log.info(`Persisted ${label}`, { count: rows.length });
  };

  await upsertBatch("statuses", await rescheduleHeldBack(client, statuses));
  await upsertBatch("messages", patchedMessages);

  // After the messages, so a message delivered in the same webhook is there
  // for its edit or delete to land on.
  for (const change of changes) {
    await client
      .from("messages")
      .upsert(change, { onConflict: "organization_id,external_id" })
      .throwOnError();
  }

  for (const preference of preferences) {
    await recordMarketingPreference(client, preference);
  }

  await recordRefusals(client, refusals);

  return new Response();
}
