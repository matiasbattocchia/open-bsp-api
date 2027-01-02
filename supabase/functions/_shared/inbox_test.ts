// What the inbox shows of a chat (isMessage). It reads a real database, as
// arrival_test.ts does, and is skipped without one:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net _shared/inbox_test.ts
import { deepStrictEqual } from "node:assert/strict";
import {
  isConversationId,
  noConversation,
  readConversation,
  readInbox,
  readReach,
  unsendable,
} from "./inbox.ts";
import {
  createUnsecureClient,
  type Json,
  type MessageInsert,
} from "./supabase.ts";

const ANA = "5550101";

const text = (text: string, more = {}) => ({
  version: "1",
  type: "text",
  kind: "text",
  text,
  ...more,
});

/** Rows of a chat with Ana, and how many seconds ago each was said. */
type Line = [ago: number, content: Json, by?: typeof ANA];

/**
 * What each message shown says, once these rows are stored: opening the chat,
 * and in the inbox, which also tells whether it was answered.
 */
async function shown(...lines: Line[]) {
  const client = createUnsecureClient();
  const address = `5550${Math.floor(Math.random() * 1e8)}`;

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Inbox" })
    .select("id")
    .single()
    .throwOnError();

  try {
    await client
      .from("organizations_addresses")
      .insert({ organization_id, service: "instagram", address })
      .throwOnError();

    const { data: [{ conversation_id }] } = await client
      .from("messages")
      .insert(lines.map(([ago, content, by]) => ({
        organization_id,
        service: "instagram",
        organization_address: address,
        conversation_address: ANA,
        ...(by && { sender_address: by }),
        content,
        // stated, so nothing is woken or sent
        status: {},
        timestamp: new Date(Date.now() - ago * 1000).toISOString(),
      } as MessageInsert)))
      .select("conversation_id")
      .throwOnError();

    const reader = { orgId: organization_id, accounts: new Map() };
    const said = (text: string) =>
      [...text.matchAll(/<msg [^>]*>([^<]*)</g)].map(([, words]) => words);

    const inbox = await readInbox(client, reader, {
      since: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });

    return {
      opened: said(await readConversation(client, reader, conversation_id)),
      inbox: said(inbox.text),
      answered: inbox.text.includes('answered="yes"'),
    };
  } finally {
    // An organization with a connected account is not deleted.
    await client
      .from("organizations_addresses")
      .update({ status: "disconnected" })
      .eq("organization_id", organization_id)
      .throwOnError();
    await client
      .from("organizations")
      .delete()
      .eq("id", organization_id)
      .throwOnError();
  }
}

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name,
    ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted" ||
      !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    // the client keeps its connections open
    sanitizeResources: false,
    sanitizeOps: false,
    fn,
  });
}

test("a row with nothing in it is no message of the chat", async () => {
  for (const nothing of [{}, text("A note", { internal: true })]) {
    // before the contact's, theirs beside it, and after it
    deepStrictEqual(
      await shown(
        [30, text("Our menu")],
        [29, nothing],
        [20, text("Thanks"), ANA],
        [19, nothing, ANA],
        [10, nothing],
      ),
      {
        opened: ["Our menu", "Thanks"],
        inbox: ["Our menu", "Thanks"],
        answered: false,
      },
    );
  }
});

Deno.test("a conversation_id that isn't one is told what one is", () => {
  const where =
    "conversation_id is the id of a conversation, as inbox gives it on each line and query as conversations.id";
  const unknown = "0f9c9f6e-3b0a-4b7e-9d43-0a4f0f1f2a3b";

  deepStrictEqual(
    [unknown, "5491155550101"].map((id) => [
      isConversationId(id),
      noConversation(id),
    ]),
    [
      [true, `There is no conversation ${unknown}. ${where}.`],
      [
        false,
        `There is no conversation 5491155550101. ${where}, not a phone number, a username or a name.`,
      ],
    ],
  );
});

Deno.test("a group that takes only its admins' messages takes no reply", async () => {
  const why = async (extra?: { announce?: boolean; admin?: boolean }) => {
    const group = {
      id: "",
      organization_id: "",
      service: "whatsapp-web",
      organization_address: "",
      address: "123456789@g.us",
      type: "group",
      extra,
    };
    // nothing is read of it: WhatsApp Web has no window
    const reach = await readReach(undefined as never, group);
    return unsendable("whatsapp-web", reach, [{ type: "text", text: "Hi" }]);
  };

  deepStrictEqual(
    await why({ announce: true, admin: false }),
    "Only the group's admins can write in it, and this account isn't one: nothing goes out.",
  );
  deepStrictEqual(await why({ announce: true, admin: true }), undefined);
  deepStrictEqual(await why({ announce: false }), undefined);
  deepStrictEqual(await why(), undefined);
});

test("what the account said since is its answer", async () => {
  deepStrictEqual(
    await shown([20, text("Hi"), ANA], [10, text("Hi, Ana")]),
    { opened: ["Hi", "Hi, Ana"], inbox: ["Hi"], answered: true },
  );
});
