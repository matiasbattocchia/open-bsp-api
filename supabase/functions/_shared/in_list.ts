/**
 * The rows of a read filtered `in` many values, read a hundred values at a
 * time, or fewer when they are long. PostgREST takes a filter's values in the
 * URL, and one list for a webhook that names hundreds of contacts (a campaign's
 * statuses) makes a URL too long to send. `read` filters on the values it is
 * given.
 */
export async function readIn<T>(
  values: readonly string[],
  read: (part: string[]) => PromiseLike<{ data: T[] | null }>,
  atOnce = 100,
): Promise<T[]> {
  const rows: T[] = [];

  for (let i = 0; i < values.length; i += atOnce) {
    const { data } = await read(values.slice(i, i + atOnce));
    rows.push(...(data ?? []));
  }

  return rows;
}
