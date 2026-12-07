import type { SupabaseClient } from "@supabase/supabase-js";
import { commitDispatchedMessage } from "./dispatch.ts";
import type { OutgoingStatus } from "./types/status_types.ts";
import * as log from "./logger.ts";

/**
 * Publishing a post, the part every service's dispatcher shares.
 *
 * A post goes out in one run: upload it, wait while the platform processes
 * it, publish it, record the post's id. The wait can last minutes (a video):
 * the run marks the row while it works (`status.publishing`, when it
 * started), and its batch is its own until the run ends (dispatch_queue's
 * lease). A run that ends with the post still processing, or dies, leaves the
 * row armed: the queue tries it again, and that run resumes from the upload
 * the first one saved (`status.container`) rather than uploading again, which
 * would publish the post twice.
 */

type Row = {
  id: string;
  conversation_id: string;
  status: unknown;
};

export type Claim = {
  /** The upload a run before this one saved, to resume. */
  container?: string;
  /** A carousel's items' uploads, saved likewise. */
  children?: string[];
  /** The post id, when a run before this one published it and recorded it on
   * the publication but died before committing the row. */
  published?: string;
};

/**
 * Marks the post as this run's, and says what a run before it left: the
 * upload it saved (in the row as the dispatch was asked for), or the post it
 * published.
 */
export async function claimPost(
  client: SupabaseClient,
  message: Row,
): Promise<Claim> {
  const { data: publication } = await client
    .from("conversations")
    .select("type, external_id")
    .eq("id", message.conversation_id)
    .single()
    .throwOnError();

  if (publication.type !== "publication") {
    throw new PublishError(
      "A post is published from a publication: create a conversation of type publication and insert the post there",
    );
  }

  await client
    .from("messages")
    .update({ status: { publishing: new Date().toISOString() } })
    .eq("id", message.id)
    .throwOnError();

  const { container, children } = message.status as OutgoingStatus;

  return {
    ...(container && { container }),
    ...(children?.length && { children }),
    ...(publication.external_id && { published: publication.external_id }),
  };
}

/** Saves the platform's id for the upload, before waiting on it. */
export async function saveContainer(
  client: SupabaseClient,
  message: Row,
  container: string,
): Promise<void> {
  await client
    .from("messages")
    .update({ status: { container } })
    .eq("id", message.id)
    .throwOnError();
}

/** Saves a carousel's items' uploads, before waiting on them. */
export async function saveChildren(
  client: SupabaseClient,
  message: Row,
  children: string[],
): Promise<void> {
  await client
    .from("messages")
    .update({ status: { children } })
    .eq("id", message.id)
    .throwOnError();
}

/**
 * Clears the run's mark: on an error (which the caller then records), or when
 * the platform is still processing the post at the end of the run - the
 * sweep's next pass resumes it.
 * the platform is still processing the post at the end of the run — the
 * queue's next try resumes it.
 */
export async function releasePost(
  client: SupabaseClient,
  message: Row,
): Promise<void> {
  await client
    .from("messages")
    .update({ status: { publishing: null } })
    .eq("id", message.id)
    .throwOnError();
}

/**
 * Records a published post: its id on the publication first, then on the row
 * with its permalink. In that order because the publication is what a later
 * run reads: one that finds it published only commits the row.
 */
export async function commitPost({
  client,
  message,
  postId,
  url,
}: {
  client: SupabaseClient;
  message: Row;
  postId: string;
  url?: string;
}): Promise<void> {
  await client
    .from("conversations")
    .update({ external_id: postId })
    .eq("id", message.conversation_id)
    .throwOnError();

  if (url) {
    await client
      .from("messages")
      .update({ content: { data: { url } } })
      .eq("id", message.id)
      .throwOnError();
  }

  await commitDispatchedMessage({
    client,
    messageId: message.id,
    externalId: postId,
    status: { sent: new Date().toISOString(), publishing: null },
  });

  log.info("Published a post", { message_id: message.id, post_id: postId });
}

/** A post the service cannot publish as written: permanent, never retried. */
export class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishError";
  }
}
