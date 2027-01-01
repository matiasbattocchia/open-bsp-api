import ky from "ky";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decodeBase64 } from "jsr:@std/encoding/base64";
import { encodeBase64Url } from "jsr:@std/encoding/base64url";
import { crypto as streamingCrypto } from "@std/crypto";
import { isQuotaError } from "./connections.ts";
import * as log from "./logger.ts";
import { APP_URL } from "./urls.ts";
import type { MessageInsert } from "./types/database_types.ts";
import type { IncomingMessage } from "./types/message_types.ts";
import type { IncomingStatus } from "./types/status_types.ts";

const SIGNED_URL_EXPIRATION_SECONDS = 3600; // 1 hour
const BASE_URI = "internal://media";

export const MAX_STORAGE_UPLOAD_SIZE = parseInt(
  Deno.env.get("MAX_STORAGE_UPLOAD_SIZE") || String(50 * 1000 * 1000),
); // 50 MB default (Supabase free tier)

export async function fetchMedia(url: string, token?: string) {
  return await ky(url, {
    method: "GET",
    headers: {
      ...(token && {
        Authorization: `Bearer ${token}`,
      }),
    },
  }).blob();
}

/** fetch rejects with a TypeError when no answer came back at all. */
const unanswered = (error: unknown) => error instanceof TypeError;

/**
 * Runs a download again after a network error (a dropped connection, a DNS
 * blip), twice, waiting a little longer each time: a medium lost to a blip
 * becomes a placeholder for good, while the service still holds it. A
 * service's own answer, an error status included, is not retried, unless
 * `passing` says that it may go away.
 */
