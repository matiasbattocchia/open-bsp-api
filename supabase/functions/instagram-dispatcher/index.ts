import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import {
  type Client,
  serveDispatcher,
  type Verdict,
} from "../_shared/dispatch_queue.ts";
import {
  type IgAttachmentType,
  type IgEndpointMessage,
  type IgEndpointMessageResponse,
  type IgEndpointPayload,
  type IgErrorResponse,
  type IgReactionAction,
  type IgRecipient,
  type IgSenderAction,
  type IncomingStatus,
  type MessageRow,
  type OutgoingMessage,
} from "../_shared/supabase.ts";
import { resolveMediaUrl } from "../_shared/media.ts";
import {
  commitDispatchedMessage,
  refuseDisconnected,
} from "../_shared/dispatch.ts";
import { flagExpiredToken } from "../_shared/instagram.ts";
import { readReach } from "../_shared/inbox.ts";
import { Json } from "../_shared/db_types.ts";
import { API_VERSION, graph, InstagramError } from "./graph.ts";
import { type PostToPublish, publishPost } from "./publish.ts";

/**
 * Instagram messaging error codes that are transient and should be retried.
 * Instagram returns the Graph API error envelope, which additionally carries an
 * `is_transient` flag; we honor that flag too (see classification below).
 *
 * Source: https://developers.facebook.com/docs/graph-api/guides/error-handling/
 *
 * Transient:
 *   1      API Unknown — possible server error
 *   2      API Service — temporary downtime/overload
 *   4      Application request limit reached
 *   613    Calls to this API have exceeded the rate limit
 *   80007  Rate limit issues
 *
 * Permanent (everything else), including:
 *   10     Permission / message sent outside the allowed 24-hour window (subcode 2534022)
 *   100    Invalid parameter
 *   190    Access token expired/invalid
 *   200    Permissions error
 *   551    User unavailable (opted out / removed the app)
 */
const RETRYABLE_META_CODES = new Set([1, 2, 4, 613, 80007]);

type CommentRow = { re_message_id: string | null };

/** The organization's Instagram comment with this id, if there is one. */
async function findComment(
  client: SupabaseClient,
  organization_id: string,
  external_id: string,
): Promise<CommentRow | undefined> {
  const { data } = await client
    .from("messages")
    .select("re_message_id:content->>re_message_id")
    .eq("organization_id", organization_id)
    .eq("service", "instagram")
    .eq("external_id", external_id)
    .eq("content->>kind", "comment")
    .maybeSingle()
    .throwOnError();

  return data ?? undefined;
}

/**
 * Who a DM is addressed to: the contact, or, with their window closed, the
 * comment whose one DM it is. The reach is the one the inbox and the UI show,
 * as it stood for this message: a DM written before it has spent the
 * comment's.
 */
async function recipientOf(
  client: SupabaseClient,
  message: MessageRow,
  content: OutgoingMessage,
): Promise<IgRecipient> {
  const contact = { id: message.conversation_address! };

  // A private reply is a text.
  if (content.kind !== "text") return contact;

  const { data: conversation } = await client
    .from("conversations")
    .select("id, organization_id, service, organization_address, address, type")
    .eq("id", message.conversation_id)
    .single()
    .throwOnError();

  const reach = await readReach(client, conversation, message.timestamp);
  if (!reach?.privately) return contact;

  log.info("The window is closed: the DM is addressed to their comment", {
    message_id: message.id,
    comment_id: reach.privately.comment_id,
  });

  return { comment_id: reach.privately.comment_id };
}

/**
 * Speaks in public: under the comment `re_message_id` names, or without one,
 * on the post itself — the publication the row is filed in. Instagram threads
 * go one level deep, so an answer to a reply goes under the comment the reply
 * is in.
 */
