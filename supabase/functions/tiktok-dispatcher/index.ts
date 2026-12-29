import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { serveDispatcher, type Verdict } from "../_shared/dispatch_queue.ts";
import {
  type Database,
  type IncomingStatus,
  type MessageRow,
  type OutgoingMessage,
  type ReactionPart,
  type TikTokOrganizationAddressExtra,
} from "../_shared/supabase.ts";
import { downloadFromStorage, fetchMedia } from "../_shared/media.ts";
import {
  commitDispatchedMessage,
  refuseDisconnected,
} from "../_shared/dispatch.ts";
import {
  commentOnPost,
  ensureFreshToken,
  flagExpiredToken,
  isDeadToken,
  isRateLimited,
  isTransient,
  likeComment,
  replyToComment,
  sendMessage,
  TikTokError,
  type TikTokSendBody,
  uploadImage,
} from "../_shared/tiktok.ts";
import { Json } from "../_shared/db_types.ts";
import { type PostToPublish, publishPost } from "./publish.ts";

// TikTok takes JPG and PNG images up to 3 MB.
const IMAGE_TYPES = new Set(["image/jpeg", "image/png"]);
const MAX_IMAGE_SIZE = 3 * 1024 * 1024;

type Client = SupabaseClient<Database>;

/** A refusal that sending again won't change. */
class UnsendableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsendableError";
  }
}

/** An image's bytes, from our storage or from an external URL. */
async function readImage(client: Client, uri: string): Promise<Blob> {
  return uri.startsWith("http://") || uri.startsWith("https://")
    ? await fetchMedia(uri)
    : await downloadFromStorage(client, uri);
}

/**
 * The sends an outgoing message takes, in order. An image with a caption is
 * two: TikTok's images have no caption, so it follows as text. TikTok sends
 * text, images and the account's own posts; it sends no audio, video or
 * documents, nor reactions but a comment's like (see likeOf).
 */
async function toSends({
  client,
  content,
  business_id,
  access_token,
}: {
  client: Client;
  content: OutgoingMessage;
  business_id: string;
  access_token: string;
}): Promise<TikTokSendBody[]> {
  switch (content.kind) {
    case "text":
      return [{
        message_type: "TEXT",
        text: { body: content.text },
        ...(content.re_message_id && {
          referenced_message_info: {
            referenced_message_id: content.re_message_id,
          },
        }),
      }];
    case "image": {
      const file = await readImage(client, content.file.uri);
      const type = file.type || content.file.mime_type;

      if (!IMAGE_TYPES.has(type)) {
        throw new UnsendableError(
          `TikTok only sends JPG and PNG images, not ${type}`,
        );
      }

      if (file.size > MAX_IMAGE_SIZE) {
        const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
        throw new UnsendableError(
          `TikTok sends images up to 3 MB; this one is ${sizeMB} MB`,
        );
      }

      const media_id = await uploadImage(
        business_id,
        access_token,
        file,
        content.file.name ?? (type === "image/png" ? "image.png" : "image.jpg"),
      );

      return [
        { message_type: "IMAGE", image: { media_id } },
        ...(content.text
          ? [{ message_type: "TEXT" as const, text: { body: content.text } }]
          : []),
      ];
    }
    case "share": {
      if (content.data.type !== "tiktok_post" || !content.data.item_id) {
        throw new UnsendableError("TikTok only shares its own posts");
      }

      return [{
        message_type: "SHARE_POST",
        share_post: { item_id: content.data.item_id },
      }];
    }
    case "reaction":
      throw new UnsendableError(
        "TikTok can't send reactions, only like a comment",
      );
    case "audio":
    case "video":
    case "document":
    case "sticker":
    case "file":
    case "media":
      throw new UnsendableError(
        `TikTok can't send ${content.kind} files, only images`,
      );
    default:
      throw new UnsendableError(
        `TikTok can't send messages of type ${content.type} and kind ${content.kind}`,
      );
  }
}

/** The post a publication holds, by its id on TikTok. */
async function postOf(
  client: Client,
  conversation_id: string,
): Promise<string | undefined> {
  const { data } = await client
    .from("conversations")
    .select("type, external_id")
    .eq("id", conversation_id)
    .maybeSingle()
    .throwOnError();

  return data?.type === "publication"
    ? data.external_id ?? undefined
    : undefined;
}