export async function retrying<T>(
  transfer: () => Promise<T>,
  passing: (error: unknown) => boolean = unanswered,
): Promise<T> {
  for (let attempt = 1;; attempt++) {
    try {
      return await transfer();
    } catch (error) {
      if (attempt > 2 || !passing(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
}

/**
 * Whether our own storage failed, a 5xx or no answer (an error with no
 * status), and not refused: a plan's full storage is a refusal, whatever its
 * status.
 */
const storageFailed = (error: unknown) =>
  ((error as { status?: number }).status ?? 500) >= 500 && !isQuotaError(error);

export function base64ToBlob(base64: string, mime_type?: string) {
  const buffer = decodeBase64(base64);
  // @ts-ignore: Uint8Array<ArrayBufferLike> is valid as BlobPart at runtime
  return new Blob([buffer], { type: mime_type || "application/octet-stream" });
}

/**
 * The folders under `organizations/<org>/` that hold files named by the
 * SHA-256 of their bytes, each removed by storage-gc once nothing holds it:
 * - attachments: what a message carries, a contact's or a member's file, a
 *   post's medium or cover;
 * - artifacts: what AI makes, the preprocessor's transcripts and tables, an AI
 *   agent's query results, the files its tools return;
 * - pictures: the profile pictures of accounts and contacts.
 *
 * The organization's own files, `files/<name>`, come only through the API and
 * stay until deleted.
 */
export type StorageFolder = "attachments" | "artifacts" | "pictures";

export async function uploadToStorage(
  client: SupabaseClient,
  organization_id: string,
  folder: StorageFolder,
  file: Blob,
  name?: string,
) {
  // Named after its bytes: the same file is stored once. Hashed as it streams,
  // so the file is held in memory once, whatever its size.
  const hashBuffer = await streamingCrypto.subtle.digest(
    "SHA-256",
    file.stream(),
  );
  const file_hash = encodeBase64Url(hashBuffer);

  const key = `/organizations/${organization_id}/${folder}/${file_hash}`;

  await retrying(async () => {
    const { error } = await client.storage.from("media").upload(key, file, {
      upsert: true,
      metadata: { name },
    });

    if (error) {
      throw error;
    }
  }, storageFailed);

  return BASE_URI + key;
}

// A cover a browser can show; one in another format is left out.
const THUMBNAIL_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const MAX_THUMBNAIL_SIZE = 5 * 1000 * 1000;

/**
 * An image a browser shows, downloaded from a service's link: undefined, and
 * logged, when the link fails or it isn't one (another type, too big). The
 * headers decide before the body is read: a video is not downloaded at all.
 */
async function downloadImage(
  url: string,
  what: string,
  details: Record<string, unknown>,
): Promise<Blob | undefined> {
  const response = await fetch(url);
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  const length = Number(response.headers.get("content-length") ?? 0);

  if (!response.ok) {
    await response.body?.cancel();
    log.warn(`Could not download ${what}`, {
      ...details,
      status: response.status,
    });
    return;
  }

  if (!type || !THUMBNAIL_TYPES.has(type) || length > MAX_THUMBNAIL_SIZE) {
    await response.body?.cancel();
    log.info(
      `${what[0].toUpperCase()}${what.slice(1)} is not an image to keep`,
      {
        ...details,
        type,
        length,
      },
    );
    return;
  }

  const file = new Blob([await response.arrayBuffer()], { type });
  return file.size > MAX_THUMBNAIL_SIZE ? undefined : file;
}

/**
 * A post's cover, or a comment's picture, as a stored file: a copy of what the
 * service links, named after its bytes like every stored file, kept when the
 * row is made (a cover's link expires). Best effort: undefined when there is
 * none to keep (no link, or not an image a browser shows) or it could not be
 * stored, and the post or the comment goes without it.
 */
export async function storePostImage(
  client: SupabaseClient,
  organization_id: string,
  service: "instagram" | "tiktok",
  what: "cover" | "comment",
  item_id: string,
  url: string | undefined,
): Promise<{ uri: string; mime_type: string; size: number } | undefined> {
  if (!url) return;
  const details = { organization_id, service, item_id };
  const name = what === "cover" ? "a post's cover" : "a comment's picture";

  try {
    const file = await downloadImage(url, name, details);
    if (!file) return;

    const uri = await uploadToStorage(
      client,
      organization_id,
      "attachments",
      file,
    );
    return { uri, mime_type: file.type, size: file.size };
  } catch (error) {
    logUnstored(`Could not store ${name}`, error, details);
  }
}

/**
 * A profile picture, a contact's or the account's own, as a stored file. The
 * services link it at a URL that expires within days, so each profile read
 * keeps a copy, named after its bytes: a picture read again is the same file
 * at the same URI, a new one is a new URI. Best effort: undefined when there
 * is no picture to keep or it could not be stored, and the profile keeps the
 * one before.
 */
export async function storePicture(
  client: SupabaseClient,
  organization_id: string,
  service: "instagram" | "tiktok" | "whatsapp",
  address: string,
  url: string | undefined,
): Promise<string | undefined> {
  if (!url) return;
  const details = { organization_id, service, address };

  try {
    const file = await downloadImage(url, "a profile picture", details);
    if (!file) return;

    return await uploadToStorage(client, organization_id, "pictures", file);
  } catch (error) {
    logUnstored("A profile picture was not stored", error, details);
  }
}

/**
 * Logs why a medium's bytes were not stored. A full storage quota is the plan
 * at work, which the organization hears of by email, so it logs as info;
 * anything else (a failed download, the service refusing) may need a look.
 */
export function logUnstored(
  message: string,
  error: unknown,
  details: Record<string, unknown>,
) {
  (isQuotaError(error) ? log.info : log.warn)(message, {
    error: error instanceof Error ? error.message : String(error),
    ...details,
  });
}

/**
 * What an inbound medium becomes when its bytes could not be stored — a failed
 * download, a file over the upload limit, a full storage quota: a
 * media_placeholder, the shape the Cloud API itself sends for media it cannot
 * hand over. Every service that downloads media degrades this way, so a
 * FilePart always means stored bytes.
 *
 * Everything else the message said survives (caption, mentions, reply
 * context), and so does what is known about the medium: `file` minus the
 * `uri`, which held the service's own reference and is the one thing missing.
 *
 * The reason goes in `status.errors`, merged into the status the row already
 * states, so the writer's arming decision survives the failure — a history
 * replay's empty status, Slack's explicit `pending`. A row that stated none
 * ends up stating one, which leaves it unarmed, as the bridge's are.
 */
export function withoutMedia(
  message: MessageInsert,
  reason: string,
): MessageInsert {
  if (message.content.type !== "file") {
    return message;
  }

  return {
    ...message,
    content: partWithoutMedia(message.content) as IncomingMessage,
    status: {
      ...message.status,
      errors: [reason],
    } as IncomingStatus,
  };
}

/**
 * A file part whose bytes were not stored, as a `media_placeholder` part: the
 * rest of it stays, and so does what is known about its file, without the
 * `uri`. A whole message (withoutMedia), or one file of a bundle.
 */
export function partWithoutMedia<
  P extends { type: string; kind: string; file: { uri: string } },
>(part: P) {
  const {
    type: _type,
    kind: _kind,
    file: { uri: _uri, ...file },
    ...rest
  } = part;

  return {
    ...rest,
    type: "data" as const,
    kind: "media_placeholder" as const,
    data: {},
    file,
  };
}

export async function downloadFromStorage(client: SupabaseClient, uri: string) {
  // Extract the storage key from the internal uri format
  // Example: "internal://media/org/contact/file" -> "org/contact/file"
  const key = uri.replace(BASE_URI, "");

  const { data, error } = await client.storage.from("media").download(key);

  if (error) {
    throw error;
  }

  return data;
}

export async function createSignedUrl(client: SupabaseClient, uri: string) {
  const key = uri.replace(BASE_URI, "");

  const { data, error } = await client.storage
    .from("media")
    .createSignedUrl(key, SIGNED_URL_EXPIRATION_SECONDS);

  if (error) {
    throw error;
  }

  return data.signedUrl;
}

/**
 * Whether a file's uri is an external URL, which services fetch as it is.
 * Stored files (`internal://media/...`) need a signed link first.
 */
export function isExternalUri(uri: string): boolean {
  return uri.startsWith("http://") || uri.startsWith("https://");
}

/**
 * A message file's URL a service can fetch: an external one as it is, a
 * stored one as a time-limited signed Storage link.
 */
export async function resolveMediaUrl(
  client: SupabaseClient,
  uri: string,
): Promise<string> {
  return isExternalUri(uri) ? uri : await createSignedUrl(client, uri);
}

/**
 * The same, on the app's domain (APP_URL/media), for services that fetch media
 * only from a domain they verified: TikTok, publishing a post. The app
 * (open-bsp-ui's functions/media, on Cloudflare Pages) forwards the signed
 * link to Storage.
 */
export async function resolveAppMediaUrl(
  client: SupabaseClient,
  uri: string,
): Promise<string> {
  if (isExternalUri(uri)) return uri;

  const signed = new URL(await createSignedUrl(client, uri));
  const [, path] = signed.pathname.split("/storage/v1/object/sign/media/");

  return `${APP_URL}/media/${path}${signed.search}`;
}

// Extension → mime, for external URLs only. Deliberately small: its one job
// is steering the media KIND (audio/image/video, else document) that callers
// derive from the mime prefix — dispatchers pick the send endpoint by kind.
const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  opus: "audio/opus",
  amr: "audio/amr",
  wav: "audio/wav",
  pdf: "application/pdf",
};

/**
 * External (http/https) URIs are first-class file references and are never
 * touched: the WhatsApp and Instagram dispatchers send them as `link` — the
 * receiving service fetches the URL itself. Metadata is derived from the URL
 * string alone; an unknown extension means octet-stream, i.e. kind
 * `document`.
 */
export function getExternalFileMetadata(uri: string) {
  const name = new URL(uri).pathname.split("/").pop() || undefined;
  const extension = name?.split(".").pop()?.toLowerCase();

  return {
    mime_type: (extension && MIME_BY_EXTENSION[extension]) ||
      "application/octet-stream",
    uri,
    name,
    size: undefined as number | undefined,
  };
}

/**
 * What is known of a file by its uri. An agent can name a stored one that
 * isn't there, which is `missing`: the caller tells it so, as there is nothing
 * to send.
 */
export type FileMetadata = {
  mime_type: string;
  uri: string;
  name?: string;
  size?: number;
  missing?: true;
};

export async function getFileMetadata(
  client: SupabaseClient,
  uri: string,
): Promise<FileMetadata> {
  if (uri.startsWith("http://") || uri.startsWith("https://")) {
    return getExternalFileMetadata(uri);
  }

  const key = uri.replace(BASE_URI + "/", "");

  const { data } = await client
    .schema("storage")
    .from("objects")
    .select("name, metadata, user_metadata")
    .eq("name", key)
    .eq("bucket_id", "media")
    .maybeSingle()
    .throwOnError();

  if (!data) {
    return { mime_type: "application/octet-stream", uri, missing: true };
  }

  return {
    mime_type: data.metadata.mimetype as string,
    uri,
    name: data.user_metadata?.name as string | undefined,
    size: data.metadata.size as number,
  };
}
