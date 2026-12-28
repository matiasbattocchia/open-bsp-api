import { isQuotaError } from "./connections.ts";

/**
 * What the database answers when it cannot take a request now, by code:
 * PostgREST without a connection (PGRST000 to PGRST003), Postgres losing one
 * (08), a deadlock or a conflict (40), no room (53), a lock not had in time
 * (55P03), and a statement timed out or a server going down (57).
 */
const UNAVAILABLE = /^(PGRST00[0-3]|08|40|53|55P03|57)/;

/**
 * Whether a request failed because the database could not take it now, rather
 * than for what it asked: the same one may go through later. An error without
 * a code was written by a gateway in front of PostgREST ("upstream request
 * timeout", an HTML page), which is what answers when the database does not.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;

  const { code, name } = error as { code?: unknown; name?: unknown };
  if (typeof code === "string" && code) return UNAVAILABLE.test(code);

  return name === "PostgrestError" || !(error instanceof Error);
}

/**
 * What the database refuses of what a row says, as it would however often the
 * row came: a value it cannot hold (22), a constraint (23), a size limit (54)
 * and a trigger's own refusal (P0).
 *
 * Not a key that another row holds (23505): that one may be on its way out, as
 * an account still being deleted is, or have come at the same moment.
 */
const REFUSED = /^(22|23(?!505)|54|P0)\w{3}$/;

/**
 * Whether the database refused a row for what it says, the plan's cap included.
 * What is neither this nor isDatabaseUnavailable says nothing of the row, as a
 * column that a later migration brings, and it can be tried again.
 *
 * So can a row whose trigger could not call a function (http_request_queue):
 * the project does not say where its functions are.
 */
export function isRefusal(error: unknown): boolean {
  const { code, message } = error as { code?: unknown; message?: unknown };
  // Storage keeps a row for each file, and answers the code in its message.
  const state = /^database error, code: (\w{5})$/.exec(String(message))?.[1] ??
    String(code);

  return isQuotaError(error) ||
    (REFUSED.test(state) && !String(message).includes('"http_request_queue"'));
}
