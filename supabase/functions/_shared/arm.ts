import type { MessageInsert } from "./types/database_types.ts";

/**
 * A row as a webhook stores it. A contact's message that states no status is
 * live, and states its arm bit (`pending`), which wakes the agent and, for a
 * file, the media preprocessor. The column's default would arm new rows alone,
 * and the message may have its row already: no service promises its webhooks'
 * order, and a receipt or an edit that comes first makes it.
 *
 * It goes last, once the message's file is stored: one that could not be had
 * leaves the reason in the status, and its message unarmed (withoutMedia).
 */
export function arm(row: MessageInsert): MessageInsert {
  return row.sender_address && !row.status
    ? { ...row, status: { pending: new Date().toISOString() } } as MessageInsert
    : row;
}
