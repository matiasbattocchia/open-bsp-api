// One batch against the same lines one at a time: what the bridge sends together
// after an outage leaves the rows it would have left had each line come alone,
// and starts the same jobs.
//
// It runs the function on a real database, as the database does the merging it is
// compared with. With the local stack up (`npx supabase start`), and nothing else
// writing to it:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     SUPABASE_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
//     deno test --allow-env --allow-net generic-webhook
//
// Without them the tests are skipped.
import { deepStrictEqual } from "node:assert/strict";
import postgres from "postgres";
import { createUnsecureClient, type Json } from "../_shared/supabase.ts";

type Line = Record<string, Json>;

const FEEDS = [
  "messages",
  "statuses",
  "contacts",
  "rooms",
  "edits",
  "revokes",
] as const;

type Batch = Partial<Record<(typeof FEEDS)[number], Line[]>>;

const TOKEN = "a-token-of-the-tests";

/** Where a line names the account itself: each run makes one of its own. */
const ACCOUNT = "the-account";

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads. */
async function webhook() {
  if (handler) return handler;

  const serve = Deno.serve;
  Deno.serve = ((given: typeof handler) => {
    handler = given;
  }) as unknown as typeof Deno.serve;
  await import("./index.ts");
  Deno.serve = serve;

  return handler;
}

/** Posts the batches in turn to an account made for them, and answers its rows
 * and the jobs they started. */
