// How far back the messages of an account go when it connects: the
// `history_days` of a signup (whatsapp) or a pairing (whatsapp-web, telegram).
import { HTTPException } from "jsr:@hono/hono/http-exception";
import type {
  WebhookValueHistory,
  WebhookValueHistoryError,
  WebhookValueHistoryMedia,
} from "./types/whatsapp_webhook_payload_types.ts";

const DEFAULT_HISTORY_DAYS = 30;

/** The six months Meta hands over, and as far as a phone is asked for. */
const MAX_HISTORY_DAYS = 180;

/** The days asked for, 0 being none; a month when the request doesn't say. */
export function historyDays(asked: unknown): number {
  const days = asked ?? DEFAULT_HISTORY_DAYS;

  if (
    typeof days !== "number" || !Number.isInteger(days) || days < 0 ||
    days > MAX_HISTORY_DAYS
  ) {
    throw new HTTPException(400, {
      message:
        `'history_days' must be a whole number from 0 (none) to ${MAX_HISTORY_DAYS}`,
    });
  }

  return days;
}

export function historySince(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/**
 * Leaves the messages older than `since` out of a history webhook, and the
 * chats left with none. Meta takes no range: it sends its six months whole.
 */
export function keepSince(
  value:
    | WebhookValueHistory
    | WebhookValueHistoryError
    | WebhookValueHistoryMedia,
  since: Date,
): void {
  const recent = (message: { timestamp: number | string }) =>
    Number(message.timestamp) * 1000 >= since.getTime();

  if ("history" in value) {
    for (const chunk of value.history) {
      if (!("threads" in chunk)) continue;

      for (const thread of chunk.threads) {
        thread.messages = thread.messages.filter(recent);
      }
      chunk.threads = chunk.threads.filter((thread) => thread.messages.length);
    }
    return;
  }

  // The files of messages the threads name, each in a webhook of its own.
  value.messages = value.messages?.filter(recent);
  value.message_echoes = value.message_echoes?.filter(recent);

  if (!value.messages?.length && !value.message_echoes?.length) {
    value.contacts = [];
  }
}
