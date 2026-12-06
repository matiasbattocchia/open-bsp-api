import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { resolveMediaUrl } from "../_shared/media.ts";
import {
  claimPost,
  commitPost,
  PublishError,
  releasePost,
  saveChildren,
  saveContainer,
} from "../_shared/publish.ts";
import { commitDispatchedMessage } from "../_shared/dispatch.ts";
import {
  type CarouselPostPart,
  type FilePart,
  foreignPostOptions,
  type IgErrorResponse,
  type MessageRow,
  type PostPart,
} from "../_shared/supabase.ts";

/** A post as the dispatcher gets it: with its medium, its media, or none. */
export type PostToPublish = FilePart | CarouselPostPart | PostPart;
import { graph, InstagramError } from "./graph.ts";

/**
 * How long a run waits for Instagram to process a container before leaving it
 * to the queue's next try: an image is ready in seconds, a video can take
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
 * it, then published, as its kind says: a feed post (an image; a video is a
 * reel to Instagram), a reel or a story. A carousel's items are containers
 * first, the carousel's made of them. See _shared/publish.ts for how a run holds the post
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
  content: PostToPublish;
  access_token: string;
}): Promise<void> {
  const claim = await claimPost(client, message);

  try {
    if (claim.published) {
      await commitPost({ client, message, postId: claim.published });
      return;
    }

    const deadline = Date.now() + WAIT_MS;
    let container = claim.container;

    if (!container && content.type === "parts") {
      // A carousel: its items first, each a container Instagram processes,
      // then the carousel's, made of them once they are all ready.
      const children = claim.children ??
        await createChildren(client, message, content, access_token);
      if (!claim.children) await saveChildren(client, message, children);

      for (const child of children) {
        const ready = await waitFor(child, access_token, deadline);
        if (ready === "IN_PROGRESS") {
          log.info(
            "Instagram is still processing the carousel; the queue's next try resumes it",
            { message_id: message.id, child },
          );
          await releasePost(client, message);
          return;
        }
        if (ready !== "FINISHED") {
          throw new InstagramError(
            `Instagram could not process one of the carousel's media (${ready})`,
            { cause: await containerError(child, access_token) },
          );
        }
      }

      container = await createCarousel(
        client,
        message,
        content,
        children,
        access_token,
      );
      await saveContainer(client, message, container);
    }

    if (!container) {
      if (content.type !== "file") {
        throw new PublishError(
          "A post is published with its medium: an image or a video",
        );
      }
      container = await createContainer(
        client,
        message,
        content,
        access_token,
      );
      await saveContainer(client, message, container);
    }

    const status = await waitFor(container, access_token, deadline);

    switch (status) {
      case "FINISHED":
        break;
      case "IN_PROGRESS":
        log.info(
          "Instagram is still processing the post; the queue's next try resumes it",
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

/** What a container fetches its medium from: an image (JPEG) or a video. */
async function mediumParams(
  client: SupabaseClient,
  file: FilePart["file"] | undefined,
): Promise<{ params: Record<string, string>; video: boolean }> {
  const { mime_type, uri } = file ?? {};

  if (!uri || !mime_type) {
    throw new PublishError(
      "An Instagram post needs a medium: an image or a video",
    );
  }

  const url = await resolveMediaUrl(client, uri);

  if (mime_type === "image/jpeg") {
    return { params: { image_url: url }, video: false };
  }
  if (mime_type.startsWith("image/")) {
    throw new PublishError(
      `Instagram publishes JPEG images only, not ${mime_type}`,
    );
  }
  if (mime_type.startsWith("video/")) {
    return { params: { video_url: url }, video: true };
  }
  throw new PublishError(
    `Instagram publishes images and videos, not ${mime_type}`,
  );
}

/**
 * The post's options, as Instagram's API names them; it judges the values (a
 * collaborator on a story, alt text on a reel).
 */
async function optionParams(
  client: SupabaseClient,
  content: PostToPublish,
): Promise<Record<string, string>> {
  const options = content.data?.options ?? {};
  const foreign = foreignPostOptions("instagram", options);
  if (foreign.length) {
    throw new PublishError(
      `Instagram takes no ${foreign.join(", ")} when publishing`,
    );
  }

  const params: Record<string, string> = {};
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
  return params;
}

/** Creates a container: Instagram fetches its medium, and processes it. */
async function container(
  message: MessageRow,
  params: Record<string, string>,
  access_token: string,
): Promise<string> {
  const { id } = await graph<{ id: string }>(
    "POST",
    `${message.organization_address}/media`,
    params,
    access_token,
    "Could not upload the post's media to Instagram",
  );
  return id;
}

/** The container a single post is published from. */
async function createContainer(
  client: SupabaseClient,
  message: MessageRow,
  content: FilePart,
  access_token: string,
): Promise<string> {
  const { params, video } = await mediumParams(client, content.file);

  // As its kind says; Instagram publishes a video as a reel.
  if (content.kind === "story") {
    params.media_type = "STORIES";
  } else {
    if (video || content.kind === "reel") params.media_type = "REELS";
    if (content.text) params.caption = content.text;
  }

  return await container(
    message,
    { ...params, ...await optionParams(client, content) },
    access_token,
  );
}

/**
 * A carousel's items, in order: each a container of its own, an image's
 * `text` its alt text.
 */
async function createChildren(
  client: SupabaseClient,
  message: MessageRow,
  content: CarouselPostPart,
  access_token: string,
): Promise<string[]> {
  const children: string[] = [];
  for (const part of content.parts) {
    const { params, video } = await mediumParams(client, part.file);
    children.push(
      await container(message, {
        ...params,
        ...(video && { media_type: "VIDEO" }),
        ...(!video && part.text && { alt_text: part.text }),
        is_carousel_item: "true",
      }, access_token),
    );
  }
  return children;
}

/** The carousel's container, made of its items', with the caption and options. */
async function createCarousel(
  client: SupabaseClient,
  message: MessageRow,
  content: CarouselPostPart,
  children: string[],
  access_token: string,
): Promise<string> {
  return await container(message, {
    media_type: "CAROUSEL",
    children: children.join(","),
    ...(content.text && { caption: content.text }),
    ...await optionParams(client, content),
  }, access_token);
}

/** Polls a container until it is no longer processing, or the run's time ends. */
async function waitFor(
  container: string,
  access_token: string,
  deadline: number,
): Promise<ContainerStatus> {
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
