// What a Telegram session's stream leaves, where it says a thing its own way: a
// text's formatting, how far a chat is read, a delete with no chat, an edit that
// brings another file. What both services say alike is in stream_test.ts.
//
// It runs the function on a real database and storage, as index_test.ts does,
// and is skipped without them.
import { deepStrictEqual } from "node:assert/strict";
import { createUnsecureClient, type Json } from "../_shared/supabase.ts";

type Row = Record<string, Json>;

const TOKEN = "a-token-of-the-tests";

/** The files the bridge has, by id. */
let files: Record<string, () => Response> = {};

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads. */
async function webhook() {
  if (handler) return handler;

  const serve = Deno.serve;
  const bridge = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const id = new URL(request.url).pathname.split("/media/")[1];
      return files[id]();
    },
  );
  bridge.unref();
  Deno.env.set("TELEGRAM_URL", `http://127.0.0.1:${bridge.addr.port}`);
  Deno.env.set("TELEGRAM_TOKEN", TOKEN);

  Deno.serve = ((given: typeof handler) => {
    handler = given;
  }) as unknown as typeof Deno.serve;
  await import("./index.ts");
  Deno.serve = serve;

  return handler;
}

type Message = {
  sender_address: string | null;
  conversation_address: string;
  content: Row;
  status: Row;
};

/** An organization with a Telegram account, and what `run` does with its
 * stream. */
async function telegram(
  run: (account: {
    client: ReturnType<typeof createUnsecureClient>;
    organization_id: string;
    /** The account's user id. */
    me: string;
    /** Posts a batch, which must be taken. */
    post: (body: Row) => Promise<void>;
    /** The messages stored, by external id. */
    messages: () => Promise<Record<string, Message>>;
    contacts: () => Promise<Record<string, Row>>;
  }) => Promise<void>,
) {
  const client = createUnsecureClient();
  const me = `7${Math.floor(1e8 + Math.random() * 9e8)}`;
  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Telegram" })
    .select("id")
    .single()
    .throwOnError();

  try {
    await client
      .from("organizations_addresses")
      .insert({ organization_id, service: "telegram", address: me })
      .throwOnError();
    const take = await webhook();

    await run({
      client,
      organization_id,
      me,
      post: async (body) => {
        const session = `${me}@${organization_id}`;
        const response = await take(
          new Request(`http://localhost/telegram-webhook/${organization_id}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${TOKEN}` },
            body: JSON.stringify({
              session,
              items: [{
                cursor: "0",
                type: "batch",
                body: { session, organization_address: me, ...body },
              }],
              cursor: "1",
              filter_revision: null,
            }),
          }),
        );
        await response.body?.cancel();
        deepStrictEqual(response.status, 200);
      },
      messages: async () => {
        const { data } = await client
          .from("messages")
          .select(
            "external_id, sender_address, conversation_address, content, status",
          )
          .eq("organization_id", organization_id)
          .throwOnError();
        return Object.fromEntries(
          data.map(({ external_id, ...message }) => [
            external_id,
            message as unknown as Message,
          ]),
        );
      },
      contacts: async () => {
        const { data } = await client
          .from("contacts_addresses")
          .select("address, extra")
          .eq("organization_id", organization_id)
          .throwOnError();
        return Object.fromEntries(
          data.map(({ address, extra }) => [address, extra as Row]),
        );
      },
    });
  } finally {
    // An organization with a connected account is not deleted.
    await client
      .from("organizations_addresses")
      .update({ status: "disconnected" })
      .eq("organization_id", organization_id)
      .throwOnError();
    await client.from("organizations").delete().eq("id", organization_id)
      .throwOnError();
  }
}

function test(name: string, run: () => Promise<void>) {
  Deno.test({
    name,
    ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted" ||
      !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    // the client and the bridge keep their connections open
    sanitizeResources: false,
    sanitizeOps: false,
    fn: run,
  });
}

const ANA = "777000111";
const GROUP = "-4123456789";
const CHANNEL = "-1001234567890";

const at = (minute: number) =>
  `2026-01-05T10:${String(minute).padStart(2, "0")}:00Z`;

const text = (
  external_id: string,
  sender_address: string | undefined,
  more: Row = {},
): Row => ({
  external_id,
  conversation_address: ANA,
  ...(sender_address && { sender_address }),
  content: { version: "1", type: "text", kind: "text", text: "Hi" },
  timestamp: at(0),
  ...more,
});

