import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { resolveMediaUrl } from "../_shared/media.ts";
import {
  claimPost,
  commitPost,
  PublishError,
  releasePost,
  saveContainer,
} from "../_shared/publish.ts";
import { commitDispatchedMessage } from "../_shared/dispatch.ts";
import {
  foreignPostOptions,
  type IgErrorResponse,
  type MessageRow,
  type PostPart,
} from "../_shared/supabase.ts";
import { graph, InstagramError } from "./graph.ts";

/**
 * How long a run waits for Instagram to process a container before leaving it
 * to the sweep's next pass: an image is ready in seconds, a video can take
 * minutes (Instagram's guide polls for up to 5). Within an edge function's
 * life, with room to publish after.
 */
const WAIT_MS = 4 * 60 * 1000;

/** Between status checks: quick at first, for images, then sparing. */
const POLL_MS = [2_000, 3_000, 5_000, 10_000, 20_000];

type ContainerStatus =
  | "EXPIRED"
  | "ERROR"
  | "FINISHED"
  | "IN_PROGRESS"
  | "PUBLISHED";

/**
 * Publishes a post on Instagram, in one run: a media container made from the
 * file's URL (Instagram fetches it), waited on until Instagram has processed
 * it, then published. An image is a feed post and a video a reel; `story`
 * makes either a story. See _shared/publish.ts for how a run holds the post
 * and how the next resumes one that died.
 */
export async function publishPost({
  client,
  message,
  content,
  access_token,
}: {
  client: SupabaseClient;
  message: MessageRow;
  content: PostPart;
  access_token: string;
}): Promise<void> {
  const claim = await claimPost(client, message);

  try {
    if (claim.published) {
      await commitPost({ client, message, postId: claim.published });
      return;
    }

    let container = claim.container;

    if (!container) {
      container = await createContainer(client, message, content, access_token);
      await saveContainer(client, message, container);
    }

    const status = await waitFor(container, access_token);

    switch (status) {
      case "FINISHED":
        break;
      case "IN_PROGRESS":
        log.info(
          "Instagram is still processing the post; the sweep resumes it",
          {
            message_id: message.id,
            container,
          },
        );
        await releasePost(client, message);
        return;
      case "PUBLISHED":
        // A run before this one published it and died before recording it:
        // the container does not say which post it became. The row is sent
        // all the same, and the publication stays without its post id.
        log.warn("The post was published by a run that died; its id is lost", {
          message_id: message.id,
          container,
        });
        await commitDispatchedMessage({
          client,
          messageId: message.id,
          status: { sent: new Date().toISOString(), publishing: null },
        });
        return;
      default:
        throw new InstagramError(
          `Instagram could not process the post's media (${status})`,
          { cause: await containerError(container, access_token) },
        );
    }

    const { id } = await graph<{ id: string }>(
      "POST",
      `${message.organization_address}/media_publish`,
      { creation_id: container },
      access_token,
      "Could not publish the post on Instagram",
    );

    // Not a publishing option: comments are turned off on the post, once it
    // is there. Failing, the post stays published.
    if (content.data?.options?.comment_enabled === false) {
      await graph(
        "POST",
        id,
        { comment_enabled: "false" },
        access_token,
        "Could not turn off comments on the post",
      ).catch((error) =>
        log.warn("Published, but comments stay on", {
          message_id: message.id,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }

    const url = await graph<{ permalink?: string }>(
      "GET",
      id,
      { fields: "permalink" },
      access_token,
      "Could not read the published post's link",
    ).then(({ permalink }) => permalink).catch(() => undefined);

    await commitPost({ client, message, postId: id, url });
  } catch (error) {
    await releasePost(client, message);
    throw error;
  }
}

/** Creates the media container Instagram publishes from. */
async function createContainer(
  client: SupabaseClient,
  message: MessageRow,
  content: PostPart,
  access_token: string,
): Promise<string> {
  const { mime_type, uri } = content.file ?? {};

  if (!uri || !mime_type) {
    throw new PublishError(
      "An Instagram post needs a medium: an image or a video",
    );
  }

  const url = await resolveMediaUrl(client, uri);

  const params: Record<string, string> = {};

  if (mime_type === "image/jpeg") {
    params.image_url = url;
  } else if (mime_type.startsWith("image/")) {
    throw new PublishError(
      `Instagram publishes JPEG images only, not ${mime_type}`,
    );
  } else if (mime_type.startsWith("video/")) {
    params.video_url = url;
    params.media_type = "REELS";
  } else {
    throw new PublishError(
      `Instagram publishes images and videos, not ${mime_type}`,
    );
  }

  if (content.data?.story) {
    params.media_type = "STORIES";
  } else if (content.text) {
    params.caption = content.text;
  }

  // As Instagram's API names them; it judges the values (a collaborator on a
  // story, alt text on a reel).
  const options = content.data?.options ?? {};
  const foreign = foreignPostOptions("instagram", options);
  if (foreign.length) {
    throw new PublishError(
      `Instagram takes no ${foreign.join(", ")} when publishing`,
    );
  }

  for (const key of ["collaborators", "user_tags"] as const) {
    if (options[key]) params[key] = JSON.stringify(options[key]);
  }
  for (
    const key of [
      "alt_text",
      "share_to_feed",
      "is_ai_generated",
      "thumb_offset",
    ] as const
  ) {
    if (options[key] !== undefined) params[key] = String(options[key]);
  }
  if (options.cover_url) {
    params.cover_url = await resolveMediaUrl(client, options.cover_url);
  }

  const { id } = await graph<{ id: string }>(
    "POST",
    `${message.organization_address}/media`,
    params,
    access_token,
    "Could not upload the post's media to Instagram",
  );

  return id;
}

/** Polls the container until it is no longer processing, or WAIT_MS ends. */
async function waitFor(
  container: string,
  access_token: string,
): Promise<ContainerStatus> {
  const deadline = Date.now() + WAIT_MS;

  for (let attempt = 0;; attempt++) {
    const { status_code } = await graph<{ status_code: ContainerStatus }>(
      "GET",
      container,
      { fields: "status_code" },
      access_token,
      "Could not read the post's processing status on Instagram",
    );

    if (status_code !== "IN_PROGRESS") return status_code;

    const pause = POLL_MS[Math.min(attempt, POLL_MS.length - 1)];

    if (Date.now() + pause > deadline) return status_code;

    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/** Why Instagram failed a container, as a Graph error envelope. */
async function containerError(
  container: string,
  access_token: string,
): Promise<IgErrorResponse> {
  const { status } = await graph<{ status?: string }>(
    "GET",
    container,
    { fields: "status" },
    access_token,
    "Could not read why Instagram failed the post",
  ).catch(() => ({ status: undefined }));

  return { error: { message: status ?? "Instagram gave no reason" } };
}
