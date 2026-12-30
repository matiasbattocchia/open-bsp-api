// What a session's stream leaves (contract 2): its items, the files they name on
// the bridge, and what happens to a post that cannot be taken whole.
//
// It runs the function on a real database and storage, as index_test.ts does,
// and is skipped without them.
import { deepStrictEqual } from "node:assert/strict";
import postgres from "postgres";
import { createUnsecureClient, type Json } from "../_shared/supabase.ts";

type Row = Record<string, Json>;

type Item = { type: string; body: Row };

const TOKEN = "a-token-of-the-tests";

/** The files the bridge has, by id, each as it answers it. */
let files: Record<string, () => Response> = {};

/** What the bridge says of a session. */
let session: Row = {};

/** What the bridge was asked for. */
let asked: string[] = [];

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads, reading
 * where the bridge is. */
async function webhook() {
  if (handler) return handler;

  const serve = Deno.serve;
  const bridge = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const { pathname, searchParams } = new URL(request.url);
      const [, id] = /^\/sessions\/[^/]+\/media\/(\w+)$/.exec(pathname) ?? [];

      if (!id) {
        asked.push(`${request.method} ${pathname}`);
        return Response.json(session);
      }
      asked.push(id);
      return request.headers.get("Authorization") === `Bearer ${TOKEN}` &&
          searchParams.has("max_bytes")
        ? files[id]()
        : new Response(null, { status: 401 });
    },
  );
  bridge.unref();
  Deno.env.set("WHATSAPP_WEB_URL", `http://127.0.0.1:${bridge.addr.port}`);
  Deno.env.set("WHATSAPP_WEB_TOKEN", TOKEN);

  Deno.serve = ((given: typeof handler) => {
    handler = given;
  }) as unknown as typeof Deno.serve;
  await import("./index.ts");
  Deno.serve = serve;

  return handler;
}

type Post = (...items: Item[]) => Promise<number>;

/** An organization with the number, which another has too, and what `run` does
 * with its stream. `rows` answers what it has now. */
