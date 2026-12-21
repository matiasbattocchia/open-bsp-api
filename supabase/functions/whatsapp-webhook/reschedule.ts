import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { readIn } from "../_shared/in_list.ts";
import type {
  Database,
  MessageInsert,
  OutgoingStatus,
} from "../_shared/supabase.ts";

type Client = SupabaseClient<Database>;

/**
 * WhatsApp's 131049: Meta held a marketing message back, to keep the
 * contact's engagement healthy (it limits how many a person gets). Its status
 * row is turned into a rescheduling: the message is armed again with
 * `rescheduled`, when it goes, which the dispatch queue waits for
 * (requeue_dispatch). Once: a message already rescheduled fails as it came.
 */
const HELD_BACK = 131049;

/** A day, as Meta suggests before sending a held-back message again. */
const DELAY_MS = 24 * 60 * 60 * 1000;

function isHeldBack(row: MessageInsert): boolean {
  const status = row.status as
    | { failed?: string; errors?: { code?: number }[] }
    | undefined;
  return !!status?.failed &&
    !!status.errors?.some((error) => error.code === HELD_BACK);
}

/**
 * The webhook's status rows, with each first 131049 made a rescheduling.
 * Rows whose message is not here are left as they came, and so is a repeat
 * of the failure that rescheduled a message still waiting: dropped.
 */
export async function rescheduleHeldBack(
  client: Client,
  statuses: MessageInsert[],
): Promise<MessageInsert[]> {
  const held = statuses.filter(isHeldBack);
  if (held.length === 0) return statuses;

  // With their organizations: messages are indexed by organization, then
  // external id, and a read by external id alone scans the table.
  const organizations = [...new Set(held.map((row) => row.organization_id))];

  const rows = await readIn(
    held.map((row) => row.external_id!),
    (part) =>
      client
        .from("messages")
        .select("organization_id, external_id, status")
        .in("organization_id", organizations)
        .in("external_id", part)
        .throwOnError(),
  );

  const rescheduled = new Map(
    rows.map((row) => [
      `${row.organization_id}|${row.external_id}`,
      (row.status as { rescheduled?: string } | null)?.rescheduled ?? null,
    ]),
  );

  const now = Date.now();

  return statuses.flatMap((row) => {
    const key = `${row.organization_id}|${row.external_id}`;
    if (!isHeldBack(row) || !rescheduled.has(key)) return [row];

    const at = rescheduled.get(key);

    if (at == null) {
      log.info("WhatsApp held a message back (131049); rescheduled", {
        organization_id: row.organization_id,
        external_id: row.external_id,
      });
      return [{
        ...row,
        status: {
          ...(row.status as OutgoingStatus),
          pending: new Date(now).toISOString(),
          rescheduled: new Date(now + DELAY_MS).toISOString(),
          accepted: null,
          sent: null,
          failed: null,
        },
      }];
    }

    if (Date.parse(at) > now) return [];

    return [row];
  });
}