test("what a poll adds up to is nobody's message", () =>
  telegram(async ({ post, messages }) => {
    await post({ messages: [text("tally", undefined)] });
    deepStrictEqual(await messages(), {});
  }));

test("a pairing's history is stored as past, once", () =>
  telegram(async ({ me, post, messages }) => {
    const past = text("asked", ANA, { status: { read: at(0) } });
    const history = {
      history: true,
      request: "a1b2c3d4e5f60718",
      messages: [
        past,
        text("answered", undefined, { status: { read: at(1) } }),
        text("file", ANA, {
          content: {
            version: "1",
            type: "data",
            kind: "media_placeholder",
            data: {},
            text: "Our menu",
            file: { mime_type: "application/pdf", size: 6, name: "menu.pdf" },
          },
          status: { read: at(2), errors: ["media not imported"] },
        }),
      ],
    };
    // heard live, as the chat's history was on its way
    const live = text("live", ANA, { timestamp: at(3) });
    await post({ messages: [live] });
    await post(history);
    const once = await messages();
    await post(history);
    await post({ ...history, messages: [{ ...live, status: past.status }] });

    const { live: heard, ...imported } = await messages();
    const { live: _live, ...before } = once;
    deepStrictEqual(imported, before);
    deepStrictEqual(
      Object.fromEntries(
        Object.entries(imported).map(([id, { sender_address, status }]) => [
          id,
          [sender_address ?? me, status],
        ]),
      ),
      {
        asked: [ANA, { read: at(0) }],
        answered: [me, { read: at(1) }],
        file: [ANA, { read: at(2), errors: ["media not imported"] }],
      },
    );
    // what wakes the agent is the live one alone, and it still does
    deepStrictEqual("pending" in heard.status, true);
  }));

test("a text is stored with its formatting written in it", () =>
  telegram(async ({ post, messages }) => {
    await post({
      messages: [text("m1", ANA, {
        content: {
          version: "1",
          type: "text",
          kind: "text",
          text: "Ask @bob now",
          entities: [{ type: "bold", offset: 9, length: 3 }],
          mentions: [{ address: "888000222", name: "@bob" }],
          rich: { blocks: [] },
          quote: {
            text: "At five",
            entities: [{ type: "italic", offset: 3, length: 4 }],
          },
        },
      })],
    });
    deepStrictEqual((await messages()).m1.content, {
      version: "1",
      type: "text",
      kind: "text",
      text: "Ask @bob **now**",
      mentions: [{ address: "888000222", name: "bob" }],
      quote: { text: "At _five_" },
    });

    await post({
      edits: [{
        original_message_id: "m1",
        conversation_address: ANA,
        sender_address: ANA,
        text: "Never mind",
        entities: [{ type: "strike", offset: 0, length: 5 }],
        timestamp: at(1),
      }],
    });
    const { content, status } = (await messages()).m1;
    deepStrictEqual(content, {
      version: "1",
      type: "text",
      kind: "text",
      text: "~~Never~~ mind",
      quote: { text: "At _five_" },
    });
    deepStrictEqual(status.edited, at(1));
  }));

test("a person comes with their @username and number, a chat with its kind", () =>
  telegram(async ({ client, organization_id, post, contacts }) => {
    await post({
      messages: [
        text("direct", ANA, {
          sender_name: "Ana",
          sender_username: "ana",
          sender_phone: "5491155551234",
          sender_saved: true,
        }),
        text("group", ANA, { conversation_address: GROUP }),
        text("channel", CHANNEL, { conversation_address: CHANNEL }),
      ],
      contacts: [{
        address: "888000222",
        extra: { name: "Bob", username: "bob", saved: true },
      }],
    });

    deepStrictEqual(await contacts(), {
      [ANA]: { name: "Ana", username: "ana", phone_number: "5491155551234" },
      "888000222": { name: "Bob", username: "bob" },
    });

    const { data } = await client
      .from("conversations")
      .select("address, type")
      .eq("organization_id", organization_id)
      .throwOnError();
    deepStrictEqual(
      Object.fromEntries(data.map(({ address, type }) => [address, type])),
      { [ANA]: "direct", [GROUP]: "group", [CHANNEL]: "group" },
    );
  }));