async function stream(
  run: (
    post: Post,
    rows: () => Promise<{
      account: Row | null;
      contacts: Row[];
      messages: Record<string, { content: Row; status: Row }>;
      jobs: string[];
    }>,
    organization: {
      id: string;
      address: string;
      /** The other one's id, and a post of its session. */
      elsewhere: string;
      postElsewhere: Post;
      sql: postgres.Sql;
    },
  ) => Promise<void>,
  { paired = true } = {},
) {
  const client = createUnsecureClient();
  const address = `5550${Math.floor(Math.random() * 1e8)}`;
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1 });
  const ids: string[] = [];

  try {
    for (const name of ["Stream", "Elsewhere"]) {
      const { data: { id } } = await client
        .from("organizations")
        .insert({ name })
        .select("id")
        .single()
        .throwOnError();
      ids.push(id);
    }
    const [organization_id, elsewhere] = ids;

    // The last to connect it has the number, so a search by number finds the
    // other organization.
    for (const id of paired ? [organization_id, elsewhere] : []) {
      await client
        .from("organizations_addresses")
        .insert({ organization_id: id, service: "whatsapp-web", address })
        .throwOnError();
    }

    const [{ last }] = await sql`
      select coalesce(max(id), 0) as last from supabase_functions.hooks`;
    const take = await webhook();
    asked = [];

    const postOf = (organization_id: string): Post => async (...items) => {
      const session = `${address}@${organization_id}`;
      const response = await take(
        new Request(
          `http://localhost/whatsapp-web-webhook/${organization_id}`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${TOKEN}` },
            body: JSON.stringify({
              session,
              items: items.map(({ type, body }, n) => ({
                cursor: `${n}`,
                type,
                body: {
                  session,
                  ...(type === "event"
                    ? { organization_id, address }
                    : { organization_address: address }),
                  ...body,
                },
              })),
              cursor: `${items.length}`,
              filter_revision: null,
            }),
          },
        ),
      );
      await response.body?.cancel();
      return response.status;
    };

    const rows = async () => {
      const { data: account } = await client
        .from("organizations_addresses")
        .select("status, issue, extra")
        .eq("organization_id", organization_id)
        .eq("address", address)
        .maybeSingle()
        .throwOnError();
      const { data: contacts } = await client
        .from("contacts_addresses")
        .select("address, extra")
        .eq("organization_id", organization_id)
        .order("address")
        .throwOnError();
      const { data: messages } = await client
        .from("messages")
        .select("external_id, content, status")
        .eq("organization_id", organization_id)
        .throwOnError();
      const jobs = await sql`
        select hook_name from supabase_functions.hooks
        where id > ${last} order by hook_name`;

      return {
        account,
        contacts,
        messages: Object.fromEntries(
          messages.map(({ external_id, content, status }) => [
            external_id,
            { content: content as Row, status: status as Row },
          ]),
        ),
        jobs: jobs.map((job) => job.hook_name),
      };
    };

    await run(postOf(organization_id), rows, {
      id: organization_id,
      address,
      elsewhere,
      postElsewhere: postOf(elsewhere),
      sql,
    });
  } finally {
    await sql.end();
    // An organization with a connected account is not deleted.
    await client
      .from("organizations_addresses")
      .update({ status: "disconnected" })
      .in("organization_id", ids)
      .throwOnError();
    await client.from("organizations").delete().in("id", ids).throwOnError();
  }
}

function test(name: string, run: () => Promise<void>) {
  Deno.test({
    name,
    ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted" ||
      !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
      !Deno.env.get("SUPABASE_DB_URL"),
    // the client and the bridge keep their connections open
    sanitizeResources: false,
    sanitizeOps: false,
    fn: run,
  });
}

const ANA = "5550101";
const AT = "2026-01-05T10:00:00+00:00";

const batch = (body: Row): Item => ({ type: "batch", body });
const word = (event: string, extra?: Row, at = "10:00"): Item => ({
  type: "event",
  body: {
    event,
    id: JSON.stringify([event, extra ?? null, at]),
    timestamp: `2026-01-05T${at}:00Z`,
    ...(extra && { extra }),
  },
});
const paired = (at?: string) =>
  word("connected", { device: "5550100:7@s.whatsapp.net" }, at);

const message = (external_id: string, content: Row): Row => ({
  external_id,
  conversation_address: ANA,
  sender_address: ANA,
  content: { version: "1", ...content },
  timestamp: AT,
});
const text = (id: string, words = "Hi") =>
  message(id, { type: "text", kind: "text", text: words });
const picture = (id: string) =>
  message(id, {
    type: "file",
    kind: "image",
    text: "Our menu",
    file: { uri: `media/${id}`, mime_type: "image/jpeg", name: "menu.jpg" },
  });

const bytes = (words: string) => () =>
  new Response(words, { headers: { "Content-Type": "image/jpeg" } });
const answers = (status: number, code?: string) => () =>
  code ? Response.json({ code }, { status }) : new Response(null, { status });

const uriOf = (row: { content: Row } | undefined) =>
  (row?.content.file as Row | undefined)?.uri as string;

test("a post's items land in their order, in the path's organization", () =>
  stream(async (post, rows, { id, address }) => {
    files = { m2: bytes("a menu") };

    deepStrictEqual(
      await post(
        paired(),
        batch({ messages: [text("m1"), picture("m2")] }),
        batch({
          edits: [{
            original_message_id: "m1",
            conversation_address: ANA,
            sender_address: ANA,
            text: "Hi there",
            timestamp: AT,
          }],
        }),
      ),
      200,
    );

    const { account, messages, jobs } = await rows();
    deepStrictEqual(account?.extra, {
      device: "5550100:7@s.whatsapp.net",
      phone_number: address,
      last_word_at: "2026-01-05T10:00:00.000Z",
      last_word_id: paired().body.id,
      paired_at: "2026-01-05T10:00:00.000Z",
    });
    deepStrictEqual(messages.m1.content.text, "Hi there");
    deepStrictEqual(messages.m2.content.text, "Our menu");
    deepStrictEqual(messages.m2.content.file, {
      uri: uriOf(messages.m2),
      mime_type: "image/jpeg",
      name: "menu.jpg",
    });
    // one of each for each message, but the text has nothing to preprocess
    deepStrictEqual(jobs, [
      "handle_incoming_message_to_agent",
      "handle_incoming_message_to_agent",
      "handle_message_to_media_preprocessor",
    ]);

    // the bytes are the organization's
    const [, path] = uriOf(messages.m2).split("internal://media/");
    deepStrictEqual(path.startsWith(`organizations/${id}/attachments/`), true);
    const { data } = await createUnsecureClient().storage.from("media")
      .download(path);
    deepStrictEqual(await data!.text(), "a menu");
  }, { paired: false }));

test("a mention is stored as WhatsApp says it, by its address alone", () =>
  stream(async (post, rows) => {
    const mentions = [{ address: "5550102" }, { address: "all", name: "all" }];
    const named = text("m1", "@5550102 @all lunch");
    (named.content as Row).mentions = mentions;
    const edited = {
      conversation_address: ANA,
      sender_address: ANA,
      text: "@5550102 @all dinner",
      mentions,
      timestamp: AT,
    };

    await post(
      batch({ messages: [named, text("m2")] }),
      batch({ edits: [{ original_message_id: "m2", ...edited }] }),
    );

    const { messages: { m1, m2 } } = await rows();
    deepStrictEqual([m1.content.mentions, m2.content.mentions], [
      mentions,
      mentions,
    ]);
  }));

test("a post cut short goes further when it comes again", () =>
  stream(async (post, rows) => {
    const ids = ["m1", "m2", "m3", "m4", "m5"];
    files = Object.fromEntries(ids.map((id) => [id, bytes(id)]));
    files.m5 = answers(503);
    const item = batch({ messages: ids.map(picture) });

    deepStrictEqual(await post(item), 500);
    deepStrictEqual(asked, ids);
    const before = await rows();
    // each lands with its file, so all that came before the one that failed
    deepStrictEqual(Object.keys(before.messages).sort(), ids.slice(0, 4));

    files.m5 = bytes("m5");
    asked = [];
    deepStrictEqual(await post(item), 200);
    deepStrictEqual(asked, ["m5"]);

    const after = await rows();
    deepStrictEqual(Object.keys(after.messages).sort(), ids);
    deepStrictEqual(after.messages.m1, before.messages.m1);
    deepStrictEqual(after.jobs.length, 2 * ids.length);

    // all of it once more: nothing is fetched, nothing wakes
    asked = [];
    deepStrictEqual(await post(item), 200);
    deepStrictEqual(asked, []);
    deepStrictEqual(await rows(), after);
  }));

test("a file that will never be had leaves its message", () =>
  stream(async (post, rows, organization) => {
    files = {
      m1: answers(413),
      m2: answers(404, "gone"),
      m3: bytes("a menu"),
      m4: bytes("another menu"),
      m5: answers(404, "unknown_session"),
    };

    deepStrictEqual(
      await post(batch({ messages: ["m1", "m2", "m3", "m5"].map(picture) })),
      200,
    );

    // its storage plan is full
    await createUnsecureClient()
      .schema("billing")
      .from("usage")
      .upsert({
        organization_id: organization.id,
        product_id: "storage",
        interval: "lifetime",
        quantity: 1e15,
      })
      .throwOnError();
    deepStrictEqual(await post(batch({ messages: [picture("m4")] })), 200);

    const { messages } = await rows();
    for (
      const [id, reason] of [
        ["m1", "File too large (limit: 50 MB)"],
        ["m2", "The bridge no longer has the file"],
        ["m4", "Usage limit reached for storage"],
        ["m5", "The bridge no longer has the file"],
      ]
    ) {
      deepStrictEqual(messages[id], {
        content: {
          version: "1",
          type: "data",
          kind: "media_placeholder",
          text: "Our menu",
          data: {},
          file: { mime_type: "image/jpeg", name: "menu.jpg" },
        },
        status: { errors: [reason] },
      });
    }
    deepStrictEqual(messages.m3.content.type, "file");
  }));

test("a 404 that is not the bridge's own means later", () =>
  stream(async (post, rows) => {
    for (const code of [undefined, "not_found"]) {
      files = { m1: answers(404, code) };
      deepStrictEqual(await post(batch({ messages: [picture("m1")] })), 500);
    }
    deepStrictEqual((await rows()).messages, {});
  }));

test("a file whose type cannot be served leaves its message", () =>
  stream(async (post, rows) => {
    const types = ["image/\u0001jpeg", "image/\u0000jpeg", "a".repeat(10_000)];
    const messages = types.map((mime_type, n) => {
      const line = picture(`m${n}`);
      ((line.content as Row).file as Row).mime_type = mime_type;
      return line;
    });

    deepStrictEqual(await post(batch({ messages })), 200);

    deepStrictEqual(asked, []);
    const stored = Object.values((await rows()).messages);
    deepStrictEqual(
      stored.map(({ content, status }) => [
        content.kind,
        content.text,
        (content.file as Row).mime_type,
        (status as Row).errors,
      ]),
      types.map(() => [
        "media_placeholder",
        "Our menu",
        "application/octet-stream",
        ["The file's type is not valid"],
      ]),
    );
  }));

test("ids as long as the bridge's, and one far longer, are read", () =>
  stream(async (post, rows) => {
    files = { gone: answers(404, "gone") };
    const ids = Array.from({ length: 100 }, (_, n) => `${n}`.padStart(90, "0"));
    const messages = [...ids, "0".repeat(20_000)].map((external_id) => ({
      ...picture("gone"),
      external_id,
    }));

    deepStrictEqual(await post(batch({ messages })), 200);
    deepStrictEqual(Object.keys((await rows()).messages).length, 101);
  }));

test("a session of another organization is not taken", () =>
  stream(async (_post, rows, { id, address }) => {
    const take = await webhook();
    const response = await take(
      new Request(`http://localhost/whatsapp-web-webhook/${id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({
          session: `${address}@${crypto.randomUUID()}`,
          items: [{
            type: "batch",
            body: { organization_address: address, messages: [text("m1")] },
          }],
        }),
      }),
    );
    await response.body?.cancel();

    deepStrictEqual([response.status, (await rows()).messages], [400, {}]);
  }));

