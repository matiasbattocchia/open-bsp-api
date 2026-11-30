import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { resolveAppMediaUrl } from "../_shared/media.ts";
import {
  claimPost,
  commitPost,
  PublishError,
  releasePost,
  saveContainer,
} from "../_shared/publish.ts";
import type { MessageRow, PostPart } from "../_shared/supabase.ts";
import { tiktokApi } from "../_shared/tiktok.ts";

/**
 * How long a run waits for TikTok to fetch and publish a post before leaving
 * it to the sweep's next pass. TikTok fetches the file, publishes it, and
 * names the post a while later (minutes, at times): the wait covers the
 * usual case within an edge function's life.
 */
const WAIT_MS = 4 * 60 * 1000;

/** Between status checks: quick at first, then sparing. */
const POLL_MS = [3_000, 5_000, 10_000, 20_000];

// What TikTok publishes, by the medium's type.
const VIDEO_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm"]);
const PHOTO_TYPES = new Set(["image/jpeg", "image/webp"]);

type PublishStatus = {
  status:
    | "PROCESSING_DOWNLOAD"
    | "PUBLISH_COMPLETE"
    | "FAILED"
    | "SEND_TO_USER_INBOX";
  post_ids?: string[];
  reason?: string;
};

/**
 * Publishes a post on TikTok, in one run: TikTok fetches the file from its
 * URL (on the app's domain, verified in TikTok's portal), publishes
 * it, and names the post, which the run waits for. A video is a video post,
 * a JPEG or WebP image a photo post. See _shared/publish.ts for how a run
 * holds the post and how the next resumes one that died.
 */
export async function publishPost({
  client,
  message,
  content,
  business_id,
  access_token,
  username,
}: {
  client: SupabaseClient;
  message: MessageRow;
  content: PostPart;
  business_id: string;
  access_token: string;
  username?: string;
}): Promise<void> {
  const claim = await claimPost(client, message);

  try {
    if (claim.published) {
      await commitPost({ client, message, postId: claim.published });
      return;
    }

    let share = claim.container;

    if (!share) {
      share = await startPublishing(client, content, business_id, access_token);
      await saveContainer(client, message, share);
    }

    const status = await waitFor(business_id, share, access_token);
    const postId = status.post_ids?.[0];

    if (status.status === "FAILED") {
      throw new PublishError(
        `TikTok could not publish the post: ${
          status.reason ?? "no reason given"
        }`,
      );
    }

    if (status.status === "SEND_TO_USER_INBOX") {
      throw new PublishError(
        "TikTok sent the post to the account's inbox as a draft instead of publishing it",
      );
    }

    if (!postId) {
      log.info("TikTok has not named the post yet; the sweep resumes it", {
        message_id: message.id,
        share,
        status: status.status,
      });
      await releasePost(client, message);
      return;
    }

    const photo = PHOTO_TYPES.has(content.file?.mime_type ?? "");
    const url = username
      ? `https://www.tiktok.com/@${username}/${
        photo ? "photo" : "video"
      }/${postId}`
      : undefined;

    await commitPost({ client, message, postId, url });
  } catch (error) {
    await releasePost(client, message);
    throw error;
  }
}

/** Asks TikTok to fetch and publish the post; returns its share id. */
async function startPublishing(
  client: SupabaseClient,
  content: PostPart,
  business_id: string,
  access_token: string,
): Promise<string> {
  const { mime_type, uri } = content.file ?? {};

  if (content.data?.story) {
    throw new PublishError("TikTok has no stories to publish");
  }

  if (!uri || !mime_type) {
    throw new PublishError("A TikTok post needs a medium: a video or a photo");
  }

  const url = await resolveAppMediaUrl(client, uri);

  const post_info = {
    ...(content.text && { caption: content.text }),
    // Required: whether the post promotes the account's own business, which
    // would label it "Promotional content". Not stated in a post, so not.
    is_brand_organic: false,
  };

  if (VIDEO_TYPES.has(mime_type)) {
    const { share_id } = await tiktokApi<{ share_id: string }>(
      "/business/video/publish/",
      { access_token, body: { business_id, video_url: url, post_info } },
    );
    return share_id;
  }

  if (PHOTO_TYPES.has(mime_type)) {
    const { share_id } = await tiktokApi<{ share_id: string }>(
      "/business/photo/publish/",
      {
        access_token,
        body: {
          business_id,
          photo_images: [url],
          photo_cover_index: 0,
          post_info: { ...post_info, privacy_level: "PUBLIC_TO_EVERYONE" },
        },
      },
    );
    return share_id;
  }

  throw new PublishError(
    `TikTok publishes videos (MP4, MOV, WebM) and JPEG or WebP photos, not ${mime_type}`,
  );
}

/** Polls the publishing until TikTok names the post, fails, or WAIT_MS ends. */
async function waitFor(
  business_id: string,
  publish_id: string,
  access_token: string,
): Promise<PublishStatus> {
  const deadline = Date.now() + WAIT_MS;

  for (let attempt = 0;; attempt++) {
    const status = await tiktokApi<PublishStatus>("/business/publish/status/", {
      access_token,
      query: { business_id, publish_id },
    });

    // Complete is not done until TikTok says which post it became.
    const done = status.status === "FAILED" ||
      status.status === "SEND_TO_USER_INBOX" ||
      (status.status === "PUBLISH_COMPLETE" && status.post_ids?.length);

    if (done) return status;

    const pause = POLL_MS[Math.min(attempt, POLL_MS.length - 1)];

    if (Date.now() + pause > deadline) return status;

    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}