test("a read mark speaks for what came before it, of the other side", () =>
  telegram(async ({ me, post, messages }) => {
    const sent = (minute: number) => ({
      timestamp: at(minute),
      status: { sent: at(minute) },
    });
    await post({
      messages: [
        text("own1", undefined, sent(1)),
        text("own2", undefined, sent(2)),
        text("own3", undefined, sent(3)),
        text("ana1", ANA, { timestamp: at(1) }),
        text("ana2", ANA, { timestamp: at(4) }),
        text("elsewhere", undefined, {
          conversation_address: GROUP,
          ...sent(1),
        }),
      ],
    });
    const mark = { conversation_address: ANA, up_to: true };
    await post({
      statuses: [
        { ...mark, external_id: "own2", status: { read: at(5) }, by: ANA },
        { ...mark, external_id: "ana1", status: { read: at(6) }, by: me },
        // of a message not stored, it is no row
        { ...mark, external_id: "gone", status: { read: at(0) }, by: ANA },
      ],
    });

    const stored = await messages();
    deepStrictEqual(
      Object.fromEntries(
        Object.entries(stored).map(([id, { status }]) => [id, status.read]),
      ),
      {
        own1: at(5),
        own2: at(5),
        own3: undefined,
        ana1: { [me]: at(6) },
        ana2: undefined,
        elsewhere: undefined,
      },
    );
  }));

test("a delete with no chat finds its message, and is no row without it", () =>
  telegram(async ({ me, post, messages }) => {
    const id = (chat: string, number: number) => `tgd.${me}.${chat}.${number}`;
    await post({
      messages: [
        text(id(ANA, 7), ANA),
        // a channel numbers its own, so its 7 is another message
        text(id(CHANNEL, 7), ANA, { conversation_address: CHANNEL }),
        text(id(ANA, 17), ANA),
      ],
    });
    await post({
      revokes: [
        {
          original_message_id: id("", 7),
          conversation_address: null,
          timestamp: at(1),
        },
        {
          original_message_id: id("", 8),
          conversation_address: null,
          timestamp: at(1),
        },
        // the chat is said, and not who wrote it
        {
          original_message_id: id(ANA, 9),
          conversation_address: ANA,
          timestamp: at(1),
        },
      ],
    });

    const stored = await messages();
    deepStrictEqual(
      Object.fromEntries(
        Object.entries(stored).map(([id, { status }]) => [id, status.deleted]),
      ),
      {
        [id(ANA, 7)]: at(1),
        [id(CHANNEL, 7)]: undefined,
        [id(ANA, 17)]: undefined,
      },
    );
  }));

test("an edit that brings another file replaces it whole", () =>
  telegram(async ({ post, messages }) => {
    const file = (body: string, type: string) => () =>
      new Response(body, { headers: { "Content-Type": type } });
    files = {
      menu: file("a menu", "image/jpeg"),
      tour: file("a tour", "video/mp4"),
      gone: () => Response.json({ code: "gone" }, { status: 404 }),
    };

    await post({
      messages: ["m1", "m2"].map((external_id) =>
        text(external_id, ANA, {
          content: {
            version: "1",
            type: "file",
            kind: "image",
            text: "Our menu",
            file: { uri: "media/menu", mime_type: "image/jpeg", name: "a.jpg" },
          },
        })
      ),
    });
    const before = await messages();

    const edit = (original_message_id: string, id: string): Row => ({
      original_message_id,
      conversation_address: ANA,
      sender_address: ANA,
      text: "Our place",
      file: { uri: `media/${id}`, mime_type: "video/mp4", size: 6 },
      timestamp: at(1),
    });
    await post({ edits: [edit("m1", "tour"), edit("m2", "gone")] });

    const { m1, m2 } = await messages();
    const { uri, ...rest } = m1.content.file as Row;
    deepStrictEqual([m1.content.kind, m1.content.text, rest], [
      "video",
      "Our place",
      { mime_type: "video/mp4", size: 6 },
    ]);
    deepStrictEqual((uri as string).startsWith("internal://media/"), true);
    deepStrictEqual(uri === (before.m1.content.file as Row).uri, false);

    // one the bridge no longer has says so, and the stored one stays
    deepStrictEqual(
      [m2.content, m2.status.errors],
      [
        { ...before.m2.content, text: "Our place" },
        ["The bridge no longer has the file"],
      ],
    );
  }));