test("a post that comes again says its words once", () =>
  stream(async (post, rows) => {
    // it is never taken whole, for the file that ends it
    files = { m1: answers(503) };
    const unread = batch({ messages: [picture("m1")] });
    const device = { device: "5550100:8@s.whatsapp.net" };

    for (
      const [words, status, reason, emails] of [
        [
          [paired("10:01"), word("logged_out", {}, "10:02")],
          "disconnected",
          "logged_out",
          1,
        ],
        [
          [
            paired("10:03"),
            word("replaced", {}, "10:04"),
            word("connected", undefined, "10:05"),
          ],
          "connected",
          undefined,
          2,
        ],
        [
          [
            word("connected", undefined, "10:06"),
            word("client_outdated", {}, "10:07"),
          ],
          "disconnected",
          "outdated",
          3,
        ],
        [[word("connected", device, "10:08")], "connected", undefined, 3],
      ] as const
    ) {
      for (let n = 0; n < 3; n++) {
        deepStrictEqual(await post(...words, unread), 500);
      }

      const { account, jobs } = await rows();
      deepStrictEqual(
        [account?.status, (account?.issue as Row | null)?.reason],
        [status, reason],
      );
      deepStrictEqual(
        jobs.filter((job) => job === "notify_address_issue").length,
        emails,
      );
    }
  }, { paired: false }));

