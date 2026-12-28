// A message that went out isn't lost to the webhook storing its echo at the
// same moment (commitDispatchedMessage):
//
//   cd supabase/functions && deno test _shared
import { rejects, strictEqual } from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { commitDispatchedMessage } from "./dispatch.ts";
import type { Database } from "./types/database_types.ts";

/** Commits a send on a database that fails with these codes, one each time it
 * is asked, and then takes it. */
function commit(...codes: string[]) {
  let asked = 0;
  const client = createClient<Database>("http://localhost", "none", {
    global: {
      fetch: () => {
        const code = codes[asked++];
        return Promise.resolve(
          code
            ? Response.json({ code, message: code }, { status: 409 })
            : Response.json(true),
        );
      },
    },
  });

  const committed = commitDispatchedMessage({
    client,
    messageId: "a",
    externalId: "b",
    status: { accepted: "2026-12-28T12:00:00Z" },
  });

  return { committed, asked: () => asked };
}

Deno.test("an echo stored at that moment is folded in the second time", async () => {
  const { committed, asked } = commit("23505");
  await committed;
  strictEqual(asked(), 2);
});

Deno.test("what still fails, or fails otherwise, is thrown", async () => {
  const twice = commit("23505", "23505");
  await rejects(twice.committed, { code: "23505" });
  strictEqual(twice.asked(), 2);

  const other = commit("57014");
  await rejects(other.committed, { code: "57014" });
  strictEqual(other.asked(), 1);
});
