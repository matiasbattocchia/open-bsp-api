import {
  createUnsecureClient,
  isServiceRole,
  type MessageRow,
  type WebhookPayload,
} from "./supabase.ts";
import * as log from "./logger.ts";

/**
 * The serving half every dispatcher shares.
 *
 * Every second dispatch_messages claims each account's due sends from
 * dispatch_queue and posts each service's claim to its dispatcher as
 * `{claimed_at, service}`. The dispatcher takes the batch (moving its lease
 * past its longest run), sends each conversation's messages in order, the
 * conversations side by side, and reports to finish_dispatches, which retires,
 * retries or defers each one by what became of its message.
 *
 * A row's own request, `{record}`, is sent alone as before: read receipts and
 * typing indicators come that way. They are best effort and nothing sends
 * them again, so one the service refused (`answered`) is logged as a warning
 * and answered 200; any other failure is ours and stays an error.
 */

export type Client = ReturnType<typeof createUnsecureClient>;

/** Sends a message, or its receipt. Throws when the send should be tried
 * again; a send that fails for good says so on the message (`failed`). */
export type Dispatch = (client: Client, message: MessageRow) => Promise<void>;

/** What a dispatcher reads in an error a send threw: whether the account's
 * batch stops there (the service asked to wait), and in how many seconds to
 * try again. */
export type Verdict = { stop?: boolean; retry_after?: number };

type Result = {
  message_id: string;
  status: "tried" | "deferred";
  error?: string;
  retry_after?: number;
};

/** Past the longest run (400 s on the edge runtime): the batch is this run's
 * until it ends. */
const LEASE_MS = 7 * 60 * 1000;

/** Conversations in flight at once. */
const CONCURRENCY = 20;

/** Ids per request, to keep the url short. */
const CHUNK = 100;

export function serveDispatcher(options: {
  dispatch: Dispatch;
  judge?: (error: unknown) => Verdict | undefined;
  /** Whether the service itself answered with this error. */
  answered?: (error: unknown) => boolean;
}): void {
  Deno.serve(async (req) => {
    if (!isServiceRole(req.headers.get("Authorization"))) {
      return new Response("Unauthorized", { status: 401 });
    }

    const client = createUnsecureClient();
    const body = await req.json();

    if (
      typeof body?.claimed_at !== "string" || typeof body?.service !== "string"
    ) {
      const record = (body as WebhookPayload<MessageRow>).record!;

      try {
        await options.dispatch(client, record);
      } catch (error) {
        if (!options.answered?.(error)) throw error;

        log.warn("Could not send a read receipt or typing indicator", {
          service: record.service,
          message_id: record.id,
          error: error instanceof Error ? error.message : error,
        });
      }

      return new Response();
    }

    // A batch can outlast the request that brought it: answer at once and
    // send beside it. waitUntil exists on the deployed edge runtime; local
    // tooling waits.
    const work = dispatchBatch(client, body.service, body.claimed_at, options)
      .catch((error) =>
        log.error("Could not dispatch the batch", {
          service: body.service,
          claimed_at: body.claimed_at,
          error: error instanceof Error ? error.message : error,
        })
      );

    const runtime = globalThis as unknown as {
      EdgeRuntime?: { waitUntil(p: Promise<unknown>): void };
    };

    if (runtime.EdgeRuntime?.waitUntil) {
      runtime.EdgeRuntime.waitUntil(work);
      return new Response(null, { status: 202 });
    }

    await work;
    return new Response(null, { status: 204 });
  });
}

async function dispatchBatch(
  client: Client,
  service: string,
  claimedAt: string,
  options: {
    dispatch: Dispatch;
    judge?: (error: unknown) => Verdict | undefined;
  },
): Promise<void> {
  // Ours while the claim is: one that lapsed went to another run.
  const { data: rows } = await client
    .from("dispatch_queue")
    .update({ due_at: new Date(Date.now() + LEASE_MS).toISOString() })
    .eq("service", service as MessageRow["service"])
    .eq("claimed_at", claimedAt)
    .select("message_id")
    .throwOnError();

  if (!rows?.length) return;

  const messages: MessageRow[] = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { data } = await client
      .from("messages")
      .select()
      .in("id", rows.slice(i, i + CHUNK).map((row) => row.message_id))
      .throwOnError();
    messages.push(...(data ?? []));
  }

  messages.sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp) ||
    a.created_at.localeCompare(b.created_at)
  );

  const results: Result[] = [];
  const stopped = new Map<string, Verdict>();
  const lines = [...Map.groupBy(messages, (m) => m.conversation_id).values()];

  const send = async (line: MessageRow[]) => {
    // A failure holds the rest of its conversation back, to keep its order.
    let held = false;

    for (const message of line) {
      const account =
        `${message.organization_id}|${message.organization_address}`;
      const stop = stopped.get(account);

      if (held || stop) {
        results.push({
          message_id: message.id,
          status: "deferred",
          retry_after: stop?.retry_after,
        });
        continue;
      }

      try {
        await options.dispatch(client, message);
        results.push({ message_id: message.id, status: "tried" });
      } catch (error) {
        const verdict = options.judge?.(error);
        const text = (error instanceof Error ? error.message : String(error))
          .slice(0, 500);

        log.warn("Dispatch failed, to be tried again", {
          message_id: message.id,
          error: text,
          ...verdict,
        });

        held = true;
        if (verdict?.stop && !stopped.has(account)) {
          stopped.set(account, verdict);
        }

        results.push({
          message_id: message.id,
          status: verdict?.stop ? "deferred" : "tried",
          error: text,
          retry_after: verdict?.retry_after,
        });
      }
    }
  };

  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(CONCURRENCY, lines.length) },
      async () => {
        while (next < lines.length) await send(lines[next++]);
      },
    ),
  );

  await client
    .rpc("finish_dispatches", { claimed_at: claimedAt, results })
    .throwOnError();
}