test("an old word leaves the number with whoever paired it since", () =>
  stream(async (post, rows, { postElsewhere }) => {
    await post(paired("10:00"));
    // which is down for now
    await postElsewhere(paired("10:05"), word("replaced", {}, "10:06"));
    asked = [];

    // its pairing once more, one that comes for the first time, and a reconnect
    for (
      const old of [
        paired("10:00"),
        paired("10:03"),
        word("connected", undefined, "10:04"),
      ]
    ) {
      deepStrictEqual(await post(old), 200);
      deepStrictEqual((await rows()).account?.status, "disconnected");
    }
    deepStrictEqual(asked, []); // and no session is ended

    // a pairing newer than the other's is not old, whatever that one said since
    await postElsewhere(word("connected", undefined, "10:10"));
    deepStrictEqual(await post(paired("10:08")), 200);
    deepStrictEqual((await rows()).account?.status, "connected");
  }, { paired: false }));

test("a reconnect that comes late does not end the session paired since", () =>
  stream(async (post, rows, { id, address, elsewhere, postElsewhere }) => {
    await post(paired("10:00"));
    await postElsewhere(paired("10:05"));
    asked = [];

    // of the session before the one the next post tells of
    deepStrictEqual(await post(word("connected", undefined, "10:06")), 200);
    deepStrictEqual(asked, []);
    deepStrictEqual(await post(paired("10:10")), 200);
    deepStrictEqual((await rows()).account?.status, "connected");
    deepStrictEqual(asked, [`DELETE /sessions/${address}@${elsewhere}`]);

    // one that comes as it is said ends its session: the number is not its own
    asked = [];
    const now = word("connected");
    now.body.timestamp = new Date().toISOString();
    deepStrictEqual(await postElsewhere(now), 200);
    deepStrictEqual(asked, [
      `GET /sessions/${address}@${id}`,
      `DELETE /sessions/${address}@${elsewhere}`,
    ]);
  }, { paired: false }));

