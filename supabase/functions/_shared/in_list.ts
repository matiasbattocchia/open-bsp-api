/** How many values one `in` filter carries. */
const VALUES_AT_ONCE = 100;

/**
 * The rows of a read filtered `in` many values, read a hundred values at a
 * time. PostgREST takes a filter's values in the URL, and one list for a
 * webhook that names hundreds of contacts (a campaign's statuses) makes a URL
 * too long to send. `read` filters on the values it is given.
 */
export async function readIn<T>(
  values: readonly string[],
  read: (part: string[]) => PromiseLike<{ data: T[] | null }>,
): Promise<T[]> {
  const rows: T[] = [];

  for (let i = 0; i < values.length; i += VALUES_AT_ONCE) {
    const { data } = await read(values.slice(i, i + VALUES_AT_ONCE));
    rows.push(...(data ?? []));
  }

  return rows;
}
