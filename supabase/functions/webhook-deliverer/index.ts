import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createUnsecureClient, isServiceRole } from "../_shared/supabase.ts";
import * as log from "../_shared/logger.ts";
import { signatureHeaders, signingKeys } from "./signature.ts";
import { withCredentials } from "./credentials.ts";
import type { WebhookVault } from "../_shared/types/extra_types.ts";

/**
 * Webhook deliverer.
 *
 * Every second deliver_webhooks claims what is due for each webhook, up to
 * 50 with one batch out per webhook, and posts the claim here. Each delivery
 * is POSTed to its webhook's url as `{id, entity, action, data}`, ten at a
 * time per webhook, signed (signature.ts) and with the webhook's token, and
 * the results go to finish_webhook_deliveries, which retires, retries or
 * gives up each one and keeps the webhook's health.
 *
 * Once the endpoint asks to wait (429, 503), is gone (410) or doesn't answer,
 * the rest of its batch is not tried: they go back to wait, uncounted.
 *
 * An account's credentials go out in its `data.extra`, where integrators have
 * always taken them from (see withCredentials).
 */

const TIMEOUT_MS = 10_000;
const CONCURRENCY = 10;
const MAX_RETRY_AFTER_S = 12 * 60 * 60;

type Status = "delivered" | "failed" | "gone" | "deferred";

type Result = {
  id: string;
  event_id: string;
  status: Status;
  error?: string;
  retry_after?: number;
};

export type Delivery = {
  id: string;
  webhook_id: string;
  event_id: string;
  entity: string;
  action: string;
  data: unknown;
};

type Webhook = {
  id: string;
  url: string;
  paused_at: string | null;
  signing_secret_rotated_at: string | null;
  decrypted_vault: WebhookVault | null;
};

/** The url's host: what an error may name of it, since a url can carry a secret. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "the endpoint";
  }
}

/** Seconds to wait from a Retry-After header: a number of seconds or a date. */
function retryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = /^\d+$/.test(header.trim())
    ? Number(header.trim())
    : Math.ceil((Date.parse(header) - Date.now()) / 1000);
  if (!Number.isFinite(seconds)) return undefined;
  return Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_S);
}

/** POSTs one delivery; `stop` says the rest of the batch should wait. */
async function post(
  webhook: Webhook,
  keys: CryptoKey[],
  delivery: Delivery,
): Promise<{ result: Result; stop: boolean }> {
  const base = { id: delivery.id, event_id: delivery.event_id };

  // Signed as sent, byte for byte.
  const body = JSON.stringify({
    id: delivery.event_id,
    entity: delivery.entity,
    action: delivery.action,
    data: delivery.data,
  });

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "OpenBSP-Webhooks",
    ...(await signatureHeaders(keys, delivery.event_id, body)),
  };
  const token = webhook.decrypted_vault?.token;
  if (token) headers.authorization = `Bearer ${token}`;

  try {
    const response = await fetch(webhook.url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();

    if (response.ok) {
      return { result: { ...base, status: "delivered" }, stop: false };
    }

    const error = response.status >= 300 && response.status < 400
      ? `HTTP ${response.status}: redirects are not followed`
      : `HTTP ${response.status}`;

    if (response.status === 410) {
      return { result: { ...base, status: "gone", error }, stop: true };
    }

    const busy = response.status === 429 || response.status === 503;
    return {
      result: {
        ...base,
        status: "failed",
        error,
        retry_after: busy
          ? retryAfter(response.headers.get("retry-after"))
          : undefined,
      },
      stop: busy,
    };
  } catch (error) {
    const timedOut = error instanceof DOMException &&
      error.name === "TimeoutError";
    const message = error instanceof Error ? error.message : String(error);
    return {
      result: {
        ...base,
        status: "failed",
        error: timedOut
          ? `No answer within ${TIMEOUT_MS / 1000} s`
          : message.replaceAll(webhook.url, hostOf(webhook.url)).slice(0, 300),
      },
      stop: true,
    };
  }
}

/** One webhook's batch, CONCURRENCY at a time. */
async function deliverBatch(
  webhook: Webhook,
  batch: Delivery[],
): Promise<Result[]> {
  if (webhook.paused_at) {
    return batch.map((d) => ({
      id: d.id,
      event_id: d.event_id,
      status: "deferred",
    }));
  }

  const keys = await signingKeys({
    signing_secret: webhook.decrypted_vault?.signing_secret ?? "",
    previous_signing_secret: webhook.decrypted_vault?.previous_signing_secret ??
      null,
    signing_secret_rotated_at: webhook.signing_secret_rotated_at,
  });
  const results: Result[] = [];
  let stopped: { retry_after?: number } | undefined;
  let next = 0;

  const worker = async () => {
    while (next < batch.length) {
      const delivery = batch[next++];

      if (stopped) {
        results.push({
          id: delivery.id,
          event_id: delivery.event_id,
          status: "deferred",
          retry_after: stopped.retry_after,
        });
        continue;
      }

      const { result, stop } = await post(webhook, keys, delivery);
      results.push(result);
      if (stop) stopped ??= { retry_after: result.retry_after };
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, batch.length) }, worker),
  );

  return results;
}

async function deliver(claimedAt: string): Promise<void> {
  const client = createUnsecureClient();

  const { data: deliveries } = await client
    .from("webhook_deliveries")
    .select("id, webhook_id, event_id, entity, action, data")
    .eq("claimed_at", claimedAt)
    .throwOnError();

  if (!deliveries?.length) return;

  const batches = Map.groupBy(
    await withCredentials(client, deliveries),
    (d) => d.webhook_id,
  );

  const { data: webhooks } = await client
    .from("webhooks")
    .select("id, url, paused_at, signing_secret_rotated_at, decrypted_vault")
    .in("id", [...batches.keys()])
    .throwOnError();

  await Promise.all(
    (webhooks ?? []).map(async (webhook) => {
      const results = await deliverBatch(webhook, batches.get(webhook.id)!);

      await client
        .rpc("finish_webhook_deliveries", {
          webhook_id: webhook.id,
          claimed_at: claimedAt,
          results,
        })
        .throwOnError();
    }),
  );
}

Deno.serve(async (req) => {
  if (!isServiceRole(req.headers.get("Authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { claimed_at } = await req.json().catch(() => ({}));

  if (typeof claimed_at !== "string") {
    return new Response("claimed_at is missing", { status: 400 });
  }

  // A batch takes up to a minute, longer than the cron's request waits:
  // answer at once and deliver beside it. waitUntil exists on the deployed
  // edge runtime; local tooling waits.
  const work = deliver(claimed_at).catch((error) =>
    log.error("Could not deliver the webhooks' batch", {
      claimed_at,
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