test("an account its member disconnected takes nothing, and its session ends", () =>
  stream(async (post, rows, { id, address }) => {
    const held = `GET /sessions/${address}@${id}`;
    const ended = `DELETE /sessions/${address}@${id}`;
    const stored = async () => Object.keys((await rows()).messages).sort();
    const says = (id: string) => batch({ messages: [text(id)] });

    await post(paired("10:00"), says("m1"));
    await createUnsecureClient()
      .from("organizations_addresses")
      .update({ status: "disconnected" })
      .eq("organization_id", id)
      .throwOnError();

    // it could not be ended then: it is with a message, up as it was, and with
    // its reconnect, the bridge back
    const back = word("connected", undefined, "10:05");
    for (const paired_at of ["2026-01-05T10:00:00.500Z", null]) {
      session = { paired_at };
      for (const item of [says("m2"), back]) {
        asked = [];
        deepStrictEqual(await post(item), 200);
        deepStrictEqual(asked, [held, ended]);
      }
    }
    deepStrictEqual(await stored(), ["m1"]);
    deepStrictEqual((await rows()).account?.status, "disconnected");

    // paired again before these came: the session is the new one
    asked = [];
    session = { paired_at: "2026-01-05T10:10:00.500Z" };
    deepStrictEqual(await post(says("m2"), back), 200);
    deepStrictEqual(asked, [held, held]);
    deepStrictEqual(await post(paired("10:10"), says("m3")), 200);
    deepStrictEqual(await stored(), ["m1", "m3"]);

    // one that went down on its own takes what the bridge owed
    await post(word("logged_out", {}, "10:15"), says("m4"));
    deepStrictEqual(await stored(), ["m1", "m3", "m4"]);

    // and nothing once it is deleted
    await createUnsecureClient()
      .from("organizations_addresses")
      .update({ deleted_at: AT })
      .eq("organization_id", id)
      .throwOnError();
    asked = [];
    deepStrictEqual(await post(says("m5")), 200);
    deepStrictEqual(await stored(), ["m1", "m3", "m4"]);
    deepStrictEqual(asked, [held, ended]);
    session = {};
  }, { paired: false }));

test("a pairing over the plan's connections is refused for good", () =>
  stream(async (post, rows, { id, address }) => {
    const client = createUnsecureClient();
    const others = [1, 2, 3].map((n) => ({
      organization_id: id,
      service: "whatsapp-web" as const,
      address: `${address}${n}`,
    }));
    const setStatus = (address: string, status: "connected" | "disconnected") =>
      client
        .from("organizations_addresses")
        .update({ status })
        .eq("organization_id", id)
        .eq("address", address)
        .throwOnError();
    await setStatus(address, "disconnected");
    await client.from("organizations_addresses").insert(others).throwOnError();

    // the post comes again, for the file that ends it
    files = { m1: answers(503) };
    const items = [paired(), batch({ messages: [picture("m1")] })];
    for (let n = 0; n < 3; n++) deepStrictEqual(await post(...items), 500);

    const { data: logs } = await client
      .from("logs")
      .select("category")
      .eq("organization_id", id)
      .throwOnError();
    deepStrictEqual(logs, [{ category: "billing" }]);

    // and once more with a place free
    await setStatus(others[0].address, "disconnected");
    files = { m1: bytes("a menu") };
    deepStrictEqual(await post(...items), 200);
    deepStrictEqual((await rows()).account?.status, "disconnected");
  }));

test("words of the same second are each heard", () =>
  stream(async (post, rows, { postElsewhere }) => {
    await postElsewhere(paired());

    deepStrictEqual(
      await post(paired(), word("replaced"), word("connected")),
      200,
    );
    deepStrictEqual((await rows()).account?.status, "connected");
  }, { paired: false }));