/**
 * Speaks in public and returns the comment's id: under the comment
 * `re_message_id` names, or without one, on the post itself — the
 * publication the row is filed in. TikTok's threads are one level deep:
 * answering a reply posts under the comment that reply sits under.
 */
async function replyInPublic({
  client,
  message,
  content,
  business_id,
  access_token,
}: {
  client: Client;
  message: MessageRow;
  content: OutgoingMessage;
  business_id: string;
  access_token: string;
}): Promise<string | undefined> {
  if (!content.text) {
    throw new UnsendableError("A comment needs a text");
  }

  if (content.type === "file") {
    throw new UnsendableError("A comment goes out as text, without a file");
  }

  if (!content.re_message_id) {
    const video_id = await postOf(client, message.conversation_id);

    if (!video_id) {
      throw new UnsendableError(
        "A comment answers another (re_message_id), or is written on a published post (in its publication)",
      );
    }

    return await commentOnPost(
      business_id,
      video_id,
      content.text,
      access_token,
    );
  }

  const { data: comment } = await client
    .from("messages")
    .select(
      "conversation_id, parent_id:content->>re_message_id",
    )
    .eq("organization_id", message.organization_id)
    .eq("external_id", content.re_message_id)
    .eq("content->>kind", "comment")
    .maybeSingle()
    .throwOnError();

  // The post: the publication the comment is filed in.
  const video_id = comment && await postOf(client, comment.conversation_id);

  if (!video_id) {
    throw new UnsendableError(
      `re_message_id names no comment on a TikTok post: ${content.re_message_id}`,
    );
  }

  return await replyToComment(
    business_id,
    video_id,
    comment.parent_id ?? content.re_message_id,
    content.text,
    access_token,
  );
}

/** Whether a message's re_message_id names one of the account's comments. */
async function namesComment(
  client: Client,
  message: MessageRow,
  content: OutgoingMessage,
): Promise<boolean> {
  if (!content.re_message_id) return false;

  const { data } = await client
    .from("messages")
    .select("id")
    .eq("organization_id", message.organization_id)
    .eq("external_id", content.re_message_id)
    .eq("content->>kind", "comment")
    .limit(1)
    .throwOnError();

  return !!data?.length;
}

/** A reaction to a comment, as TikTok takes it: a heart is its like, the only
 * one it has. */
function likeOf(content: OutgoingMessage): "LIKE" | "UNLIKE" {
  const { action, unicode }: Partial<ReactionPart["data"]> =
    (content as ReactionPart).data ?? {};

  if (action === "removed") return "UNLIKE";

  // With the variation selector or without it.
  if (action === "added" && unicode?.replace("\uFE0F", "") === "\u2764") {
    return "LIKE";
  }

  throw new UnsendableError(
    "TikTok only likes a comment: its reaction is ❤️, added or removed",
  );
}

