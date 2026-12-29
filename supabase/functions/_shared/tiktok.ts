// Minimal TikTok API for Business client: the TikTok account holder OAuth
// (tt_user), the account profile, the Business Messaging calls and the
// comments on the account's posts.
//
// Every response comes in one envelope — `{ code, message, request_id, data }`
// — and a refusal is a non-zero `code`, usually on an HTTP 200.
import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "./logger.ts";
import { retrying } from "./media.ts";
import { clearDeadToken } from "./connections.ts";
import { splitScopes } from "./scopes.ts";
import type { Json } from "./db_types.ts";
import type {
  OrganizationAddressIssue,
  OrganizationAddressVault,
  TikTokOrganizationAddressExtra,
} from "./types/extra_types.ts";

const API_URL = "https://business-api.tiktok.com/open_api/v1.3";
const AUTHORIZE_URL = "https://www.tiktok.com/v2/auth/authorize";

const APP_ID = Deno.env.get("TIKTOK_APP_ID") ?? "";
const APP_SECRET = Deno.env.get("TIKTOK_APP_SECRET") ?? "";

/**
 * Scopes requested on authorize. The developer portal's "TikTok account holder
 * authorization URL" shows which ones the app was granted; one it lacks goes in
 * TIKTOK_TEST_SCOPES, which leaves it to test accounts. Business Messaging's
 * own (message.list.read, message.list.send, message.list.manage) aren't here:
 * our app has no approval for it.
 */
export const { scopes: SCOPES, test_scopes: TEST_SCOPES } = splitScopes(
  [
    "user.info.basic",
    "user.info.username",
    "user.info.stats",
    "user.info.profile",
    "user.account.type",
    "user.insights",
    "video.list",
    "video.insights",
    "comment.list",
    "comment.list.manage",
    "video.publish",
    "video.upload",
    "biz.spark.auth",
    "discovery.search.words",
  ],
  Deno.env.get("TIKTOK_TEST_SCOPES"),
);

export class TikTokError extends Error {
  /** The envelope's code when TikTok answered; absent on a transport error. */
  code?: number;
  /** The HTTP status, when the response was not a 200. */
  status?: number;

  constructor(
    message: string,
    options?: { code?: number; status?: number; cause?: unknown },
  ) {
    super(message, { cause: options?.cause });
    this.name = "TikTokError";
    this.code = options?.code;
    this.status = options?.status;
  }
}

/**
 * Throttling, per TikTok's return codes: app-level (40016, 40100),
 * advertiser-level (40133) and field-level (40132).
 */
const RATE_LIMIT_CODES = new Set([40016, 40100, 40132, 40133]);

/**
 * Whether TikTok refused the access token as incorrect or revoked (40105) —
 * the owner took the authorization back, and only a re-login helps.
 */
export function isDeadToken(error: unknown): boolean {
  return error instanceof TikTokError && error.code === 40105;
}

/**
 * Whether TikTok asked us to slow down — a reason to try again later, never a
 * verdict on the token or the message.
 */
export function isRateLimited(error: unknown): boolean {
  return error instanceof TikTokError &&
    (error.status === 429 ||
      (error.code !== undefined && RATE_LIMIT_CODES.has(error.code)));
}

/**
 * Whether trying again later may work: throttled, TikTok down, or out of
 * reach (fetch's TypeError).
 */
export function isTransient(error: unknown): boolean {
  return isRateLimited(error) ||
    error instanceof TypeError ||
    (error instanceof TikTokError && error.code === undefined &&
      (error.status === undefined || error.status >= 500));
}

type Envelope<T> = {
  code: number;
  message: string;
  request_id?: string;
  data?: T;
};

/**
 * Quotes the ids TikTok writes as bare numbers (comments' and posts', 19
 * digits, past what a JSON number keeps exact) so they parse as strings:
 * each id field, and each id in a published post's `post_ids`. Inside a
 * serialized `content` the quotes are escaped, and so are the ones it adds.
 */