test("a message that comes as its chat is deleted lands", () =>
  stream(async (post, rows, { id, sql }) => {
    await post(batch({ messages: [text("m1")] }));

    await sql`begin`;
    await sql`delete from messages where organization_id = ${id}`;
    await sql`delete from conversations where organization_id = ${id}`;
    const posted = post(batch({ messages: [text("m2")] }));
    await new Promise((done) => setTimeout(done, 500)); // it waits for this
    await sql`commit`;

    deepStrictEqual(await posted, 200);
    deepStrictEqual(Object.keys((await rows()).messages), ["m2"]);
  }));

test("a line the database refuses is passed, alone", () =>
  stream(async (post, rows) => {
    // no text in Postgres holds a NUL, and Storage keeps a file's name there
    const nul = "\u0000";
    const named = picture("m3");
    ((named.content as Row).file as Row).name = nul;
    files = { m3: bytes("a menu") };

    deepStrictEqual(
      await post(batch({
        contacts: [
          { address: ANA, extra: { name: "Ana" } },
          { address: "5550102", extra: { name: nul } },
        ],
        messages: [text("m1"), text("m2", nul), named, text("m4")],
        rooms: [{ address: ANA, name: nul }],
        edits: [
          {
            original_message_id: "m1",
            conversation_address: ANA,
            text: nul,
            timestamp: AT,
          },
          { original_message_id: "m4", text: "Hi there", timestamp: AT },
        ],
      })),
      200,
    );

    const { contacts, messages } = await rows();
    deepStrictEqual(contacts, [{ address: ANA, extra: { name: "Ana" } }]);
    deepStrictEqual(Object.keys(messages).sort(), ["m1", "m4"]);
    deepStrictEqual(messages.m1.content.text, "Hi");
    deepStrictEqual(messages.m4.content.text, "Hi there");
  }));

test("what cannot be used is taken", () =>
  stream(async (post, rows) => {
    deepStrictEqual(
      await post(
        batch({ messages: [text("m1")] }), // of no account here
        word("a_word_of_tomorrow"),
        { type: "a_type_of_tomorrow", body: {} },
      ),
      200,
    );
    deepStrictEqual((await rows()).messages, {});
  }, { paired: false }));

test("a pairing waits for the account's deletion to end", () =>
  stream(async (post, rows, { id }) => {
    await post(batch({ messages: [text("m1")] }));
    const client = createUnsecureClient();
    await client
      .from("organizations_addresses")
      .update({ status: "disconnected", deleted_at: AT })
      .eq("organization_id", id)
      .throwOnError();
    deepStrictEqual(await post(paired()), 500);

    for (const table of ["messages", "conversations", "contacts_addresses"]) {
      await client
        .from(table as "messages")
        .delete()
        .eq("organization_id", id)
        .throwOnError();
    }
    deepStrictEqual(await post(paired()), 200);
    deepStrictEqual((await rows()).account?.status, "connected");
  }));

test("a profile's picture is fetched when WhatsApp says it is another", () =>
  stream(async (post, rows) => {
    const profile = (picture_id: string, picture: string) => ({
      about: "Out for lunch",
      picture_id,
      picture,
    });
    const say = (picture_id: string, id: string) => {
      const extra = { profile: profile(picture_id, id && `media/${id}`) };
      return post(
        batch({ contacts: [{ address: ANA, extra }] }),
        word("profile", extra),
      );
    };
    const pictures = async () => {
      const { account, contacts } = await rows();
      return [contacts[0], account!].map(({ extra }) =>
        ((extra as Row).profile as Row).picture as string
      );
    };
    files = {
      p1: bytes("a face"),
      p2: bytes("a face"),
      p3: bytes("a hat"),
      p4: answers(404, "gone"),
    };

    deepStrictEqual(await say("1", "p1"), 200);
    const [first, own] = await pictures();
    deepStrictEqual([first.includes("/pictures/"), own], [true, first]);

    // the same picture, handed over again or not
    asked = [];
    await say("1", "p2");
    await say("1", "");
    deepStrictEqual([asked, await pictures()], [[], [first, first]]);

    await say("2", "p3");
    const [second] = await pictures();
    deepStrictEqual([asked, second === first], [["p3", "p3"], false]);

    // one that is gone does not leave the picture before it
    await say("3", "p4");
    deepStrictEqual(await pictures(), ["", ""]);
  }));
