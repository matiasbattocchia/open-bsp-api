import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, MessageRow } from "./types/database_types.ts";
import type { Json } from "./db_types.ts";
import * as log from "./logger.ts";

/**
 * Persists the result of dispatching an outgoing message: stamps the
 * service-assigned `external_id`, merges in the given status, and retracts the
 * arm bit — the service has the message now, so the row is no longer something
 * to send. `pending` is a merge-patch null (RFC 7396), which REMOVES the key.
 *
 * Retracting is the writer's job, not a trigger's: only the caller knows the
 * send actually happened. A row no longer armed leaves the dispatch queue,
 * and it stops reading as queued and sent at once to everyone downstream
 * (the UI, the webhooks, anything asking whether a message is in flight).
 *
 * Only the success path. A transient failure keeps the arm bit deliberately:
 * an armed row is what the queue tries again.
 *
 * The id is stamped by `commit_dispatched_message`, in one transaction: a
 * webhook for the same `external_id` can land first (a `sent`/`read` status,
 * or an echo) and insert a status-only row of its own, and the function folds
 * that row's status into ours and deletes it. Our row survives, carrying the
 * authoritative content, the agent metadata and the id the UI/agent already
 * rendered. A webhook landing mid-merge waits for it and updates our row; one
 * mid-way when the merge starts makes it wait, and start again.
 *
 * The messages realtime/notify trigger fires on insert/update, not delete, so
 * removing the webhook's row is not pushed to clients: a UI that already
 * rendered it may keep showing it until a refresh.
 *
 * `externalId` is optional: some sends (e.g. Instagram reactions) yield no id
 * to track, and the status is merged onto our row alone.
 */
export async function commitDispatchedMessage({
  client,
  messageId,
  externalId,
  status,
}: {
  client: SupabaseClient<Database>;
  messageId: string;
  externalId?: string;
  status: Record<string, Json>;
}): Promise<void> {
  // Caller-stated keys win, so a dispatcher that has a reason to keep the row
  // armed can say so.
  const patch: Record<string, Json> = { pending: null, ...status };

  const commit = async () => {
    const { data } = await client
      .rpc("commit_dispatched_message", {
        message_id: messageId,
        status: patch,
        ...(externalId && { external_id: externalId }),
      })
      .throwOnError();

    return data;
  };

  // A webhook storing its row at this very moment takes the id between the
  // function's delete, which doesn't see the row yet, and its update (23505).
  // The row is there by then, so the second time folds it in.
  const merged = await commit().catch((error) => {
    if (error.code !== "23505") throw error;
    return commit();
  });

  if (merged) {
    log.warn("A webhook row already owned this external_id; merged it", {
      message_id: messageId,
      external_id: externalId,
    });
  }
}

/** The kinds of a message whose content is a file, in a chat of any service. */
const FILE_KINDS = [
  "audio",
  "image",
  "video",
  "document",
  "sticker",
  "file",
  "media",
];

/**
 * How a message that should carry a file is written, when this one can't go
 * out as it is: it has no file, or has one we store and doesn't say that it
 * is a file, so its bytes wouldn't be handed over. Neither the service nor
 * our own code would say what is missing.
 */
function fileMissing(content: MessageRow["content"]): string | undefined {
  const { type, kind, file } = content as {
    type: string;
    kind: string;
    file?: { uri?: string };
  };

  if (!FILE_KINDS.includes(kind)) return;
  if (file?.uri && (type === "file" || !file.uri.startsWith("internal:"))) {
    return;
  }

  return `A message of kind "${kind}" is written as {"type": "file", "kind": "${kind}", "file": {"uri": "...", "mime_type": "..."}}, with its caption in "text"`;
}

/**
 * Stops a dispatch that can't be made, whatever the service:
 * - through an account its organization no longer has connected: one a member
 *   or the service disconnected, or one another organization connected since
 *   (an account is connected in one organization at a time). The service would
 *   take it anyway, our system token reaching every WhatsApp account shared
 *   with the app;
 * - of a file the message doesn't hold (fileMissing).
 *
 * A send fails, saying why; a contact's row, here for a read receipt, sends
 * nothing. True when the dispatcher is done with the message.
 */
export async function refuseSend(
  client: SupabaseClient<Database>,
  message: Pick<
    MessageRow,
    | "id"
    | "organization_id"
    | "service"
    | "organization_address"
    | "sender_address"
    | "content"
  >,
): Promise<boolean> {
  const { data: account } = await client
    .from("organizations_addresses")
    .select("status")
    .eq("organization_id", message.organization_id)
    .eq("service", message.service)
    .eq("address", message.organization_address)
    .maybeSingle()
    .throwOnError();

  const sends = message.sender_address === null;
  const refusal = account?.status !== "connected"
    ? `The account ${message.organization_address} is not connected`
    : sends && fileMissing(message.content);

  if (!refusal) return false;

  if (sends) {
    log.warn(`Refused a send: ${refusal}`, {
      message_id: message.id,
      organization_id: message.organization_id,
      service: message.service,
      address: message.organization_address,
    });

    await client
      .from("messages")
      .update({
        status: {
          pending: null,
          failed: new Date().toISOString(),
          errors: [refusal],
        },
      })
      .eq("id", message.id)
      .throwOnError();
  }

  return true;
}