async function dispatch(
  client: Client,
  message: MessageRow,
): Promise<void> {
  log.info(`Dispatching message ${message.id}`, message);

  if (await refuseDisconnected(client, message)) return;

  // TikTok sends to a conversation, not to a person: the webhook keeps its id
  // on the conversation.
  const { data: conversation } = await client
    .from("conversations")
    .select("extra->>tiktok_conversation_id")
    .eq("id", message.conversation_id)
    .single()
    .throwOnError();

  const { data: account } = await client
    .from("organizations_addresses")
    .select("organization_id, address, extra, decrypted_vault")
    .eq("organization_id", message.organization_id)
    .eq("service", "tiktok")
    .eq("address", message.organization_address)
    .single()
    .throwOnError();

  const business_id = message.organization_address;
  const conversation_id = conversation.tiktok_conversation_id;

  // Authorship decides the job: a row the account itself wrote (sender null)
  // is a send; a contact's row only ever comes here for read receipts.
  if (message.sender_address === null) {
    try {
      const content = message.content as OutgoingMessage;

      // The account's post, published as its kind says.
      switch (content.kind) {
        case "post":
        case "reel":
        case "story": {
          const extra = account.extra as TikTokOrganizationAddressExtra;
          const access_token = await ensureFreshToken(client, account).catch(
            (error) => {
              throw error instanceof TikTokError
                ? error
                : new UnsendableError(error.message);
            },
          );

          await publishPost({
            client,
            message,
            content: content as PostToPublish,
            business_id,
            access_token,
            username: extra.username,
          });

          return;
        }
      }

      // Of what names a comment, only its like and an answer under it go out:
      // anything else would be a DM quoting an id TikTok knows as no message.
      const onComment = content.kind !== "comment" &&
        await namesComment(client, message, content);

      if (onComment && content.kind !== "reaction") {
        throw new UnsendableError(
          "TikTok answers a comment only in public, under it: as a comment (kind comment) naming it in re_message_id",
        );
      }

      const like = onComment ? likeOf(content) : undefined;

      if (content.kind !== "comment" && !like && !conversation_id) {
        throw new UnsendableError(
          "The conversation has no TikTok conversation id: TikTok only lets a business answer a customer who wrote first",
        );
      }

      const access_token = await ensureFreshToken(client, account).catch(
        (error) => {
          throw error instanceof TikTokError
            ? error
            : new UnsendableError(error.message);
        },
      );

      if (like) {
        await likeComment(
          business_id,
          content.re_message_id!,
          like,
          access_token,
        );

        // Done once TikTok answers: a like has no id, nor a later status.
        await commitDispatchedMessage({
          client,
          messageId: message.id,
          status: { sent: new Date().toISOString() },
        });

        return;
      }

      if (content.kind === "comment") {
        // Posted once TikTok answers with its id; no later status follows.
        await commitDispatchedMessage({
          client,
          messageId: message.id,
          externalId: await replyInPublic({
            client,
            message,
            content,
            business_id,
            access_token,
          }),
          status: { sent: new Date().toISOString() },
        });

        return;
      }

      const sends = await toSends({
        client,
        content,
        business_id,
        access_token,
      });

      const ids: (string | undefined)[] = [];
      for (const body of sends) {
        ids.push(
          await sendMessage(business_id, conversation_id!, access_token, body),
        );
      }

      await commitDispatchedMessage({
        client,
        messageId: message.id,
        externalId: ids[0],
        status: { accepted: new Date().toISOString() },
      });
    } catch (error) {
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);
      const errorDetail: Json = error instanceof TikTokError && error.cause
        ? error.cause as Json
        : errorMessage;

      if (isTransient(error)) {
        // Keep the row armed (no `failed`); the merge_update trigger
        // overwrites the errors array on each retry.
        log.warn("Dispatch failed (transient, will retry)", {
          message_id: message.id,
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

      // Permanent — including TikTok's message window and quota refusals,
      // which say why in errorDetail.
      log.error("Dispatch failed (permanent)", {
        message_id: message.id,
        error: errorMessage,
      });

      if (isDeadToken(error)) {
        await flagExpiredToken(client, message.organization_id, business_id);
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

    return;
  }

  // A contact's row: the only status that dispatches back is our read. A
  // direct-chat read is scalar; a map (per-member team-chat reads) is not a
  // receipt owed to this service's peer.
  const status = message.status as IncomingStatus;
  const readReceipt = typeof status.read === "string" &&
    Date.now() - +new Date(status.read) <= 60 * 1000;

  log.info(`read receipt: ${readReceipt}`);

  if (!readReceipt || !conversation_id) return;

  const access_token = await ensureFreshToken(client, account);

  try {
    await sendMessage(business_id, conversation_id, access_token, {
      message_type: "SENDER_ACTION",
      sender_action: "MARK_READ",
    });
  } catch (error) {
    if (isDeadToken(error)) {
      await flagExpiredToken(client, message.organization_id, business_id);
    }

    throw error;
  }
}

/** TikTok's rate limit, in an error a send threw, stops the account's batch. */
function judge(error: unknown): Verdict | undefined {
  return isRateLimited(error) ? { stop: true } : undefined;
}

serveDispatcher({
  dispatch,
  judge,
  answered: (error) => error instanceof TikTokError,
});