export function quoteIds(json: string): string {
  return json
    .replace(
      /(\\?")(comment_id|parent_comment_id|video_id|item_id)\1(\s*:\s*)(\d+)/g,
      "$1$2$1$3$1$4$1",
    )
    .replace(
      /(\\?")post_ids\1(\s*:\s*)\[([^\]]*)\]/g,
      (_, quote: string, colon: string, ids: string) =>
        `${quote}post_ids${quote}${colon}[${
          ids.replace(/(^|,)(\s*)(\d+)/g, `$1$2${quote}$3${quote}`)
        }]`,
    );
}

/**
 * Calls an API for Business endpoint. A body makes it a JSON POST, a form a
 * multipart one; `query` values that are not strings go JSON-encoded, as
 * TikTok expects for list parameters (`fields=["username"]`).
 */
export async function tiktokApi<T>(
  path: string,
  options: {
    access_token?: string;
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
    form?: FormData;
  } = {},
): Promise<T> {
  const url = new URL(`${API_URL}${path}`);

  for (const [key, value] of Object.entries(options.query ?? {})) {
    url.searchParams.set(
      key,
      typeof value === "string" ? value : JSON.stringify(value),
    );
  }

  const response = await fetch(url, {
    method: options.body || options.form ? "POST" : "GET",
    headers: {
      ...(options.body && { "Content-Type": "application/json" }),
      ...(options.access_token && { "Access-Token": options.access_token }),
    },
    body: options.body ? JSON.stringify(options.body) : options.form,
    // The token rides in a header a cross-origin redirect would carry along.
    redirect: "error",
  });

  const envelope = await response.text()
    .then((text) => JSON.parse(quoteIds(text)) as Envelope<T>)
    .catch(() => null);

  if (!response.ok || !envelope) {
    const said = envelope?.message
      ? `: ${envelope.message} (code ${envelope.code})`
      : "";

    throw new TikTokError(
      `TikTok ${path} answered HTTP ${response.status}${said}`,
      {
        code: envelope?.code,
        status: response.status,
        cause: envelope ?? undefined,
      },
    );
  }

  if (envelope.code !== 0) {
    throw new TikTokError(
      `TikTok ${path}: ${envelope.message} (code ${envelope.code})`,
      { code: envelope.code, cause: envelope },
    );
  }

  return envelope.data as T;
}

/** What tt_user/oauth2/token and tt_user/oauth2/refresh_token return. */
export type TikTokToken = {
  open_id: string;
  access_token: string;
  expires_in: number; // seconds (~24 hours)
  refresh_token: string;
  refresh_token_expires_in?: number; // seconds (~1 year)
  scope?: string | string[];
  token_type?: string;
};

function credentials() {
  if (!APP_ID || !APP_SECRET) {
    throw new TikTokError(
      "TIKTOK_APP_ID or TIKTOK_APP_SECRET environment variable not set",
    );
  }

  return { client_id: APP_ID, client_secret: APP_SECRET };
}

/**
 * Composes the TikTok account holder authorize URL. TikTok redirects back to
 * `redirect_uri` with a `code`; `state` guards it against CSRF. `test` is a
 * test account's login, asked for TEST_SCOPES too.
 */
export function buildAuthorizeUrl(
  redirect_uri: string,
  state?: string,
  test = false,
) {
  const { client_id } = credentials();
  const scopes = test ? [...SCOPES, ...TEST_SCOPES] : SCOPES;

  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_key", client_id);
  url.searchParams.set("scope", scopes.join(","));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirect_uri);
  if (state) url.searchParams.set("state", state);

  return url.toString();
}

/** Exchanges an authorization code (valid an hour, once) for tokens. */
export async function exchangeCode(
  code: string,
  redirect_uri: string,
): Promise<TikTokToken> {
  return await tiktokApi<TikTokToken>("/tt_user/oauth2/token/", {
    body: {
      ...credentials(),
      grant_type: "authorization_code",
      auth_code: code,
      redirect_uri,
    },
  });
}

export async function refreshToken(
  refresh_token: string,
): Promise<TikTokToken> {
  return await tiktokApi<TikTokToken>("/tt_user/oauth2/refresh_token/", {
    body: {
      ...credentials(),
      grant_type: "refresh_token",
      refresh_token,
    },
  });
}

/** Revokes the account's authorization of the app. */
export async function revokeToken(access_token: string): Promise<void> {
  await tiktokApi("/tt_user/oauth2/revoke/", {
    body: { ...credentials(), access_token },
  });
}

export type TikTokProfile = {
  username?: string;
  display_name?: string;
  bio_description?: string;
  profile_image?: string;
};

export async function getProfile(
  open_id: string,
  access_token: string,
): Promise<TikTokProfile> {
  return await tiktokApi<TikTokProfile>("/business/get/", {
    access_token,
    query: {
      business_id: open_id,
      fields: ["username", "display_name", "bio_description", "profile_image"],
    },
  });
}

/** An account's token keys, in extra and in the vault, as a fresh token sets them. */
export function tokenFields(
  token: TikTokToken,
  previous_refresh_token?: string,
): { extra: TikTokOrganizationAddressExtra; vault: OrganizationAddressVault } {
  const now = Date.now();
  const scopes = Array.isArray(token.scope)
    ? token.scope.map(String)
    : token.scope
    ? token.scope.split(",")
    : undefined;

  return {
    extra: {
      token_expires_at: new Date(now + token.expires_in * 1000).toISOString(),
      ...(token.refresh_token_expires_in && {
        refresh_token_expires_at: new Date(
          now + token.refresh_token_expires_in * 1000,
        ).toISOString(),
      }),
      token_refreshed_at: new Date(now).toISOString(),
      ...(scopes && { scopes }),
    },
    vault: {
      access_token: token.access_token,
      refresh_token: token.refresh_token || previous_refresh_token,
    },
  };
}

/** An account as ensureFreshToken reads it: selected with its decrypted_vault. */
export type TikTokAccount = {
  organization_id: string;
  address: string;
  extra: Json | null;
  decrypted_vault: OrganizationAddressVault | null;
};

/**
 * Flags a connected account whose authorization died — the refresh token
 * expired after a year, or the owner revoked it — so the account's members
 * are told to connect it again. The row stays connected, and gives its place
 * under the connections cap back until the re-login. Flagging it again is a
 * no-op for the email (see notify_address_issue).
 */
export async function flagExpiredToken(
  client: SupabaseClient,
  organization_id: string,
  address: string,
): Promise<void> {
  log.error(`TikTok authorization dead for ${address}; flagging it expired`);

  const issue: OrganizationAddressIssue = { reason: "expired" };

  await client
    .from("organizations_addresses")
    .update({ issue })
    .eq("organization_id", organization_id)
    .eq("service", "tiktok")
    .eq("address", address)
    .eq("status", "connected")
    .throwOnError();
}

/**
 * Returns a usable access token for an account, refreshing (and persisting)
 * it first when it expires within `thresholdMs`. TikTok refusing the refresh
 * once the access token has lapsed means only a re-login helps, and the
 * account is flagged expired; while the token still has time, a refusal is
 * left to the next attempt, and so is being throttled, whenever it happens.
 */
export async function ensureFreshToken(
  client: SupabaseClient,
  { organization_id, address, extra, decrypted_vault }: TikTokAccount,
  thresholdMs = 60 * 1000,
): Promise<string> {
  const { token_expires_at } = (extra ?? {}) as TikTokOrganizationAddressExtra;
  const { access_token, refresh_token } = decrypted_vault ?? {};

  if (!access_token || !refresh_token) {
    // Not TikTok's answer: nothing to send it with until someone reconnects.
    throw new Error(`TikTok account ${address} holds no token`);
  }

  const expiresAt = token_expires_at ? Date.parse(token_expires_at) : 0;

  if (expiresAt - Date.now() > thresholdMs) return access_token;

  try {
    const token = await refreshToken(refresh_token);

    // extra and vault merge: the untouched keys stay. Kept whatever the
    // flag's fate: the refresh token may be spent.
    await client
      .from("organizations_addresses")
      .update(tokenFields(token, refresh_token))
      .eq("organization_id", organization_id)
      .eq("service", "tiktok")
      .eq("address", address)
      .throwOnError();

    // A token that refreshes is alive.
    await clearDeadToken(client, organization_id, "tiktok", address);

    return token.access_token;
  } catch (error) {
    if (
      error instanceof TikTokError && error.code !== undefined &&
      !isRateLimited(error) && expiresAt <= Date.now()
    ) {
      await flagExpiredToken(client, organization_id, address);
    }

    throw error;
  }
}

// Business Messaging

/** What /business/message/send/ takes beside business_id and recipient. */
export type TikTokSendBody =
  | {
    message_type: "TEXT";
    text: { body: string };
    referenced_message_info?: { referenced_message_id: string };
  }
  | { message_type: "IMAGE"; image: { media_id: string } }
  | { message_type: "SHARE_POST"; share_post: { item_id: string } }
  | { message_type: "SENDER_ACTION"; sender_action: "TYPING" | "MARK_READ" };

/**
 * Sends to a conversation. The message id is empty for a sender action, which
 * sends nothing.
 */
export async function sendMessage(
  business_id: string,
  conversation_id: string,
  access_token: string,
  body: TikTokSendBody,
): Promise<string | undefined> {
  const data = await tiktokApi<{ message?: { message_id?: string } }>(
    "/business/message/send/",
    {
      access_token,
      body: {
        business_id,
        recipient_type: "CONVERSATION",
        recipient: conversation_id,
        ...body,
      },
    },
  );

  return data?.message?.message_id || undefined;
}

/** Uploads an image (JPG or PNG, up to 3 MB) and returns its media_id. */
export async function uploadImage(
  business_id: string,
  access_token: string,
  file: Blob,
  name: string,
): Promise<string> {
  const form = new FormData();
  form.append("business_id", business_id);
  form.append("media_type", "IMAGE");
  form.append("file", file, name);

  const data = await tiktokApi<{ media_id?: string }>(
    "/business/message/media/upload/",
    { access_token, form },
  );

  if (!data?.media_id) {
    throw new TikTokError("TikTok media upload returned no media_id", {
      cause: data,
    });
  }

  return data.media_id;
}

/**
 * Downloads an image or a video a message carries. TikTok hands out a URL,
 * valid a day, that answers only with the access token in `x-user`.
 */
export async function downloadMedia(
  access_token: string,
  media: {
    business_id: string;
    conversation_id: string;
    message_id: string;
    media_id: string;
    media_type: "IMAGE" | "VIDEO";
  },
): Promise<Blob> {
  const data = await retrying(() =>
    tiktokApi<{ download_url?: string }>(
      "/business/message/media/download/",
      { access_token, body: media },
    )
  );

  if (!data?.download_url) {
    throw new TikTokError("TikTok media download returned no URL", {
      cause: data,
    });
  }

  const response = await retrying(() =>
    fetch(data.download_url!, {
      headers: { "x-user": access_token },
      redirect: "error",
    })
  );

  if (!response.ok) {
    throw new TikTokError(
      `TikTok media download answered HTTP ${response.status}`,
      { status: response.status },
    );
  }

  return await response.blob();
}

/** A conversation's participant, as /business/message/content/list/ has it. */
export type TikTokParticipant = {
  role?: string;
  id?: string;
  display_name?: string;
  profile_image?: string;
};

/** The participants of a conversation: the business and the customer. */
export async function listParticipants(
  business_id: string,
  conversation_id: string,
  access_token: string,
): Promise<TikTokParticipant[]> {
  const data = await tiktokApi<{ participants?: TikTokParticipant[] }>(
    "/business/message/content/list/",
    { access_token, query: { business_id, conversation_id } },
  );

  return data?.participants ?? [];
}

// Comments

/** A comment, or a reply under one, as /business/comment/list/ has it. */
export type TikTokComment = {
  comment_id?: string;
  video_id?: string;
  /** Replies only: the comment it sits under. */
  parent_comment_id?: string;
  unique_identifier?: string;
  create_time?: string; // seconds
  text?: string;
  /** Its picture, when it is one. A sticker comes without it, or any text. */
  image_url?: string;
  /** Whether the account itself wrote it. */
  owner?: boolean;
  status?: "PUBLIC" | "HIDDEN";
  username?: string;
  display_name?: string;
  profile_image?: string; // expires
};

/** One comment or reply on one of the account's posts. */
export async function getComment(
  business_id: string,
  video_id: string,
  comment_id: string,
  access_token: string,
): Promise<TikTokComment | undefined> {
  const data = await tiktokApi<{ comments?: TikTokComment[] }>(
    "/business/comment/list/",
    {
      access_token,
      query: { business_id, video_id, comment_ids: [comment_id] },
    },
  );

  return data?.comments?.[0];
}

/** A post of the account's, as /business/video/list/ has it. */
export type TikTokVideo = {
  item_id?: string;
  create_time?: string | number; // seconds
  share_url?: string;
  caption?: string;
  thumbnail_url?: string; // expires
};

/** One of the account's posts, videos and photos alike. */
export async function getVideo(
  business_id: string,
  video_id: string,
  access_token: string,
): Promise<TikTokVideo | undefined> {
  const data = await tiktokApi<{ videos?: TikTokVideo[] }>(
    "/business/video/list/",
    {
      access_token,
      query: {
        business_id,
        fields: [
          "item_id",
          "create_time",
          "share_url",
          "caption",
          "thumbnail_url",
        ],
        filters: { video_ids: [video_id] },
      },
    },
  );

  return data?.videos?.[0];
}

/**
 * Answers a comment in public, under it (text up to 1,200 characters), and
 * returns the reply's comment id. Not idempotent: each call posts a reply.
 */
export async function replyToComment(
  business_id: string,
  video_id: string,
  comment_id: string,
  text: string,
  access_token: string,
): Promise<string | undefined> {
  const data = await tiktokApi<{ comment_id?: string }>(
    "/business/comment/reply/create/",
    { access_token, body: { business_id, video_id, comment_id, text } },
  );

  return data?.comment_id || undefined;
}

/**
 * Comments on one of the account's posts (text up to 1,200 characters), and
 * returns the comment's id. Not idempotent: each call posts a comment.
 */
export async function commentOnPost(
  business_id: string,
  video_id: string,
  text: string,
  access_token: string,
): Promise<string | undefined> {
  const data = await tiktokApi<{ comment_id?: string }>(
    "/business/comment/create/",
    { access_token, body: { business_id, video_id, text } },
  );

  return data?.comment_id || undefined;
}

/**
 * Likes a comment, or a reply, on one of the account's posts, or takes the
 * like back.
 */
export async function likeComment(
  business_id: string,
  comment_id: string,
  action: "LIKE" | "UNLIKE",
  access_token: string,
): Promise<void> {
  await tiktokApi(
    "/business/comment/like/",
    { access_token, body: { business_id, comment_id, action } },
  );
}

/**
 * The app's webhook subscriptions: DMs (DIRECT_MESSAGE) and comments on the
 * accounts' posts (COMMENT). Each is one per app, not per account: every
 * authorized account's events go there.
 */
export const WEBHOOK_EVENT_TYPES = ["DIRECT_MESSAGE", "COMMENT"] as const;

export type TikTokWebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/**
 * Points one of the app's webhook subscriptions at `callback_url`. A COMMENT
 * one takes no post list, so it covers every post of every account.
 */
export async function updateWebhook(
  event_type: TikTokWebhookEventType,
  callback_url: string,
) {
  const { client_id, client_secret } = credentials();

  return await tiktokApi<unknown>("/business/webhook/update/", {
    body: {
      app_id: client_id,
      secret: client_secret,
      event_type,
      callback_url,
    },
  });
}

/** One of the app's webhook subscriptions, as /business/webhook/list/ has it. */
export type TikTokWebhook = {
  app_id?: string;
  event_type?: string;
  /** Absent while the subscription points nowhere. */
  callback_url?: string;
  item_list?: string[];
};

export async function getWebhook(
  event_type: TikTokWebhookEventType,
): Promise<TikTokWebhook | undefined> {
  const { client_id, client_secret } = credentials();

  return await tiktokApi<TikTokWebhook>("/business/webhook/list/", {
    query: {
      app_id: client_id,
      secret: client_secret,
      event_type,
    },
  });
}

/** Where this deployment takes TikTok's webhooks. */
export function webhookUrl(): string {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/tiktok-webhook`;
}

/**
 * Points the app's webhook subscriptions that point nowhere at this
 * deployment, and returns the ones it pointed. One that points somewhere is
 * left alone: a host in front of the functions, or another deployment of the
 * same app; moving it is updateWebhook's job. Does nothing without the app's
 * credentials, or at an address TikTok can't call (not https: a local stack,
 * a self-hosted one whose SUPABASE_URL is internal).
 */
export async function ensureWebhooks(): Promise<TikTokWebhookEventType[]> {
  const callback_url = webhookUrl();

  if (!APP_ID || !APP_SECRET || !callback_url.startsWith("https://")) {
    return [];
  }

  const pointed: TikTokWebhookEventType[] = [];

  for (const event_type of WEBHOOK_EVENT_TYPES) {
    if ((await getWebhook(event_type))?.callback_url) continue;

    await updateWebhook(event_type, callback_url);
    pointed.push(event_type);
  }

  if (pointed.length) {
    log.info("Pointed the TikTok webhooks here", { pointed, callback_url });
  }

  return pointed;
}

/**
 * Verifies a webhook's `TikTok-Signature: t=<seconds>,s=<hex>`, the
 * HMAC-SHA256 of `${t}.${body}` under the app secret, and that it was signed
 * within `toleranceSec` — the timestamp is signed, so bounding its age is
 * what stops a replay.
 */
export async function verifySignature(
  body: string,
  header: string | null,
  toleranceSec = 300,
): Promise<boolean> {
  if (!header || !APP_SECRET) return false;

  let timestamp: number | undefined;
  const signatures: string[] = [];

  for (const element of header.split(",")) {
    const [key, value] = element.split("=", 2).map((v) => v?.trim());
    if (key === "t" && /^\d+$/.test(value ?? "")) timestamp = Number(value);
    if (key === "s" && value) signatures.push(value.toLowerCase());
  }

  if (timestamp === undefined || signatures.length === 0) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`${timestamp}.${body}`),
    ),
  );
  const expected = Array.from(digest)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  // Constant-time over equal lengths.
  const matches = signatures.some((signature) => {
    if (signature.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
      diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
    }
    return diff === 0;
  });

  return matches &&
    Math.abs(Date.now() / 1000 - timestamp) <= toleranceSec;
}
