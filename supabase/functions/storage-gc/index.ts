import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createUnsecureClient, isServiceRole } from "../_shared/supabase.ts";
import * as log from "../_shared/logger.ts";
import { readIn } from "../_shared/in_list.ts";

/**
 * Storage garbage collector, invoked hourly by pg_cron. It removes from the
 * `media` bucket:
 *
 * - A deleted organization's files. `storage.objects` has no FK to
 *   `organizations` (the org id only lives in the path
 *   `organizations/<org_id>/<folder>/<file>`), so it lists the org folders and
 *   drains those whose organization is marked deleted (reap_data removes its
 *   rows) or gone. Reconciling against `organizations` also cleans up anything
 *   orphaned by other means.
 * - A live organization's attachments, artifacts and pictures nothing holds
 *   any more: no message, wherever in its content, and no account's or
 *   contact's picture. Retention, a deleted conversation, an erased account or
 *   a new picture leave them behind; files are named by their content, so one
 *   goes only when its last holder does. unreferenced_media hands them over, a
 *   day after they were stored, each run the 24th of the files its hour
 *   checks. Its own files (`files/<name>`) stay until deleted.
 *
 * Bounded + restartable: at most MAX_DELETES_PER_RUN objects are removed per
 * invocation. Because it deletes what it lists (no offset), the next run
 * simply resumes where this one stopped.
 */

const BUCKET = "media";
const LIST_LIMIT = 1000; // max page size for Storage list()
const MAX_DELETES_PER_RUN = 10000; // upper bound of objects removed per invocation

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Budget = { left: number };

/** Lists the immediate org-id folders under `organizations/` (paginated). */
async function listOrgFolders(client: SupabaseClient): Promise<string[]> {
  const names: string[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await client.storage
      .from(BUCKET)
      .list("organizations", { limit: LIST_LIMIT, offset });

    if (error) throw error;
    if (!data || data.length === 0) break;

    // Folders are returned with a null id; files have a non-null id.
    for (const item of data) {
      if (item.id === null && UUID_RE.test(item.name)) names.push(item.name);
    }

    if (data.length < LIST_LIMIT) break;
    offset += LIST_LIMIT;
  }

  return names;
}

/**
 * Recursively removes every object under `prefix`, depleting `budget`. Deletes
 * what it lists (no offset) so re-listing returns the next batch until empty.
 */
async function drainPrefix(
  client: SupabaseClient,
  prefix: string,
  budget: Budget,
): Promise<number> {
  let removed = 0;

  while (budget.left > 0) {
    const { data, error } = await client.storage
      .from(BUCKET)
      .list(prefix, { limit: LIST_LIMIT });

    if (error) throw error;
    if (!data || data.length === 0) break;

    const files: string[] = [];
    const folders: string[] = [];

    for (const item of data) {
      if (item.id === null) folders.push(`${prefix}/${item.name}`);
      else files.push(`${prefix}/${item.name}`);
    }

    // Drain nested folders first (rare: stored files sit flat in their folder).
    for (const folder of folders) {
      removed += await drainPrefix(client, folder, budget);
      if (budget.left <= 0) return removed;
    }

    if (files.length === 0) break; // only (now-drained) folders remained

    const batch = files.slice(0, budget.left);
    const { error: removeError } = await client.storage
      .from(BUCKET)
      .remove(batch);

    if (removeError) throw removeError;

    removed += batch.length;
    budget.left -= batch.length;

    // Last page and we removed all of it: nothing left under this prefix.
    if (files.length < LIST_LIMIT && batch.length === files.length) break;
  }

  return removed;
}

/**
 * Removes the files of live organizations nothing holds (unreferenced_media),
 * depleting `budget`. A removed file is gone from storage.objects, so asking
 * again returns the next ones.
 */
async function drainUnreferenced(
  client: SupabaseClient,
  budget: Budget,
): Promise<number> {
  let removed = 0;

  while (budget.left > 0) {
    const n = Math.min(LIST_LIMIT, budget.left);
    const { data: names } = await client
      .rpc("unreferenced_media", { n })
      .throwOnError();

    if (!names || names.length === 0) break;

    const { error } = await client.storage.from(BUCKET).remove(names);
    if (error) throw error;

    removed += names.length;
    budget.left -= names.length;

    if (names.length < n) break;
  }

  return removed;
}

Deno.serve(async (req) => {
  if (!isServiceRole(req.headers.get("Authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }

  const client = createUnsecureClient();

  // 1. Which org folders currently exist in storage?
  const orgFolders = await listOrgFolders(client);

  // 2. Which of those orgs are deleted or gone?
  const existing = await readIn(
    orgFolders,
    (part) =>
      client.from("organizations").select("id").in("id", part)
        .is("deleted_at", null).throwOnError(),
  );

  const existingIds = new Set(existing.map((o) => o.id));
  const orphans = orgFolders.filter((id) => !existingIds.has(id));

  // 3. Drain each orphan up to the per-run budget. Triggers on storage.objects
  //    fire per row; billing.update_storage_usage() skips usage accounting for
  //    an org deleted or gone, so these deletes never touch billing.
  const budget: Budget = { left: MAX_DELETES_PER_RUN };
  let removed = 0;
  let drained = 0;

  for (const orgId of orphans) {
    if (budget.left <= 0) break;
    removed += await drainPrefix(client, `organizations/${orgId}`, budget);
    drained++;
  }

  // 4. The files nothing holds any more, with what budget is left.
  const unreferenced = await drainUnreferenced(client, budget);

  const done = budget.left > 0; // budget left ⇒ all of it done
  log.info("storage-gc sweep", {
    orphans: orphans.length,
    drained,
    removed,
    unreferenced,
    done,
  });

  return Response.json({
    orphans: orphans.length,
    drained,
    removed,
    unreferenced,
    done,
  });
});
