// A file whose upload our storage failed is uploaded again; one it refused is
// not.
import { deepStrictEqual } from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";

type Failure = { status?: number; message: string };

const DOWN = { status: 520, message: "HTTP 520 error" };
const UNANSWERED = { message: "connection reset" };
const REFUSED = { status: 403, message: "new row violates row-level security" };
const FULL = { status: 500, message: "Usage limit reached for storage" };

/** What became of an upload that fails these ways first, and its tries. */
async function uploading(...failures: Failure[]) {
  const { uploadToStorage } = await import("./media.ts");
  const keys: string[] = [];
  const client = {
    storage: {
      from: () => ({
        upload: (key: string) => {
          keys.push(key);
          return Promise.resolve({ error: failures[keys.length - 1] ?? null });
        },
      }),
    },
  } as unknown as SupabaseClient;

  const outcome = await uploadToStorage(
    client,
    "an-org",
    "attachments",
    new Blob(["a photo"]),
  ).then((uri) => uri === `internal://media${keys[0]}`, (error) => error);

  // the same file each time
  deepStrictEqual(new Set(keys).size, 1);

  return { outcome, tries: keys.length };
}

Deno.test({
  name: "an upload our storage failed is tried again, twice",
  ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted",
  fn: async () => {
    deepStrictEqual(
      await Promise.all([
        uploading(),
        uploading(DOWN),
        uploading(UNANSWERED, DOWN),
        uploading(DOWN, DOWN, DOWN),
        uploading(REFUSED),
        uploading(FULL),
      ]),
      [
        { outcome: true, tries: 1 },
        { outcome: true, tries: 2 },
        { outcome: true, tries: 3 },
        { outcome: DOWN, tries: 3 },
        { outcome: REFUSED, tries: 1 },
        { outcome: FULL, tries: 1 },
      ],
    );
  },
});
