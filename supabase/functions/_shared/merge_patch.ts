function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Two merge patches as one, the later over the earlier: an object merges key
 * by key, anything else (a null that removes, an array) replaces. Writing the
 * result once does to a stored row what writing the two in turn would
 * (merge_update_jsonb), but where the later has an object and the earlier
 * something else: no one patch replaces a value with an object.
 *
 * The earlier is written on, as a copy for each patch would make a group's
 * receipts cost the square of its readers. The later is not.
 */
function composePatches(earlier: unknown, later: unknown): unknown {
  if (!isObject(earlier) || !isObject(later)) {
    return later === undefined ? earlier : structuredClone(later);
  }

  for (const [key, value] of Object.entries(later)) {
    // Its own keys alone: `__proto__` reads what every object shares, which
    // must not be written on.
    const own = Object.hasOwn(earlier, key) ? earlier[key] : undefined;
    earlier[key] = composePatches(own, value);
  }
  return earlier;
}

/**
 * The rows that share a key, as one. A webhook can name a message or a contact
 * twice in one payload, and ON CONFLICT cannot touch a row twice in one
 * statement. They merge as the database merges a row written again: the
 * columns it merge-patches (`patched`) composed, any other the later row's.
 * The rows given are left as they are.
 */
export function mergeRepeats<Row extends object>(
  rows: readonly Row[],
  keyOf: (row: Row) => string | null | undefined,
  patched: readonly (keyof Row)[],
): Row[] {
  const named = new Map<string, Row>();
  const out: Row[] = [];

  for (const row of rows) {
    const key = keyOf(row);
    const earlier = key ? named.get(key) : undefined;

    if (!earlier) {
      const first = structuredClone(row);
      if (key) named.set(key, first);
      out.push(first);
      continue;
    }

    // The columns the later row has. One that neither has stays out: named, it
    // would be written as null.
    for (const column of Object.keys(row) as (keyof Row)[]) {
      earlier[column] = patched.includes(column)
        ? composePatches(earlier[column], row[column]) as Row[keyof Row]
        : row[column];
    }
  }

  return out;
}