async function replyInPublic({
  client,
  message,
  content,
  access_token,
}: {
  client: SupabaseClient;
  message: MessageRow;
  content: OutgoingMessage;
  access_token: string;
}): Promise<string> {
  if (!content.text) {
    throw new InstagramError("A comment needs a text");
  }

  if (content.type === "file") {
    throw new InstagramError("A comment goes out as text, without a file");
  }

  if (!content.re_message_id) {
    const { data: publication } = await client
      .from("conversations")
      .select("type, external_id")
      .eq("id", message.conversation_id)
      .single()
      .throwOnError();

    if (publication.type !== "publication" || !publication.external_id) {
      throw new InstagramError(
        "A comment answers another (re_message_id), or is written on a published post (in its publication)",
      );
    }

    return (await graph<{ id: string }>(
      "POST",
      `${publication.external_id}/comments`,
      { message: content.text },
      access_token,
      "Could not comment on the Instagram post",
    )).id;
  }

  const comment = await findComment(
    client,
    message.organization_id,
    content.re_message_id,
  );

  const url = new URL(
    `https://graph.instagram.com/${API_VERSION}/${
      comment?.re_message_id ?? content.re_message_id
    }/replies`,
  );
  url.searchParams.set("message", content.text);

  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}` },
  });

  if (!response.ok) {
    throw new InstagramError("Could not reply to the Instagram comment", {
      cause: await response.json().catch(() => ({})),
    });
  }

  return ((await response.json()) as { id: string }).id;
}

/**
 * Maps a message's media kind to the Instagram attachment type. WhatsApp's
 * "document" and the generic "media"/"file" kinds all map to Instagram's
 * "file". "sticker" has no Send API equivalent (only `like_heart`) and is
 * rejected by the caller.
 */
function toInstagramAttachmentType(kind: string): IgAttachmentType {
  switch (kind) {
    case "image":
      return "image";
    case "audio":
      return "audio";
    case "video":
      return "video";
    case "document":
    case "file":
    case "media":
      return "file";
    default:
      throw new InstagramError(
        `Cannot send media of kind ${kind} to Instagram`,
      );
  }
}

/**
 * Converts an outgoing message into the ordered list of payloads to POST.
 * Most messages produce a single payload; a media message that also carries a
 * caption produces two (the attachment, then the caption as a separate text
 * message — Instagram attachments have no caption field).
 */
async function outgoingMessageToPayloads({
  content,
  recipient,
  client,
}: {
  content: OutgoingMessage;
  recipient: IgRecipient;
  client: SupabaseClient;
}): Promise<Array<IgEndpointMessage | IgReactionAction>> {
  switch (content.kind) {
    case "text": {
      return [{
        recipient,
        message: { text: content.text },
      }];
    }
    case "reaction": {
      if (!content.re_message_id) {
        throw new InstagramError(
          "Cannot send an Instagram reaction without re_message_id",
        );
      }

      // Reactions are data-only: {action, unicode}; empty emoji = removal
      // on the wire.
      const data = (content as {
        data?: { action?: "added" | "removed"; unicode?: string };
      }).data;

      const emoji = data?.action === "removed" ? "" : data?.unicode ?? "";

      return [
        emoji
          ? {
            recipient,
            sender_action: "react",
            payload: {
              message_id: content.re_message_id,
              reaction: emoji,
            },
          }
          : {
            recipient,
            sender_action: "unreact",
            payload: { message_id: content.re_message_id },
          },
      ];
    }
    case "audio":
    case "image":
    case "video":
    case "document":
    case "file":
    case "media": {
      const url = await resolveMediaUrl(client, content.file.uri);
      const type = toInstagramAttachmentType(content.kind);

      const payloads: Array<IgEndpointMessage | IgReactionAction> = [
        { recipient, message: { attachment: { type, payload: { url } } } },
      ];

      // Instagram has no caption field; deliver the caption as a follow-up text.
      if (content.text) {
        payloads.push({ recipient, message: { text: content.text } });
      }

      return payloads;
    }
    default: {
      throw new InstagramError(
        `Cannot convert outgoing message of type ${content.type} and kind ${content.kind} for Instagram`,
      );
    }
  }
}

async function postPayloadToInstagramEndpoint({
  payload,
  ig_user_id,
  access_token,
}: {
  payload: IgEndpointPayload;
  ig_user_id: string;
  access_token: string;
}): Promise<IgEndpointMessageResponse> {
  const response = await fetch(
    `https://graph.instagram.com/${API_VERSION}/${ig_user_id}/messages`,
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
    throw new InstagramError("Could not post payload to Instagram servers", {
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json();
}

/**
 * Keeps the ids of what went out that its message's row doesn't hold, each on
 * a row with nothing in it: a message holds one, and a captioned file goes out
 * as two. Instagram gives back all we send, and the webhook knows it for ours
 * by its id (sentByUs).
 */
async function keepIds(
  client: Client,
  message: MessageRow,
  ids: string[],
): Promise<void> {
  const status = { accepted: new Date().toISOString() };

  try {
    for (const externalId of ids) {
      const { data: row } = await client
        .from("messages")
        .insert({
          organization_id: message.organization_id,
          conversation_id: message.conversation_id,
          service: message.service,
          organization_address: message.organization_address,
          conversation_address: message.conversation_address,
          agent_id: message.agent_id,
          content: {} as OutgoingMessage,
          status,
        })
        .select("id")
        .single()
        .throwOnError();

      await commitDispatchedMessage({
        client,
        messageId: row.id,
        externalId,
        status,
      });
    }
  } catch (error) {
    // Whether the message went out is for Instagram to say, not for this.
    log.error("Could not keep what Instagram called a send", {
      message_id: message.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function dispatch(
  client: Client,
  message: MessageRow,
): Promise<void> {
  log.info(`Dispatching message ${message.id}`, message);

  // The recipient is the conversation's peer — Instagram only has direct
  // chats, so conversation_address is the contact.
  if (!message.conversation_address) {
    throw new Error(
      `Cannot dispatch message with id ${message.id} because conversation_address is missing`,
    );
  }

  if (await refuseDisconnected(client, message)) return;

  const { data: account } = await client
    .from("organizations_addresses")
    .select("access_token:decrypted_vault->>access_token")
    .eq("organization_id", message.organization_id)
    .eq("address", message.organization_address)
    .single()
    .throwOnError();

  const access_token = account.access_token;

  if (!access_token) {
    throw new Error(
      `Cannot dispatch message with id ${message.id} because the Instagram access token is missing`,
    );
  }

  // Authorship decides the job: a row the account itself wrote (sender null)
  // is a send; a contact's row only ever comes here for read receipts and
  // typing indicators.
  if (message.sender_address === null) {
    try {
      const content = message.content as OutgoingMessage;

      // The account's post, published as its kind says.
      switch (content.kind) {
        case "post":
        case "reel":
        case "story":
          await publishPost({
            client,
            message,
            content: content as PostToPublish,
            access_token,
          });

          return;
      }

      if (content.kind === "comment") {
        await commitDispatchedMessage({
          client,
          messageId: message.id,
          externalId: await replyInPublic({
            client,
            message,
            content,
            access_token,
          }),
          status: { accepted: new Date().toISOString() },
        });

        return;
      }

      const payloads = await outgoingMessageToPayloads({
        content,
        recipient: await recipientOf(client, message, content),
        client,
      });

      const ids: string[] = [];

      try {
        for (const payload of payloads) {
          const { message_id } = await postPayloadToInstagramEndpoint({
            payload,
            ig_user_id: message.organization_address,
            access_token,
          });

          // Reactions and sender actions do not return a message id to track;
          // only genuine message sends do.
          if (content.kind !== "reaction" && message_id) ids.push(message_id);
        }
      } catch (error) {
        // The file went out, though its caption didn't.
        await keepIds(client, message, ids);

        throw error;
      }

      const [external_id, ...others] = ids;

      await commitDispatchedMessage({
        client,
        messageId: message.id,
        externalId: external_id,
        status: { accepted: new Date().toISOString() },
      });

      await keepIds(client, message, others);
    } catch (error) {
      const isInstagramError = error instanceof InstagramError;
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);
      const igError = isInstagramError
        ? (error.cause as IgErrorResponse | undefined)?.error
        : undefined;
      const metaCode = igError?.code;
      const isRetryable = igError?.is_transient === true ||
        (metaCode != null && RETRYABLE_META_CODES.has(metaCode));
      const errorDetail: Json = isInstagramError
        ? (error.cause as Json)
        : errorMessage;

      if (isRetryable) {
        // Transient: record the error for user visibility but keep retryable (no
        // "failed" key). The merge_update trigger overwrites the errors array on
        // each retry.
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

      // 190 = token expired/invalidated (password change, revocation). Flag
      // the connection so the UI prompts a re-login — the refresh sweep only
      // looks near expiry and would miss a mid-life revocation for weeks.
      if (metaCode === 190) {
        await flagExpiredToken(
          client,
          message.organization_id,
          message.organization_address,
        );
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

    // Instagram sender actions must be sent one at a time, each carrying only
    // the recipient and the action (no message_id, unlike WhatsApp's read mark).
    const recipient = { id: message.conversation_address };

    try {
      if (readReceipt) {
        const payload: IgSenderAction = {
          recipient,
          sender_action: "mark_seen",
        };
        await postPayloadToInstagramEndpoint({
          payload,
          ig_user_id: message.organization_address,
          access_token,
        });
      }

      if (typingIndicator) {
        const payload: IgSenderAction = {
          recipient,
          sender_action: "typing_on",
        };
        await postPayloadToInstagramEndpoint({
          payload,
          ig_user_id: message.organization_address,
          access_token,
        });
      }
    } catch (error) {
      const metaCode = error instanceof InstagramError
        ? (error.cause as IgErrorResponse | undefined)?.error?.code
        : undefined;

      if (metaCode === 190) {
        await flagExpiredToken(
          client,
          message.organization_id,
          message.organization_address,
        );
      }

      throw error;
    }
  }
}

/**
 * Instagram's codes for waiting, in an error a send threw: they stop the
 * account's batch (2 service overloaded, 4 app rate limit, 613 calls limit,
 * 80007 rate limit).
 */
const STOP_META_CODES = new Set([2, 4, 613, 80007]);

function judge(error: unknown): Verdict | undefined {
  if (!(error instanceof InstagramError)) return undefined;
  const code = (error.cause as IgErrorResponse | undefined)?.error?.code;
  if (code != null && STOP_META_CODES.has(code)) return { stop: true };
  return undefined;
}

serveDispatcher({
  dispatch,
  judge,
  answered: (error) => error instanceof InstagramError,
});