async function rowsAfter(batches: Batch[]) {
  const client = createUnsecureClient();
  const address = `5550${Math.floor(Math.random() * 1e8)}`;

  // Where the triggers note each function they call: no API has it.
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!);
  const [{ last }] = await sql`
    select coalesce(max(id), 0) as last from supabase_functions.hooks`;

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Batches" })
    .select("id")
    .single()
    .throwOnError();

  try {
    await client
      .from("organizations_addresses")
      .insert({ organization_id, service: "whatsapp-web", address })
      .throwOnError();

    const post = await webhook();
    for (const batch of batches) {
      const response = await post(
        new Request("http://localhost/whatsapp-web-webhook", {
          method: "POST",
          headers: { Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ organization_address: ACCOUNT, ...batch })
            .replaceAll(ACCOUNT, address),
        }),
      );
      deepStrictEqual([response.status, await response.text()], [200, ""]);
    }

    const { data: contacts } = await client
      .from("contacts_addresses")
      .select("address, extra")
      .eq("organization_id", organization_id)
      .order("address")
      .throwOnError();

    const { data: messages } = await client
      .from("messages")
      .select(
        "external_id, conversation_address, sender_address, content, status, timestamp",
      )
      .eq("organization_id", organization_id)
      .order("external_id")
      .throwOnError();

    const { data: conversations } = await client
      .from("conversations")
      .select("address, extra")
      .eq("organization_id", organization_id)
      .order("address")
      .throwOnError();

    const jobs = await sql`
      select hook_name from supabase_functions.hooks
      where id > ${last} order by hook_name`;

    return {
      contacts,
      conversations,
      // the same job, whether the message made its row or found it
      jobs: jobs.map((job) => job.hook_name.replace(/_on_update$/, "")),
      messages: messages.map(({ status, ...message }) => ({
        ...message,
        // when the row came, which is never the same twice
        status: "pending" in (status as Line)
          ? { ...(status as Line), pending: "now" }
          : status,
      })),
    };
  } finally {
    await sql.end();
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

/** What one batch of the lines leaves, which is what each alone leaves. */
async function together(before: Batch[], lines: Batch[]) {
  const whole: Batch = {};
  for (const feed of FEEDS) {
    const all = lines.flatMap((line) => line[feed] ?? []);
    if (all.length) whole[feed] = all;
  }

  const rows = await rowsAfter([...before, whole]);
  deepStrictEqual(rows, await rowsAfter([...before, ...lines]));

  return rows;
}

function test(name: string, run: () => Promise<void>) {
  Deno.test({
    name,
    ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted" ||
      !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
      !Deno.env.get("SUPABASE_DB_URL"),
    // the client keeps its connections open
    sanitizeResources: false,
    sanitizeOps: false,
    fn: () => {
      Deno.env.set("WHATSAPP_WEB_TOKEN", TOKEN);
      return run();
    },
  });
}

const ANA = "5550101";
const BRUNO = "5550102";
const GROUP = "123456789@g.us";
const AT = "2026-01-05T10:00:00+00:00";
const LATER = "2026-01-05T10:05:00+00:00";
const LATEST = "2026-01-05T10:10:00+00:00";

const AGENT = "handle_incoming_message_to_agent";
const MARK_READ = "handle_mark_as_read_to_dispatcher";
const MEDIA = "handle_message_to_media_preprocessor";

const text = (words: string) => ({
  version: "1",
  type: "text",
  kind: "text",
  text: words,
});

const picture = {
  version: "1",
  type: "file",
  kind: "image",
  text: "Our menu",
  file: { uri: "https://example.test/menu.jpg", mime_type: "image/jpeg" },
};

/** The same picture, when its file could not be had. */
const placeholder = {
  version: "1",
  type: "data",
  kind: "media_placeholder",
  text: "Our menu",
  file: { mime_type: "image/jpeg" },
};

const received = (content: Json, status?: Json): Batch => ({
  messages: [{
    external_id: "m1",
    conversation_address: ANA,
    sender_address: ANA,
    content,
    ...(status && { status }),
    timestamp: AT,
  }],
});

/** A message of the account's own, as its echo brings it. */
const sent = (conversation_address: string): Batch => ({
  messages: [{
    external_id: "m1",
    conversation_address,
    content: text("Hello"),
    status: { sent: AT },
    timestamp: AT,
  }],
});

const receipt = (
  conversation_address: string,
  status: Record<string, Json>,
): Batch => ({
  statuses: [{ external_id: "m1", conversation_address, status }],
});

test("a line the database refuses is passed, alone", async () => {
  const nul = "\u0000"; // no text in Postgres holds one
  const [line] = received(text("Hi")).messages!;

  const { contacts, messages } = await rowsAfter([{
    contacts: [
      { address: ANA, extra: { name: "Ana" } },
      { address: BRUNO, extra: { name: nul } },
    ],
    messages: [
      line,
      { ...line, external_id: "m2", content: text(nul) },
      { ...line, external_id: "m3" },
    ],
  }]);

  deepStrictEqual(contacts, [{ address: ANA, extra: { name: "Ana" } }]);
  deepStrictEqual(messages.map((row) => row.external_id), ["m1", "m3"]);
});

test("two people of a group read a message", async () => {
  const { messages } = await together([sent(GROUP)], [
    receipt(GROUP, { delivered: { [ANA]: AT } }),
    receipt(GROUP, { read: { [ANA]: LATER } }),
    receipt(GROUP, { delivered: { [BRUNO]: AT } }),
    receipt(GROUP, { read: { [BRUNO]: LATER } }),
  ]);

  deepStrictEqual(messages[0].status, {
    sent: AT,
    delivered: { [ANA]: AT, [BRUNO]: AT },
    read: { [ANA]: LATER, [BRUNO]: LATER },
  });
});

test("a group's lines say who may write in it", async () => {
  const [line] = received(text("Hi")).messages!;
  const said = (facts: Line, more: Line = {}): Batch => ({
    messages: [{
      ...line,
      ...more,
      conversation_address: GROUP,
      ...facts,
    }] as Batch["messages"],
  });
  const all = { conversation_members: 3, conversation_announce: false };
  const closed = { ...all, conversation_announce: true };
  const room = (facts: Line): Batch => ({
    rooms: [{ address: GROUP, ...facts }],
  });

  const cases: [string, Batch[], Line][] = [
    ["everyone", [said(all)], { admin: false, announce: false }],
    ["its admins", [said(closed)], { admin: false, announce: true }],
    [
      "its admins, the account one of them",
      [said({ ...closed, conversation_admin: true })],
      { admin: true, announce: true },
    ],
    [
      "in a message of the past too",
      [said(closed, { status: { read: AT } })],
      { admin: false, announce: true },
    ],
    [
      "everyone again",
      [said(closed), said(all, { external_id: "m2" })],
      { admin: false, announce: false },
    ],
    [
      "nothing new, when the bridge could not read it",
      [
        said({ ...closed, conversation_admin: true }),
        said({}, { external_id: "m2" }),
      ],
      { admin: true, announce: true },
    ],
    [
      "nothing of it, from a bridge that doesn't know",
      [said({ conversation_members: 3 })],
      { admin: false },
    ],
    [
      "nothing new, by a change of something else",
      [said(closed), room({ members: 4 })],
      { admin: false, announce: true },
    ],
    [
      "that it opened",
      [said(closed), room({ members: 3, announce: false })],
      { admin: false, announce: false },
    ],
    [
      "that the account became an admin",
      [said(closed), room({ members: 3, admin: true })],
      { admin: true, announce: true },
    ],
  ];

  for (const [name, lines, expected] of cases) {
    const { conversations } = await together([], lines);
    const { muted: _, archived: __, ...extra } = conversations[0].extra as Line;
    deepStrictEqual(extra, expected, name);
  }

  // a direct chat's say nothing of it
  const { conversations } = await rowsAfter([received(text("Hi"))]);
  deepStrictEqual(conversations[0].extra, { muted: false, archived: false });
});

test("a receipt that says nothing is followed by one that does", async () => {
  const { messages } = await together([sent(ANA)], [
    { statuses: [{ external_id: "m1", conversation_address: ANA }] },
    receipt(ANA, { delivered: AT }),
    { statuses: [{ external_id: "m1", conversation_address: ANA }] },
  ]);

  deepStrictEqual(messages[0].status, { sent: AT, delivered: AT });
});

test("a message is sent and read, and read again", async () => {
  const { messages } = await together([sent(ANA)], [
    receipt(ANA, { sent: LATER }),
    receipt(ANA, { read: LATER }),
    receipt(ANA, { read: LATEST }),
  ]);

  deepStrictEqual(messages[0].status, { sent: LATER, read: LATEST });
});

test("a contact's name is followed by lines without it", async () => {
  const profile = { about: "Out for lunch", devices: 2 };

  const { contacts } = await together([], [
    { contacts: [{ address: ANA, extra: { name: "Ana" } }] },
    { contacts: [{ address: ANA, extra: { profile } }] },
    { contacts: [{ address: ANA }] },
    // named by a message, and only described by the feed
    {
      messages: [{
        external_id: "m2",
        conversation_address: BRUNO,
        sender_address: BRUNO,
        sender_name: "Bruno",
        content: text("Hi"),
        timestamp: AT,
      }],
    },
    { contacts: [{ address: BRUNO, extra: { profile } }] },
  ]);

  deepStrictEqual(contacts, [
    { address: ANA, extra: { name: "Ana", profile } },
    { address: BRUNO, extra: { name: "Bruno", profile } },
  ]);
});

test("the contacts feed stands over the name a message gives", async () => {
  const [named] = received(text("Hi")).messages!;

  const { contacts } = await together([], [
    { messages: [{ ...named, sender_name: "ana ✨" }] },
    { contacts: [{ address: ANA, extra: { name: "Ana" } }] },
  ]);

  deepStrictEqual(contacts, [{ address: ANA, extra: { name: "Ana" } }]);
});

test("a message that did not decrypt is followed by its content", async () => {
  const lines = [
    received({
      version: "1",
      type: "data",
      kind: "unsupported",
      data: { type: "undecryptable" },
    }),
    received({ ...text("Hi"), data: null }),
    received(text("Hi there")),
  ];

  const two = await together([], lines.slice(0, 2));
  deepStrictEqual(two.messages[0].content, text("Hi"));

  const three = await together([], lines);
  deepStrictEqual(three.messages[0].content, text("Hi there"));
});

test("a live message is new whatever came with a status before it", async () => {
  const failed = received(placeholder, { errors: ["the download stalled"] });
  const imported = received(picture, { read: AT });

  for (
    const [stamped, jobs] of [
      [failed, [AGENT, MEDIA]],
      // the read mark it takes back is looked at too, and the dispatcher owes
      // nothing for one that is not there
      [imported, [AGENT, MARK_READ, MEDIA]],
    ] as const
  ) {
    const after = await together([], [stamped, received(picture)]);

    deepStrictEqual(after.messages[0].content, picture);
    deepStrictEqual(after.messages[0].status, { pending: "now" });
    deepStrictEqual(after.jobs, jobs);
  }
});

test("a message read on another device wakes the agent once", async () => {
  const read = receipt(ANA, { read: LATER });
  const lines = [received(picture), read];

  const after = await together([], lines);
  deepStrictEqual(after.messages[0].content, picture);
  deepStrictEqual(after.messages[0].status, { pending: "now", read: LATER });
  deepStrictEqual(after.jobs, [AGENT, MARK_READ, MEDIA]);

  // the bridge posts again a batch whose answer it did not get
  const batch = { ...received(picture), ...read };
  deepStrictEqual(await rowsAfter([batch, batch]), after);
});

test("history and echoes wake nothing, read or not", async () => {
  const history = received(picture, { read: AT });
  const read = receipt(ANA, { read: LATER });

  for (const lines of [[history], [history, read], [sent(ANA), read]]) {
    const { jobs } = await together([], lines);

    deepStrictEqual(jobs, []);
  }
});

test("a message of the account's own comes before or after its receipts", async () => {
  const receipts = [
    receipt(GROUP, { delivered: { [ANA]: AT } }),
    receipt(GROUP, { read: { [ANA]: LATER } }),
  ];
  const after = await together([], [sent(GROUP), ...receipts]);

  deepStrictEqual(after.messages[0].content, text("Hello"));
  deepStrictEqual(after.messages[0].status, {
    sent: AT,
    delivered: { [ANA]: AT },
    read: { [ANA]: LATER },
  });
  deepStrictEqual(await rowsAfter([...receipts, sent(GROUP)]), after);

  // history says of a group's that it was read, and not by whom
  const [own] = sent(GROUP).messages!;
  const { messages } = await together([], [
    { messages: [{ ...own, status: { read: AT } }] },
    ...receipts,
  ]);

  deepStrictEqual(messages[0].status, {
    delivered: { [ANA]: AT },
    read: { [ANA]: LATER },
  });
});

test("a line that names the account as its author has no sender", async () => {
  const [own] = sent(ANA).messages!;
  const named = { ...own, sender_address: ACCOUNT, sender_name: "The shop" };
  const change = {
    original_message_id: "m1",
    conversation_address: ANA,
    sender_address: ACCOUNT,
    timestamp: LATER,
  };
  const edit = { ...change, text: "Hello, Ana" };

  const cases: [Batch[], Json, Json][] = [
    [[{ messages: [named] }], text("Hello"), { sent: AT }],
    [
      [{ messages: [named] }, { edits: [edit] }],
      text("Hello, Ana"),
      { sent: AT, edited: LATER },
    ],
    // a change that comes before its message, or alone, is the row
    [[{ edits: [edit] }], text("Hello, Ana"), { edited: LATER }],
    [[{ revokes: [change] }], {}, { deleted: LATER }],
    [
      [{ messages: [named] }, { revokes: [change] }],
      text("Hello"),
      { sent: AT, deleted: LATER },
    ],
  ];

  for (const [lines, content, status] of cases) {
    const after = await together([], lines);

    deepStrictEqual(after.messages.map((row) => row.sender_address), [null]);
    deepStrictEqual(after.messages[0].content, content);
    deepStrictEqual(after.messages[0].status, status);
    deepStrictEqual(after.jobs, []);
    // the account is no contact of its own
    deepStrictEqual(after.contacts, []);
  }
});

test("whoever deletes a message is not its author", async () => {
  const deleted: Batch = {
    revokes: [{
      original_message_id: "m1",
      conversation_address: GROUP,
      sender_address: BRUNO, // an admin of the group
      timestamp: LATER,
    }],
  };
  const [own] = sent(GROUP).messages!;
  const { status: _, ...live } = own;

  const cases: [Line, string | null, Json, string[]][] = [
    [own, null, { sent: AT, deleted: LATER }, []],
    // on its phone, where the bridge names the account
    [
      { ...own, sender_address: ACCOUNT },
      null,
      { sent: AT, deleted: LATER },
      [],
    ],
    [{ ...live, sender_address: ANA }, ANA, {
      pending: "now",
      deleted: LATER,
    }, [AGENT]],
  ];

  for (const [message, author, status, jobs] of cases) {
    const lines = [{ messages: [message] }, deleted] as Batch[];
    const after = await together([], lines);

    deepStrictEqual(after.messages[0].sender_address, author);
    deepStrictEqual(after.messages[0].status, status);
    deepStrictEqual(after.jobs, jobs);

    // the other way round, a contact's comes already deleted, and wakes nothing
    const { pending: __, ...still } = status as Record<string, Json>;
    const reversed = await rowsAfter(lines.toReversed());

    deepStrictEqual(reversed.messages[0].sender_address, author);
    deepStrictEqual(reversed.messages[0].content, text("Hello"));
    deepStrictEqual(reversed.messages[0].status, still);
    deepStrictEqual(reversed.jobs, []);
  }
});

test("a message of the account's own is never armed", async () => {
  const [{ status: _, ...own }] = sent(ANA).messages!;

  for (const line of [own, { ...own, sender_address: ACCOUNT }]) {
    // alone, and beside a contact's live one, which is
    const alone = await rowsAfter([{ messages: [line] }]);
    deepStrictEqual(alone.messages[0].status, { sent: AT });
    deepStrictEqual(alone.jobs, []);

    const [live] = received(text("Hi")).messages!;
    const { messages } = await rowsAfter([{
      messages: [{ ...live, external_id: "m0" }, line],
    }]);
    deepStrictEqual(
      messages.map((row) => [row.sender_address, row.status]),
      [[ANA, { pending: "now" }], [null, { sent: AT }]],
    );
  }
});

test("a picture and its placeholder come in either order", async () => {
  const failed = received(placeholder, { errors: ["the download stalled"] });
  const stored = received(picture, { read: AT });

  for (const lines of [[stored, failed], [failed, stored]]) {
    const { messages } = await together([], lines);

    deepStrictEqual(messages[0].content, picture);
  }
});

test("a picture with buttons keeps its file and its choices", async () => {
  const interactive = {
    form: "buttons",
    footer: "Until ten",
    options: [{ id: "book", title: "Book" }, { id: "call", title: "Call me" }],
  };

  const { messages } = await together([], [
    received({ ...picture, interactive }),
    received({ ...placeholder, interactive }, {
      errors: ["the download stalled"],
    }),
  ]);

  deepStrictEqual(messages[0].content, { ...picture, interactive });
});