test("a stored file outlasts its place in a pairing's history", () =>
  telegram(async ({ post, messages }) => {
    files = {
      menu: () =>
        new Response("a menu", { headers: { "Content-Type": "image/jpeg" } }),
    };
    const photo = (external_id: string, file: Row, more: Row = {}) =>
      text(external_id, ANA, {
        content: {
          version: "1",
          type: "file",
          kind: "image",
          text: "Our menu",
          file: { mime_type: "image/jpeg", ...file },
        },
        ...more,
      });
    const past = (external_id: string, caption: string, more: Row = {}) =>
      text(external_id, ANA, {
        content: {
          version: "1",
          type: "data",
          kind: "media_placeholder",
          data: {},
          text: caption,
          file: { mime_type: "image/jpeg", size: 6 },
        },
        status: { read: at(1), errors: ["media not imported"] },
        ...more,
      });

    await post({
      messages: [
        photo("same", { uri: "media/menu" }),
        photo("edited", { uri: "media/menu" }),
        text("text", ANA),
      ],
    });
    const before = await messages();
    // the caption of one was edited while the account was disconnected, and a
    // text was given a photo
    await post({
      history: true,
      messages: [
        past("same", "Our menu"),
        past("edited", "Our new menu", { edited_at: at(2) }),
        past("text", "Hi, see this", { edited_at: at(2) }),
      ],
    });

    const { same, edited, text: given } = await messages();
    deepStrictEqual(same.content, before.same.content);
    deepStrictEqual(edited.content, {
      ...before.edited.content,
      text: "Our new menu",
    });
    deepStrictEqual(
      given.content,
      past("text", "Hi, see this").content as Row,
    );
  }));

test("what a session reads back as it starts can come live, too", () =>
  telegram(async ({ me, post, messages }) => {
    files = {
      menu: () =>
        new Response("a menu", { headers: { "Content-Type": "image/jpeg" } }),
    };
    const content: Row = {
      version: "1",
      type: "file",
      kind: "image",
      text: "Our menu",
      file: { mime_type: "image/jpeg", uri: "media/menu" },
    };
    await post({
      history: true,
      request: "b1b2c3d4e5f60718",
      messages: [
        text("asked", ANA, { status: { read: at(0) } }),
        text("photo", ANA, {
          content: {
            version: "1",
            type: "data",
            kind: "media_placeholder",
            data: {},
            text: "Our menu",
            file: { mime_type: "image/jpeg", size: 6 },
          },
          status: { read: at(1), errors: ["media not imported"] },
        }),
      ],
    });
    const live = {
      messages: [text("asked", ANA), text("photo", ANA, { content })],
    };
    await post(live);

    const heard = await messages();
    const { asked, photo } = heard;
    // unread, and what wakes the agent
    deepStrictEqual(Object.keys(asked.status), ["pending"]);
    deepStrictEqual(Object.keys(photo.status), ["pending"]);
    deepStrictEqual(photo.content.kind, "image");
    deepStrictEqual(
      String((photo.content.file as Row).uri).startsWith("internal://"),
      true,
    );

    // read, and posted again: it was heard once
    await post({
      statuses: [{
        external_id: "photo",
        conversation_address: ANA,
        status: { read: at(5) },
        up_to: true,
        by: me,
      }],
    });
    await post(live);
    const { photo: again } = await messages();
    deepStrictEqual(again, {
      ...photo,
      status: { ...photo.status, read: { [me]: at(5) } },
    });
  }));

test("who the account wrote to by a number or a @handle is one contact", () =>
  telegram(
    async ({ client, organization_id, me, post, messages, contacts }) => {
      const account = {
        organization_id,
        organization_address: me,
        service: "telegram" as const,
      };
      await client
        .from("contacts_addresses")
        .insert([
          { ...account, address: "+5491155551234", extra: { user_id: ANA } },
          // the account wrote to its own number, too
          { ...account, address: "+5491155550000", extra: { user_id: me } },
        ])
        .throwOnError();

      await post({
        messages: [
          text("m1", ANA, { sender_name: "Ana" }),
          text("own", me, { status: { sent: at(0) } }),
        ],
      });

      const { m1, own } = await messages();
      deepStrictEqual([m1.sender_address, m1.conversation_address], [
        "+5491155551234",
        "+5491155551234",
      ]);
      // what the account wrote is still told by its id
      deepStrictEqual(own.conversation_address, "+5491155551234");
      deepStrictEqual(own.sender_address ?? me, me);
      deepStrictEqual(await contacts(), {
        "+5491155551234": { user_id: ANA, name: "Ana" },
        "+5491155550000": { user_id: me },
      });
    },
  ));
