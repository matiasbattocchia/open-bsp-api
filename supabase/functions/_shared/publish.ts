import type { SupabaseClient } from "@supabase/supabase-js";
import { commitDispatchedMessage } from "./dispatch.ts";
import type { OutgoingStatus } from "./types/status_types.ts";
import * as log from "./logger.ts";

/**
 * Publishing a post, the part every service's dispatcher shares.
 *
 * A post goes out in one run: upload it, wait while the platform processes
 * it, publish it, record the post's id. The wait can last minutes (a video),
 * longer than the retry sweep leaves a pending row alone, so the run holds the
 * row while it works — `status.publishing`, taken atomically — and a run the
 * sweep starts meanwhile finds it held and leaves. A run that dies holds it no
 * longer than LEASE_MS; the next resumes from the upload the first one saved
 * (`status.container`) rather than uploading again, which would publish the
 * post twice.
 */

/** Longer than an edge function lives (400 s): only a dead run's lease lapses. */
const LEASE_MS = 10 * 60 * 1000;

type Row = {
  id: string;
  conversation_id: string;
};

export type Claim = {
  /** The upload a run before this one saved, to resume. */
  container?: string;
  /** The post id, when a run before this one published it and recorded it on
   * the publication but died before committing the row. */
  published?: string;
};

/**
 * Takes the post for this run. Null when another run holds it, or when it is
 * no longer pending (published, failed or cancelled since the dispatch was
 * asked for); the caller then leaves it alone.
 */
export async function claimPost(
  client: SupabaseClient,
  message: Row,
): Promise<Claim | null> {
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

  const { data: status } = await client
    .rpc("claim_publishing", {
      message_id: message.id,
      lease: `${LEASE_MS / 1000} seconds`,
    })
    .throwOnError();

  if (!status) return null;

  const { container } = status as OutgoingStatus;

  return {
    ...(container && { container }),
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

/**
 * Lets go of the post: on an error (which the caller then records), or when
 * the platform is still processing it at the end of the run — the sweep's
 * next pass resumes it.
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
