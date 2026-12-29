import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { emojiPresentation } from "../_shared/emoji.ts";
import { timingSafeEqual } from "../_shared/crypto.ts";
import { flagExpiredToken } from "../_shared/instagram.ts";
import {
  type ContactAddressInsert,
  createUnsecureClient,
  type Database,
  type IncomingMessage,
  type InstagramAttachment,
  type InstagramAttachmentType,
  type InstagramComment,
  type InstagramContactAddressExtra,
  type InstagramEntry,
  type InstagramEvent,
  type InstagramMessage,
  type InstagramOrganizationAddressExtra,
  type InstagramReferral,
  type InstagramWebhookPayload,
  type MessageInsert,
  type OrganizationAddressRow,
  type OutgoingMessage,
  type Part,
  type PostKind,
} from "../_shared/supabase.ts";

import { arm } from "../_shared/arm.ts";
import {
  fetchMedia,
  logUnstored,
  MAX_STORAGE_UPLOAD_SIZE,
  partWithoutMedia,
  retrying,
  storePicture,
  storePostImage,
  uploadToStorage,
  withoutMedia,
} from "../_shared/media.ts";
import {
  ensureDirect,
  ensurePublication,
  type PostAccount,
  type PostSeen,
} from "../_shared/publications.ts";

const API_VERSION = "v25.0";
const VERIFY_TOKEN = Deno.env.get("INSTAGRAM_VERIFY_TOKEN");
const APP_ID = Deno.env.get("INSTAGRAM_APP_ID");
const APP_SECRET = Deno.env.get("INSTAGRAM_APP_SECRET");

// 24 hours. Profile is refreshed when older than this; tunable via constant.
const PROFILE_TTL_MS = 24 * 60 * 60 * 1000;

type IgProfile = {
  name?: string;
  username?: string;
  // The User Profile API exposes the picture as `profile_pic`. Note that
  // `profile_picture_url` and `biography` are NOT valid fields on a messaging
  // participant (Instagram User) node — they only exist on the business's own
  // account — so requesting them makes the whole fetch fail with (#100).
  profile_pic?: string;
};

/**
 * Queries the database for organization addresses and returns a map.
 * Fetches first active address per address value (ordered by created_at desc).
 */
async function buildOrgAddressMap(
  client: SupabaseClient<Database>,
  addresses: string[],
): Promise<Map<string, OrganizationAddressRow>> {
  if (addresses.length === 0) return new Map();

  const { data } = await client
    .from("organizations_addresses")
    .select("*, decrypted_vault")
    .in("address", addresses)
    .eq("status", "connected")
    .eq("service", "instagram")
    .order("created_at", { ascending: false })
    .throwOnError();

  const map = new Map<string, OrganizationAddressRow>();

  for (const row of data) {
    if (!map.has(row.address)) {
      map.set(row.address, row);
    }
  }

  return map;
}

/**
 * Whether we sent the message with this id: the dispatcher keeps every id
 * Instagram gives it, on a row it marks `accepted`. An echo doesn't say which
 * app sent it. One that comes before its id is kept is stored, and folded in
 * then (commit_dispatched_message).
 */
async function sentByUs(
  client: SupabaseClient<Database>,
  organization_id: string,
  external_id: string,
): Promise<boolean> {
  const { data } = await client
    .from("messages")
    .select("id")
    .eq("organization_id", organization_id)
    .eq("external_id", external_id)
    .not("status->>accepted", "is", null)
    .maybeSingle()
    .throwOnError();

  return data !== null;
}

/**
 * Flattens an entry's events. Instagram delivers events through both
 * `entry.messaging[]` (legacy Messenger shape) and `entry.changes[].value`
 * (newer fanout shape). We flatten both into one stream.
 */
function extractEvents(
  entry: InstagramWebhookPayload["entry"][number],
): InstagramEvent[] {
  const events: InstagramEvent[] = [];

  if (entry.messaging) {
    events.push(...entry.messaging);
  }

  if (entry.changes) {
    const eventFields = new Set([
      "messages",
      "messaging_postbacks",
      "messaging_seen",
      "message_reactions",
      "message_edit",
      "messaging_referral",
    ]);

    for (const change of entry.changes) {
      if (
        change.field !== "comments" && eventFields.has(change.field) &&
        change.value
      ) {
        events.push(change.value);
      }
    }
  }

  return events;
}

/**
 * An entry's comments on the account's posts and reels: those that say who
 * wrote them, the one thing a comment cannot be filed without.
 */
function extractComments(entry: InstagramEntry): InstagramComment[] {
  return (entry.changes ?? []).flatMap((change) =>
    change.field === "comments" && change.value?.id &&
      change.value.from?.id
      ? [change.value]
      : []
  );
}

/**
 * Whether the account wrote the comment itself: on its own post, it is
 * answering someone.
 */
function isOwnComment(
  entry: InstagramEntry,
  comment: InstagramComment,
  account: OrganizationAddressRow,
): boolean {
  const username = (account.extra as InstagramOrganizationAddressExtra | null)
    ?.username;

  return comment.from.id === entry.id ||
    (!!username && comment.from.username === username);
}

/**
 * Collects every IGSID we'll need to look up org addresses for. Both
 * `recipient.id` and `sender.id` are pushed because echoes flip them.
 */
