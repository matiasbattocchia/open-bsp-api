/**
 * Two merge patches as one, the later over the earlier: an object merges key
 * by key, anything else (a null that removes, an array) replaces. Writing the
 * result once does to a stored row what writing the two in turn would
 * (merge_update_jsonb), but where the later has an object and the earlier
 * something else: no one patch replaces a value with an object.
 */
function composePatches(earlier: unknown, later: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  if (!isObject(earlier) || !isObject(later)) {
    return later === undefined ? earlier : later;
  }

  const out: Record<string, unknown> = { ...earlier };
  for (const [key, value] of Object.entries(later)) {
    out[key] = key in out ? composePatches(out[key], value) : value;
  }
  return out;
}

/**
 * The rows that share a key, as one. A webhook can name a message or a contact
 * twice in one payload, and ON CONFLICT cannot touch a row twice in one
 * statement. They merge as the database merges a row written again: the
 * columns it merge-patches (`patched`) composed, any other the later row's.
 */
export function mergeRepeats<Row extends object>(
  rows: readonly Row[],
  keyOf: (row: Row) => string | null | undefined,
  patched: readonly (keyof Row)[],
): Row[] {
  const at = new Map<string, number>();
  const out: Row[] = [];

  for (const row of rows) {
    const key = keyOf(row);
    const i = key ? at.get(key) : undefined;

    if (i === undefined) {
      if (key) at.set(key, out.length);
      out.push(row);
      continue;
    }

    const earlier = out[i];
    const merged: Row = { ...earlier, ...row };
    for (const column of patched) {
      // One neither row has stays out: named, it would be written as null.
      if (!(column in merged)) continue;
      merged[column] = composePatches(
        earlier[column],
        row[column],
      ) as Row[keyof Row];
    }
    out[i] = merged;
  }

  return out;
}
