// A message that went out isn't lost to the webhook storing its echo at the
// same moment (commitDispatchedMessage), and one that can't go out is refused,
// saying why (refuseSend):
//
//   cd supabase/functions && deno test _shared
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { commitDispatchedMessage, refuseSend } from "./dispatch.ts";
import type { Database, MessageRow } from "./types/database_types.ts";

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

/** Whether the dispatcher is done with a message, and what it failed for. */
async function refusing(
  content: object,
  { status = "connected", sender_address = null as string | null } = {},
) {
  let error: string | undefined;
  const client = createClient<Database>("http://localhost", "none", {
    global: {
      fetch: (_url, init) => {
        if (init?.method !== "PATCH") {
          return Promise.resolve(Response.json([{ status }]));
        }
        error = JSON.parse(init.body as string).status.errors[0];
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    },
  });
  const done = await refuseSend(client, {
    id: "a",
    organization_id: "b",
    service: "whatsapp",
    organization_address: "15550001",
    sender_address,
    content: { version: "1", ...content } as unknown as MessageRow["content"],
  });

  return { done, error };
}

Deno.test("a file that isn't written as one is refused, saying how", async () => {
  const goes = { done: false, error: undefined };
  const link = "https://example.com/a.jpg";
  const stored = "internal://media/organizations/b/attachments/c";

  const { done, error } = await refusing({
    type: "data",
    kind: "image",
    data: { link, caption: "A photo" },
  });
  strictEqual(done, true);
  strictEqual(
    error,
    'A message of kind "image" is written as {"type": "file", "kind": "image", "file": {"uri": "...", "mime_type": "..."}}, with its caption in "text"',
  );

  // a file we store, not said to be one
  const unsaid = { type: "data", kind: "image", file: { uri: stored } };
  deepStrictEqual(await refusing(unsaid), { done, error });

  for (
    const content of [
      { type: "file", kind: "image", file: { uri: stored } },
      { type: "file", kind: "document", file: { uri: link } },
      // the service fetches a link itself
      { type: "data", kind: "image", file: { uri: link } },
      { type: "text", kind: "text", text: "Hello" },
      { type: "data", kind: "location", data: { latitude: 0, longitude: 0 } },
      { type: "parts", kind: "post", text: "", parts: [] },
    ]
  ) deepStrictEqual(await refusing(content), goes);

  // a contact's, here for its read receipt
  deepStrictEqual(
    await refusing(unsaid, { sender_address: "15550002" }),
    goes,
  );
});

Deno.test("an account that isn't connected sends nothing", async () => {
  const text = { type: "text", kind: "text", text: "Hello" };
  const status = "disconnected";

  deepStrictEqual(await refusing(text, { status }), {
    done: true,
    error: "The account 15550001 is not connected",
  });
  deepStrictEqual(
    await refusing(text, { status, sender_address: "15550002" }),
    { done: true, error: undefined },
  );
});