function collectOrgAddresses(payload: InstagramWebhookPayload): string[] {
  const ids = new Set<string>();

  for (const entry of payload.entry) {
    for (const event of extractEvents(entry)) {
      ids.add(event.recipient.id);
      ids.add(event.sender.id);
    }

    // A comment names no recipient: the entry is the account.
    if (extractComments(entry).length) ids.add(entry.id);
  }

  return Array.from(ids);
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
    log.warn("INSTAGRAM_VERIFY_TOKEN environment variable not set");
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
 * Validates the Instagram webhook signature to ensure the request comes from
 * Meta. Mirrors whatsapp-webhook's validation, including the multi-app
 * INSTAGRAM_APP_ID|secret1|secret2 splitting and `app_id` query-param routing.
 * Instagram Login is its own Meta app (separate from the WhatsApp app in
 * META_APP_*), so it has its own id/secret; multiple IG apps may still be
 * configured.
 */
async function validateWebhookSignature(
  request: Request,
  body: string,
): Promise<boolean> {
  if (!APP_ID || !APP_SECRET) {
    log.warn(
      "INSTAGRAM_APP_ID or INSTAGRAM_APP_SECRET environment variable not set",
    );
    return false;
  }

  const ids = APP_ID.split("|");
  const secrets = APP_SECRET.split("|");

  if (ids.length !== secrets.length) {
    log.warn(
      "INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET environment variables must have the same number of elements, separated by '|'",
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
        `Could not find app_id '${appId}' in INSTAGRAM_APP_ID environment variable`,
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

    const hmac = await crypto.subtle.sign("HMAC", cryptoKey, data);
    const expectedSignature = Array.from(new Uint8Array(hmac))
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

/**
 * Downloads an Instagram media URL and uploads it to internal storage.
 * Instagram attachment URLs are short-lived public CDN URLs — no Bearer
 * token needed (unlike WhatsApp's two-step download flow).
 */
type FileToStore = Extract<Part, { type: "file" }>;

/** Storage refused the file for its size: the reason. */
class MediaTooLarge extends Error {}

/**
 * Downloads one IG file and stores it: the part with its internal uri, size
 * and MIME. Throws MediaTooLarge past the storage limit, the part's size and
 * MIME already corrected.
 */
async function storeFile(
  organization_id: string,
  part: FileToStore,
  client: SupabaseClient,
): Promise<FileToStore> {
  const url = part.file.uri;
  const filename = part.file.name;

  // Fetch part 1: Instagram delivers a short-lived public CDN URL directly in
  // the webhook attachment payload — no metadata round-trip is needed (unlike
  // WhatsApp, which gives a media id that must first be resolved to a URL).

  log.info("Downloading IG media", { url });

  // Fetch part 2: Get the file using the public URL (no auth)
  const file = await fetchMedia(url);

  const file_size = file.size;
  part.file.size = file_size;

  // The webhook only carries a coarse attachment type, so the MIME was a
  // hardcoded guess (e.g. every image assumed image/jpeg). Correct it from the
  // CDN response's Content-Type when present.
  if (file.type) {
    part.file.mime_type = file.type;
  }

  // Check storage upload size limit
  if (file_size > MAX_STORAGE_UPLOAD_SIZE) {
    const sizeMB = (file_size / (1000 * 1000)).toFixed(1);
    const limitMB = (MAX_STORAGE_UPLOAD_SIZE / (1000 * 1000)).toFixed(0);

    log.warn("Media file exceeds storage upload limit", {
      url,
      file_size,
      limit: MAX_STORAGE_UPLOAD_SIZE,
    });

    throw new MediaTooLarge(
      `File too large: ${sizeMB} MB (limit: ${limitMB} MB)`,
    );
  }

  // Store the file, and overwrite the IG media URL with the internal uri
  const uri = await uploadToStorage(
    client,
    organization_id,
    "attachments",
    file,
    filename,
  );

  return { ...part, file: { ...part.file, uri } };
}

/**
 * The message with its media stored: its file, or each file of its bundle.
 * A bundle's file that cannot be stored stays in it as a placeholder, its
 * reason in `status.errors`; a single file's failure is the caller's.
 */
async function downloadMediaItem({
  organization_id,
  message,
  client,
}: {
  organization_id: string;
  message: MessageInsert;
  client: SupabaseClient;
}): Promise<MessageInsert> {
  if (message.content.type === "file") {
    try {
      return {
        ...message,
        content: await storeFile(
          organization_id,
          message.content as FileToStore,
          client,
        ) as MessageInsert["content"],
      };
    } catch (error) {
      if (error instanceof MediaTooLarge) {
        return withoutMedia(message, error.message);
      }
      throw error;
    }
  }

  if (message.content.type !== "parts") {
    return message;
  }

  const errors: string[] = [];

  const parts = await Promise.all(
    message.content.parts.map(async (part) => {
      if (part.type !== "file") return part;

      try {
        return await storeFile(organization_id, part as FileToStore, client);
      } catch (error) {
        if (!(error instanceof MediaTooLarge)) {
          logUnstored(
            "Failed to download IG media, storing a placeholder",
            error,
            { message_id: message.external_id },
          );
        }
        errors.push(error instanceof Error ? error.message : String(error));
        return partWithoutMedia(part as FileToStore) as unknown as Part;
      }
    }),
  );

  // What came through still wakes what it would have (an agent, the
  // preprocessor): the errors join the status the row states, or the default
  // `pending` when it states none. A bundle of which nothing came through is
  // left unarmed, as a single file's placeholder is (withoutMedia).
  // Each error is one placeholder: anything else in the bundle came through.
  const delivered = errors.length < parts.length;
  const stated = message.status ??
    (delivered ? { pending: new Date().toISOString() } : {});

  return {
    ...message,
    content: { ...message.content, parts } as MessageInsert["content"],
    ...(errors.length && {
      status: { ...stated, errors } as MessageInsert["status"],
    }),
  };
}

/**
 * Fetches the IG contact's profile fields via Graph API (Instagram API with
 * Instagram Login). Returns no profile on failure; the caller still records a
 * `name_fetched_at` so the TTL guard can suppress retries. `tokenDead` marks
 * Graph error 190 (token expired/invalidated) — webhooks keep flowing after a
 * password change while the stored token is dead, making this the earliest
 * detection point for an expired token.
 *
 * `refused` marks Graph error 230: the contact hasn't consented to share their
 * profile, which they do by writing to the account. A chat the account opens
 * (from the Instagram app, or a private reply to a comment) is read before
 * they have, so the caller records no `name_fetched_at` and their first DM
 * reads them.
 */
async function fetchProfile(
  igsid: string,
  accessToken: string,
): Promise<{ profile?: IgProfile; tokenDead?: boolean; refused?: boolean }> {
  if (!accessToken) {
    log.warn(`No Instagram access token, cannot fetch profile for ${igsid}`);
    return {};
  }

  try {
    const response = await fetch(
      `https://graph.instagram.com/${API_VERSION}/${igsid}?fields=name,username,profile_pic&access_token=${accessToken}`,
    );

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      log.warn(
        `Failed to fetch IG profile for ${igsid}: ${response.status} — ${errorBody}`,
      );

      let code: number | undefined;
      try {
        code = (JSON.parse(errorBody) as { error?: { code?: number } })
          .error?.code;
      } catch {
        // not JSON — leave code undefined
      }

      return { tokenDead: code === 190, refused: code === 230 };
    }

    return { profile: (await response.json()) as IgProfile };
  } catch (error) {
    log.warn(`Error fetching IG profile for ${igsid}`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

// TODO(retention): the native shares (ig_post/ig_reel/reel/story/ig_story/
// story_mention) persist third-party creators' media in our storage. Add a cron job to purge those stored files after a
// retention window (the message rows can keep a reference/placeholder). Plain DM
// media is the contact's own message content and is exempt.

// Coarse MIME guess per attachment type; corrected from the CDN response's
// Content-Type after download (see downloadMediaItem). Posts can be image or
// video, so the guess only needs to be close enough to bootstrap the download.
const IG_ATTACHMENT_MIME: Record<InstagramAttachmentType, string> = {
  audio: "audio/mpeg",
  // IG calls this "file" (e.g. pdf); we keep the native flavor as kind "file"
  // even though WhatsApp's analogous concept is kind "document".
  file: "application/pdf",
  image: "image/jpeg",
  video: "video/mp4",
  media: "application/octet-stream",
  ig_post: "image/jpeg",
  story_mention: "image/jpeg",
  ig_reel: "video/mp4",
  reel: "video/mp4",
  story: "image/jpeg",
  ig_story: "image/jpeg",
};

/**
 * Converts an IG attachment into a `FilePart`. Every attachment type — plain
 * media (image/video/audio/file) and the native shares (post/reel/story/
 * story_mention) — carries a downloadable CDN `payload.url`, so all are
 * persisted as files. `payload.title` (e.g. a shared post/reel caption) is kept
 * in `file.name`; the native `kind` is preserved so consumers can distinguish a
 * shared reel from a plain video. The caller wraps the result as a stand-alone
 * IncomingMessage or, for multi-attachment events, inside a `Parts` bundle.
 */
function attachmentToPart(attachment: InstagramAttachment): Part | undefined {
  const url = attachment.payload?.url;
  if (!url) return undefined;

  // Shared posts/reels are links, not media: `payload.url` is a public
  // instagram.com permalink (an HTML page), not a downloadable CDN file. Model
  // them as a `share` data part (a link card) so media download skips them
  // (downloadMediaItem only processes `type === "file"`). Stories and story
  // mentions, by contrast, do carry a real CDN media url and stay files.
  if (
    attachment.type === "ig_post" ||
    attachment.type === "ig_reel" ||
    attachment.type === "reel"
  ) {
    return {
      type: "data",
      kind: "share",
      data: {
        type: attachment.type,
        url,
        ...(attachment.payload.title && { title: attachment.payload.title }),
      },
    };
  }

  return {
    type: "file",
    kind: attachment.type,
    file: {
      mime_type: IG_ATTACHMENT_MIME[attachment.type],
      uri: url,
      ...(attachment.payload.title && { name: attachment.payload.title }),
      size: 0,
    },
  };
}

/**
 * Builds the content for an Instagram message event.
 *
 * - 0 attachments + text       → TextPart
 * - 1 attachment + optional text → that part with the text as its caption
 *                                  (mirrors how WhatsApp models media captions)
 * - N attachments + optional text → `Parts` bundle with one TextPart (if any)
 *                                   plus N attachment parts
 *
 * IG sends a single `mid` per `event.message` regardless of attachment count,
 * so the bundle approach keeps one row per `mid` (no external_id suffixing).
 */
function instagramMessageToContent(
  msg: InstagramMessage,
): IncomingMessage | undefined {
  const base = {
    version: "1" as const,
    // A reply targets a prior DM (mid) or one of the account's stories, whose
    // row (in its publication) holds the story's id as its external_id.
    ...(msg.reply_to?.mid && { re_message_id: msg.reply_to.mid }),
    ...(msg.reply_to?.story?.id && { re_message_id: msg.reply_to.story.id }),
    ...(msg.referral && { referral: msg.referral }),
  };

  if (msg.is_unsupported) {
    return {
      ...base,
      type: "data",
      kind: "unsupported",
      data: { type: "edit" }, // placeholder to satisfy the unsupported shape
    };
  }

  // Quick replies always carry text alongside the postback payload.
  if (msg.quick_reply) {
    return {
      ...base,
      type: "data",
      kind: "button",
      data: { text: msg.text ?? "", payload: msg.quick_reply.payload },
      ...(msg.text && { text: msg.text }),
    };
  }

  const attachments = msg.attachments ?? [];

  if (attachments.length === 0) {
    if (msg.text !== undefined) {
      return { ...base, type: "text", kind: "text", text: msg.text };
    }
    // Neither text nor attachments, nor is_unsupported: Meta delivered the
    // message empty (seen on a story reply). The row says one arrived.
    log.info("Instagram message without content, stored as unsupported", msg);
    return {
      ...base,
      type: "data",
      kind: "unsupported",
      data: { type: "other" },
    };
  }

  if (attachments.length === 1) {
    const part = attachmentToPart(attachments[0]);
    if (!part) {
      log.warn("Could not convert IG attachment", attachments[0]);
      return undefined;
    }
    // Single attachment + text → caption on the part (matches WA convention).
    return {
      ...base,
      ...part,
      ...(msg.text && { text: msg.text }),
    } as IncomingMessage;
  }

  // Multiple attachments → wrap in `Parts`. The text (if any) becomes its own
  // TextPart at the head of the bundle so it is not misattributed to a single
  // attachment (Instagram delivers one `text` for the whole bundle).
  const parts: Part[] = [];
  if (msg.text) {
    parts.push({ type: "text", kind: "text", text: msg.text });
  }
  for (const attachment of attachments) {
    const part = attachmentToPart(attachment);
    if (part) parts.push(part);
    else log.warn("Could not convert IG attachment", attachment);
  }

  if (parts.length === 0) return undefined;

  return {
    ...base,
    type: "parts",
    kind: "parts",
    parts,
  };
}

/** One of the account's posts as Graph has it, with the link to its cover. */
async function readPost(
  mediaId: string,
  accessToken: string | undefined,
): Promise<{
  url?: string;
  caption?: string;
  kind?: PostKind;
  timestamp?: string;
  cover?: string;
}> {
  if (!accessToken) return {};

  try {
    const response = await retrying(() =>
      fetch(
        `https://graph.instagram.com/${API_VERSION}/${mediaId}?fields=permalink,caption,media_product_type,media_type,media_url,thumbnail_url,timestamp&access_token=${accessToken}`,
      )
    );

    if (!response.ok) {
      log.warn(`Failed to fetch IG media ${mediaId}: ${response.status}`, {
        error: await response.text().catch(() => ""),
      });
      return {};
    }

    const media = await response.json() as {
      permalink?: string;
      caption?: string;
      media_product_type?: string;
      media_type?: string;
      media_url?: string;
      thumbnail_url?: string;
      timestamp?: string;
    };

    // A video's cover is its thumbnail; anything else is an image already.
    const cover = media.media_type === "VIDEO"
      ? media.thumbnail_url
      : media.media_url;

    return {
      ...(media.permalink && { url: media.permalink }),
      ...(media.caption && { caption: media.caption }),
      kind: media.media_product_type === "STORY"
        ? "story"
        : media.media_product_type === "REELS"
        ? "reel"
        : "post",
      ...(media.timestamp &&
        { timestamp: new Date(media.timestamp).toISOString() }),
      ...(cover && { cover }),
    };
  } catch (error) {
    log.warn(`Error fetching IG media ${mediaId}`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * One of the account's posts for its publication, as Graph describes it: its
 * kind (a feed post, a reel, a story), caption and link, and its cover,
 * stored as the post's file (a story's goes away with it). What the webhook
 * says fills in where Graph is silent — a story reply carries the story and a
 * link to it — and with no cover the post is known by its id alone.
 */
async function describePost(
  client: SupabaseClient,
  account: PostAccount,
  mediaId: string,
  accessToken: string | undefined,
  said: { kind?: PostKind; cover?: string } = {},
): Promise<PostSeen> {
  const read = await readPost(mediaId, accessToken);
  const { url, caption, timestamp } = read;

  const cover = await storePostImage(
    client,
    account.organization_id,
    "instagram",
    "cover",
    mediaId,
    read.cover ?? said.cover,
  );

  const text = caption ? { text: caption } : {};

  return {
    content: cover
      ? {
        type: "file",
        kind: read.kind ?? said.kind ?? "post",
        file: cover,
        data: { ...(url && { url }), cover: true },
        ...text,
      }
      : { type: "data", kind: "post", data: { ...(url && { url }) }, ...text },
    ...(timestamp && { timestamp }),
  };
}

/** The account a row of this organization address is on, for its posts. */
function postAccount(account: OrganizationAddressRow): PostAccount {
  return {
    organization_id: account.organization_id,
    service: "instagram",
    address: account.address,
  };
}

/**
 * Files each comment in its post's publication, which is made the first time
 * a post is commented on, and makes sure its author has a direct conversation
 * (their chat shows their comments, _shared/chat.ts).
 *
 * The account's own comments are filed too: one sent from here is a row
 * already and stays as it is; one written in the Instagram app is filed as
 * sent — an answer under someone's comment, or a comment on the post.
 */
async function commentsToMessages(
  client: SupabaseClient<Database>,
  comments: { entry: InstagramEntry; comment: InstagramComment }[],
  orgAddressMap: Map<string, OrganizationAddressRow>,
): Promise<MessageInsert[]> {
  if (comments.length === 0) return [];

  // The ones that are rows already: sent from here, by the organization the
  // account is in.
  const organizations = [
    ...new Set(
      comments.flatMap(({ entry }) => {
        const account = orgAddressMap.get(entry.id);
        return account ? [account.organization_id] : [];
      }),
    ),
  ];
  const { data: known } = await client
    .from("messages")
    .select("organization_id, external_id")
    .in("organization_id", organizations)
    .eq("service", "instagram")
    .in("external_id", comments.map(({ comment }) => comment.id))
    .throwOnError();

  const rows = new Set(
    known.map((row) => `${row.organization_id}|${row.external_id}`),
  );

  // One post often brings several comments at once.
  const publications = new Map<string, Promise<string>>();

  const filed = await Promise.all(comments.map(async ({ entry, comment }) => {
    const account = orgAddressMap.get(entry.id);

    if (!account) {
      log.warn("No organization address for Instagram comment", {
        organization_address: entry.id,
      });
      return [];
    }

    const own = isOwnComment(entry, comment, account);
    if (own && rows.has(`${account.organization_id}|${comment.id}`)) {
      return [];
    }

    const posts = postAccount(account);
    const key = `${account.address}|${comment.media.id}`;

    if (!publications.has(key)) {
      publications.set(
        key,
        ensurePublication(client, posts, comment.media.id, () =>
          describePost(
            client,
            posts,
            comment.media.id,
            account.decrypted_vault?.access_token,
          )),
      );
    }

    const conversation_id = await publications.get(key)!;

    if (!own) await ensureDirect(client, posts, comment.from.id);

    const content: IncomingMessage = {
      version: "1",
      type: "data",
      kind: "comment",
      data: {},
      text: comment.text,
      ...(comment.parent_id && { re_message_id: comment.parent_id }),
    };

    // Meta stamps comment entries in seconds, messaging events in ms.
    const timestamp = new Date(
      !entry.time
        ? Date.now()
        : entry.time < 1e12
        ? entry.time * 1000
        : entry.time,
    ).toISOString();

    const base = {
      organization_id: account.organization_id,
      conversation_id,
      external_id: comment.id,
      service: "instagram" as const,
      organization_address: account.address,
      timestamp,
    };

    return [
      own
        ? {
          ...base,
          content: content as OutgoingMessage,
          status: { sent: timestamp },
        }
        : {
          ...base,
          sender_address: comment.from.id,
          content,
        },
    ];
  }));

  return filed.flat();
}

/**
 * The account's stories that DMs answer get their publication (the reply
 * names the story's row); a story Graph no longer has is left unnamed.
 */
async function linkStoryReplies(
  client: SupabaseClient,
  replies: {
    account: OrganizationAddressRow;
    storyId: string;
    storyUrl?: string;
  }[],
): Promise<void> {
  await Promise.all(replies.map(async ({ account, storyId, storyUrl }) => {
    const posts = postAccount(account);

    try {
      await ensurePublication(client, posts, storyId, () =>
        describePost(
          client,
          posts,
          storyId,
          account.decrypted_vault?.access_token,
          { kind: "story", cover: storyUrl },
        ));
    } catch (error) {
      log.warn("Could not file the story a DM answers", {
        story_id: storyId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }));
}

/** The post a shared Instagram link names: its shortcode. */
function shortcode(url: string): string | undefined {
  return url.match(/instagram\.com\/(?:p|reels?|tv)\/([^/?#]+)/)?.[1];
}

/**
 * A share of one of the account's posts whose publication we have becomes a
 * forward of the post's row. Instagram names a shared post by its link alone,
 * so a post with no publication yet stays a link card.
 */
async function linkShares(
  client: SupabaseClient<Database>,
  messages: MessageInsert[],
): Promise<void> {
  const shares = messages.flatMap((message) => {
    const content = message.content as IncomingMessage;
    const url = content.kind === "share" && content.type === "data"
      ? (content.data as { url?: string }).url
      : undefined;
    const code = url && shortcode(url);
    return code ? [{ message, code }] : [];
  });

  if (shares.length === 0) return;

  const links = shares.flatMap(({ code }) =>
    ["p", "reel"].map((kind) => `https://www.instagram.com/${kind}/${code}/`)
  );
  // A share links to a post of the organization it was sent to, never to
  // another's.
  const organizations = [
    ...new Set(shares.map(({ message }) => message.organization_id)),
  ];

  const { data: posts } = await client
    .from("messages")
    .select("organization_id, external_id, url:content->data->>url")
    .in("organization_id", organizations)
    .eq("service", "instagram")
    .in("content->>kind", ["post", "reel", "story"])
    .is("sender_address", null)
    .in("content->data->>url", links)
    .throwOnError();

  for (const { message, code } of shares) {
    const post = posts.find((p) =>
      p.organization_id === message.organization_id && p.url &&
      shortcode(p.url) === code
    );

    if (post?.external_id) {
      message.content = {
        ...message.content,
        forwarded: true,
        re_message_id: post.external_id,
      } as IncomingMessage;
    }
  }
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

  const payload = JSON.parse(body) as InstagramWebhookPayload;

  if (payload.object !== "instagram") {
    return new Response("Unexpected object", { status: 400 });
  }

  const orgAddressMap = await buildOrgAddressMap(
    client,
    collectOrgAddresses(payload),
  );

  // Pre-walk events to identify every contact that might need a profile fetch.
  type ContactKey = string; // `${organization_id}|${igsid}`
  type ContactNeed = {
    organization_id: string;
    igsid: string;
    orgAddress: OrganizationAddressRow;
    // A commenter's username, from the comment: the profile of someone who
    // never wrote a DM may not be ours to fetch.
    username?: string;
  };
  const contactNeeds = new Map<ContactKey, ContactNeed>();

  for (const entry of payload.entry) {
    for (const event of extractEvents(entry)) {
      const isEcho = !!event.message?.is_echo;
      const contactAddress = isEcho ? event.recipient.id : event.sender.id;
      const orgAddress = orgAddressMap.get(
        isEcho ? event.sender.id : event.recipient.id,
      );
      if (!orgAddress) continue;

      const key =
        `${orgAddress.organization_id}|${orgAddress.address}|${contactAddress}`;
      if (!contactNeeds.has(key)) {
        contactNeeds.set(key, {
          organization_id: orgAddress.organization_id,
          igsid: contactAddress,
          orgAddress,
        });
      }
    }

    for (const comment of extractComments(entry)) {
      const orgAddress = orgAddressMap.get(entry.id);
      if (!orgAddress || isOwnComment(entry, comment, orgAddress)) continue;

      const key =
        `${orgAddress.organization_id}|${orgAddress.address}|${comment.from.id}`;
      if (!contactNeeds.has(key)) {
        contactNeeds.set(key, {
          organization_id: orgAddress.organization_id,
          igsid: comment.from.id,
          orgAddress,
          username: comment.from.username,
        });
      }
    }
  }

  // Bulk-load existing contacts_addresses rows so the TTL guard can suppress
  // refetches. One SELECT per webhook regardless of the contact count.
  const cache = new Map<ContactKey, InstagramContactAddressExtra>();
  if (contactNeeds.size > 0) {
    const orgIds = Array.from(
      new Set(Array.from(contactNeeds.values()).map((c) => c.organization_id)),
    );
    const igsids = Array.from(
      new Set(Array.from(contactNeeds.values()).map((c) => c.igsid)),
    );

    const { data } = await client
      .from("contacts_addresses")
      .select("organization_id, organization_address, address, service, extra")
      .in("organization_id", orgIds)
      .eq("service", "instagram")
      .in("address", igsids)
      .throwOnError();

    for (const row of data) {
      // Narrow union via the discriminant.
      if (row.service !== "instagram") continue;
      cache.set(
        `${row.organization_id}|${row.organization_address}|${row.address}`,
        row.extra ?? {},
      );
    }
  }

  // Decide which contacts need a Graph fetch (cache miss or stale).
  const now = Date.now();
  const fetchTasks: ContactNeed[] = [];
  for (const c of contactNeeds.values()) {
    const cached = cache.get(
      `${c.organization_id}|${c.orgAddress.address}|${c.igsid}`,
    );
    const fetchedAt = cached?.name_fetched_at
      ? Date.parse(cached.name_fetched_at)
      : 0;
    const stale = !cached?.name_fetched_at ||
      (now - fetchedAt) >= PROFILE_TTL_MS;
    if (stale) fetchTasks.push(c);
  }

  // Fire all Graph fetches in parallel — no awaits inside the event loop.
  const fetchedProfiles = await Promise.all(
    fetchTasks.map(async (c) => {
      const { profile, tokenDead, refused } = await fetchProfile(
        c.igsid,
        c.orgAddress.decrypted_vault?.access_token ?? "",
      );
      const picture = await storePicture(
        client,
        c.organization_id,
        "instagram",
        c.igsid,
        profile?.profile_pic,
      );
      return {
        key:
          `${c.organization_id}|${c.orgAddress.address}|${c.igsid}` as ContactKey,
        contact: c,
        profile,
        picture,
        tokenDead,
        refused,
      };
    }),
  );

  // A 190 here is the earliest signal of a dead token (webhooks keep flowing
  // after a password change); flag each affected connection once so the UI
  // prompts a re-login.
  const deadTokenAddresses = new Map<string, ContactNeed>();
  for (const { contact, tokenDead } of fetchedProfiles) {
    if (tokenDead) {
      deadTokenAddresses.set(
        `${contact.organization_id}|${contact.orgAddress.address}`,
        contact,
      );
    }
  }
  for (const contact of deadTokenAddresses.values()) {
    await flagExpiredToken(
      client,
      contact.organization_id,
      contact.orgAddress.address,
    );
  }

  // Build contacts_addresses upserts. Each fetch task produces one row; the
  // row is also written when the fetch failed (with only `name_fetched_at`)
  // so the next webhook within the TTL doesn't retry, except when the contact
  // is yet to consent (`refused`): then the next webhook asks again.
  const contacts_addresses: ContactAddressInsert[] = [];
  const fetchedAtIso = new Date().toISOString();
  for (const { contact, profile, picture, refused } of fetchedProfiles) {
    const extra: InstagramContactAddressExtra = refused
      ? {}
      : { name_fetched_at: fetchedAtIso };
    if (profile?.name) extra.name = profile.name;
    const username = profile?.username ?? contact.username;
    if (username) extra.username = username;
    if (profile?.profile_pic) {
      extra.profile_picture_url = profile.profile_pic;
    }
    if (picture) extra.picture = picture;
    contacts_addresses.push({
      organization_id: contact.organization_id,
      organization_address: contact.orgAddress.address,
      address: contact.igsid,
      service: "instagram",
      extra,
    });
  }

  // Now iterate events to build messages/statuses. Username resolution has
  // already been persisted (or is being persisted) upstream of the messages
  // upsert below, so nothing here awaits it.
  const messages: MessageInsert[] = [];
  const statuses: MessageInsert[] = [];
  // DMs answering one of the account's stories.
  const storyReplies: {
    account: OrganizationAddressRow;
    storyId: string;
    storyUrl?: string;
  }[] = [];

  for (const entry of payload.entry) {
    for (const event of extractEvents(entry)) {
      const isEcho = !!event.message?.is_echo;
      // Self-messages arrive as echoes (the business messaging its own
      // account) but should surface as inbound so they're handled like a
      // normal DM. Keep echo-style address resolution (org = sender = the
      // business); the only difference below is that they carry a
      // sender_address like any contact-authored row.
      const isSelf = !!event.message?.is_self;
      const organization_address = isEcho
        ? event.sender.id
        : event.recipient.id;
      const contact_address = isEcho ? event.recipient.id : event.sender.id;

      const orgAddressRow = orgAddressMap.get(organization_address);
      if (!orgAddressRow) {
        log.warn("No organization address for Instagram event", {
          organization_address,
        });
        continue;
      }

      const organization_id = orgAddressRow.organization_id;
      const timestamp = new Date(event.timestamp).toISOString();

      // ---- Top-level referral (messaging_referral) — no message attached.
      if (event.referral && !event.message) {
        const refContent: IncomingMessage = {
          version: "1",
          type: "data",
          kind: "referral",
          data: event.referral as InstagramReferral,
        };

        messages.push({
          organization_id,
          external_id: `${entry.id}#referral#${event.timestamp}`,
          service: "instagram",
          organization_address,
          conversation_address: contact_address,
          sender_address: contact_address,
          content: refContent,
          timestamp,
        });
        continue;
      }

      // ---- Postback (icebreaker / CTA button)
      if (event.postback) {
        messages.push({
          organization_id,
          external_id: event.postback.mid,
          service: "instagram",
          organization_address,
          conversation_address: contact_address,
          sender_address: contact_address,
          content: {
            version: "1",
            type: "data",
            kind: "button",
            data: {
              text: event.postback.title,
              payload: event.postback.payload,
            },
            text: event.postback.title,
          },
          timestamp,
        });
        continue;
      }

      // ---- Reaction (insert new row, mirroring WA reaction model)
      if (event.reaction) {
        const emoji = event.reaction.emoji &&
          emojiPresentation(event.reaction.emoji);
        messages.push({
          organization_id,
          external_id: `${event.reaction.mid}#reaction#${event.timestamp}`,
          service: "instagram",
          organization_address,
          conversation_address: contact_address,
          sender_address: contact_address,
          content: {
            version: "1",
            type: "data",
            kind: "reaction",
            // Cross-service reaction shape (see ReactionPart), data-only;
            // unreact events carry no emoji (single reaction per user),
            // hence no name/unicode.
            data: event.reaction.action === "unreact"
              ? { action: "removed" }
              : {
                action: "added",
                name: emoji,
                unicode: emoji,
              },
            re_message_id: event.reaction.mid,
          },
          timestamp,
        });
        continue;
      }

      // ---- Read receipt — merge onto the original outgoing row.
      if (event.read) {
        statuses.push({
          organization_id,
          external_id: event.read.mid,
          service: "instagram",
          organization_address,
          conversation_address: contact_address,
          content: {} as OutgoingMessage, // {} is a no-op under merge_update
          status: { read: timestamp },
        });
        continue;
      }

      // ---- Edit — a row keyed by its message's id: it merges the new `text`
      // into the message, or holds it until the message arrives (keep_edits),
      // and the `edited` status records when it changed. Prior versions are
      // not kept. `num_edit` is dropped: it has no home on a TextPart and
      // merging it into `content` would pollute the text object.
      if (event.message_edit) {
        messages.push({
          organization_id,
          external_id: event.message_edit.mid,
          service: "instagram",
          organization_address,
          conversation_address: contact_address,
          sender_address: contact_address,
          content: {
            version: "1",
            type: "text",
            kind: "text",
            text: event.message_edit.text,
          },
          status: { edited: timestamp },
          timestamp,
        });
        continue;
      }

      // ---- Message (incoming or echo)
      if (event.message) {
        const msg = event.message;

        // Deletion — a `deleted` status on its message's row, as an edit.
        if (msg.is_deleted) {
          statuses.push(
            isEcho && !isSelf
              ? {
                organization_id,
                external_id: msg.mid,
                service: "instagram",
                organization_address,
                conversation_address: contact_address,
                content: {} as OutgoingMessage,
                status: { deleted: timestamp },
              }
              : {
                organization_id,
                external_id: msg.mid,
                service: "instagram",
                organization_address,
                conversation_address: contact_address,
                sender_address: contact_address,
                content: {} as IncomingMessage,
                status: { deleted: timestamp },
              },
          );
          continue;
        }

        const content = instagramMessageToContent(msg);
        if (!content) continue;

        // What we sent is a row already: its echo only confirms it.
        if (isEcho && await sentByUs(client, organization_id, msg.mid)) {
          statuses.push({
            organization_id,
            external_id: msg.mid,
            service: "instagram",
            organization_address,
            conversation_address: contact_address,
            content: {} as OutgoingMessage,
            status: { sent: timestamp },
          });
          continue;
        }

        if (isEcho && !isSelf) {
          messages.push({
            organization_id,
            external_id: msg.mid,
            service: "instagram",
            organization_address,
            conversation_address: contact_address,
            content: content as OutgoingMessage,
            status: { sent: timestamp },
            timestamp,
          });
        } else {
          messages.push({
            organization_id,
            external_id: msg.mid,
            service: "instagram",
            organization_address,
            conversation_address: contact_address,
            sender_address: contact_address,
            content,
            timestamp,
          });

          if (msg.reply_to?.story?.id) {
            storyReplies.push({
              account: orgAddressRow,
              storyId: msg.reply_to.story.id,
              storyUrl: msg.reply_to.story.url,
            });
          }
        }
        continue;
      }

      log.info("Unhandled Instagram event shape", event);
    }
  }

  await linkStoryReplies(client, storyReplies);
  await linkShares(client, messages);

  messages.push(
    ...await commentsToMessages(
      client,
      payload.entry.flatMap((entry) =>
        extractComments(entry).map((comment) => ({ entry, comment }))
      ),
      orgAddressMap,
    ),
  );

  log.info("Webhook processing summary", {
    messages: messages.length,
    statuses: statuses.length,
    contacts_addresses: contacts_addresses.length,
    organizations: Array.from(orgAddressMap.entries()).map((
      [address, row],
    ) => ({
      organization_id: row.organization_id,
      organization_address: address,
    })),
  });

  // Download media (one-step: IG attachment URLs are public CDN URLs, no auth).
  const downloadMediaPromise = Promise.all(
    messages.map(async (message) => {
      const orgAddress = orgAddressMap.get(message.organization_address)!;

      try {
        return await downloadMediaItem({
          organization_id: orgAddress.organization_id,
          message,
          client,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);

        logUnstored(
          "Failed to download IG media, storing a placeholder",
          error,
          {
            message_id: message.external_id,
          },
        );

        return withoutMedia(message, reason);
      }
    }),
  );

  if (contacts_addresses.length > 0) {
    // Already deduped at the Map level (keyed by `${organization_id}|${igsid}`).
    const { error: contactsError } = await client
      .from("contacts_addresses")
      .upsert(contacts_addresses);

    if (contactsError) {
      log.error("Failed to upsert contacts_addresses", {
        error: contactsError,
        contacts_addresses,
      });
      throw contactsError;
    }
  }

  // See WA webhook for the rationale on the upsert pattern: status rows ride
  // alongside messages, with empty content so the merge trigger only updates
  // the status field.
  const patchedMessages = await downloadMediaPromise;

  // A status row (content `{}`) and a message row can carry the same
  // external_id within a single webhook — e.g. an echo plus a read/delete of an
  // earlier message. We upsert statuses and messages in two separate statements
  // rather than deduping: Postgres' ON CONFLICT cannot affect the same row twice
  // in one statement, and a last-wins dedup would drop the complementary half
  // (content vs status) that the merge trigger is meant to combine.
  const upsertBatch = async (label: string, rows: MessageInsert[]) => {
    if (rows.length === 0) return;

    const { error } = await client
      .from("messages")
      .upsert(rows, { onConflict: "organization_id,external_id" });

    if (error) {
      log.error(`Failed to upsert ${label}`, { error, count: rows.length });
      throw error;
    }

    log.info(`Persisted ${label}`, { count: rows.length });
  };

  // Statuses first so a status-only row exists for the content row to merge
  // onto; within a conflicting pair either order yields the same merged result.
  await upsertBatch("statuses", statuses);
  await upsertBatch("messages", patchedMessages.map(arm));

  return new Response();
}
