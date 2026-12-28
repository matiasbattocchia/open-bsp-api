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
