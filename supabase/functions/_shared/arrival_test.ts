// When a contact's message wakes the agent, on each channel, in the orders its
// webhooks can come: as it arrives, once, though what was said of it came first
// and made its row (set_message_arrival).
//
// It runs the webhooks on a real database, whose triggers do the waking, as
// generic-webhook's tests do, and is skipped without one:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     SUPABASE_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
//     deno test --allow-env --allow-net _shared/arrival_test.ts
import { deepStrictEqual, ok } from "node:assert/strict";
import { createHmac } from "node:crypto";
import postgres from "postgres";
import { createUnsecureClient, type Json } from "./supabase.ts";

type Handler = (request: Request) => Promise<Response>;

const SECRET = "a-secret-of-the-tests";

const ANA = "5550101";
const AT = Date.parse("2026-01-05T10:00:00Z");
const LATER = AT + 5 * 60 * 1000;
const iso = (at: number) => new Date(at).toISOString();

const WRITTEN = "Our menu";
const EDITED = "Our new menu";

/** What a channel can say of a message: that it came (`message`, `picture`),
 * and what became of it; that it was said long ago (`history`, and its `asset`
 * when the file comes apart); or, of one the account wrote on its phone
 * (`reply`), that it reached the contact (`delivered`), or that it was long ago
 * (`replied`). */
type Word =
  | "message"
  | "picture"
  | "read"
  | "edit"
  | "deleted"
  | "history"
  | "asset"
  | "reply"
  | "delivered"
  | "replied";

type Account = { organization_id: string; address: string };

type Channel = {
  service: "whatsapp-web" | "whatsapp" | "instagram" | "tiktok";
  webhook: keyof typeof WEBHOOKS;
  /** Each word, as it says it of the message `id`. The rest it has no way to
   * say, or not before the message. */
  says: Partial<Record<Word, (id: string, account: Account) => Json>>;
  /** The post that says it: its body, and what else it takes. */
  post: (
    said: Json,
    account: Account,
  ) => { body: Json; path?: string; headers?: (body: string) => HeadersInit };
};

const WEBHOOKS = {
  "generic-webhook": () => import("../generic-webhook/index.ts"),
  "whatsapp-webhook": () => import("../whatsapp-webhook/index.ts"),
  "instagram-webhook": () => import("../instagram-webhook/index.ts"),
  "tiktok-webhook": () => import("../tiktok-webhook/index.ts"),
};

const hmac = (words: string) =>
  createHmac("sha256", SECRET).update(words).digest("hex");

const bearer = () => ({ Authorization: `Bearer ${SECRET}` });
const byMeta = (body: string) => ({
  "X-Hub-Signature-256": `sha256=${hmac(body)}`,
});
const byTikTok = (body: string) => {
  const t = Math.floor(Date.now() / 1000);
  return { "TikTok-Signature": `t=${t},s=${hmac(`${t}.${body}`)}` };
};

const text = (words: string) => ({
  version: "1",
  type: "text",
  kind: "text",
  text: words,
});

/** The bridge's, which says the most: the same batch on both contracts. */
const bridge: Channel["says"] = {
  message: (id) => ({ messages: [{ ...line(id), sender_address: ANA }] }),
  picture: (id) => ({
    messages: [{
      ...line(id),
      sender_address: ANA,
      content: {
        version: "1",
        type: "file",
        kind: "image",
        text: WRITTEN,
        file: { uri: "https://files.test/menu.jpg", mime_type: "image/jpeg" },
      },
    }],
  }),
  // the account read it on its phone
  read: (id) => ({
    statuses: [{
      external_id: id,
      conversation_address: ANA,
      status: { read: iso(LATER) },
    }],
  }),
  edit: (id) => ({
    edits: [{
      original_message_id: id,
      conversation_address: ANA,
      sender_address: ANA,
      text: EDITED,
      timestamp: iso(LATER),
    }],
  }),
  deleted: (id) => ({
    revokes: [{
      original_message_id: id,
      conversation_address: ANA,
      sender_address: ANA,
      timestamp: iso(LATER),
    }],
  }),
  history: (id) => ({
    messages: [{
      ...line(id),
      sender_address: ANA,
      status: { read: iso(LATER) },
    }],
  }),
  reply: (id) => ({ messages: [{ ...line(id), status: { sent: iso(AT) } }] }),
  delivered: (id) => ({
    statuses: [{
      external_id: id,
      conversation_address: ANA,
      status: { delivered: iso(LATER) },
    }],
  }),
};

function line(external_id: string) {
  return {
    external_id,
    conversation_address: ANA,
    content: text(WRITTEN),
    timestamp: iso(AT),
  };
}

const seconds = (at: number) => `${at / 1000}`;

/** Meta's WhatsApp: a message of the contact's, in the change it comes in. */
const fromAna = (
  id: string,
  said: Record<string, Json>,
  field = "messages",
) => ({
  field,
  value: {
    contacts: [{ wa_id: ANA, profile: { name: "Ana" } }],
    messages: [{ from: ANA, id, timestamp: seconds(AT), ...said }],
  },
});

/** Meta's WhatsApp: a message of the chat's past, by whoever is said. */
const past = (id: string, by: { from?: string; from_user_id?: string }) => ({
  field: "history",
  value: {
    history: [{
      metadata: { phase: 0, chunk_order: 1, progress: 100 },
      threads: [{
        id: ANA,
        context: { wa_id: ANA, user_id: "US.ana" },
        messages: [{
          ...by,
          id,
          timestamp: seconds(AT),
          type: "text",
          text: { body: WRITTEN },
          history_context: { status: "READ" },
        }],
      }],
    }],
  },
});

const menu = {
  type: "image",
  image: { id: "a-file", mime_type: "image/jpeg", caption: WRITTEN },
};

/** Instagram: an event of the contact's chat. */
const event = (
  { address }: Account,
  said: Record<string, Json>,
  from: "ana" | "account" = "ana",
) => ({
  sender: { id: from === "ana" ? ANA : address },
  recipient: { id: from === "ana" ? address : ANA },
  timestamp: AT,
  ...said,
});

/** TikTok: an event of the contact's chat, sent or received. */
const direct = (id: string, name: string, said?: Record<string, Json>) => {
  const [ana, account] = [
    { id: ANA, role: "personal_account" },
    { id: "the-account", role: "business_account" },
  ];
  const received = name === "im_receive_msg";

  return {
    event: name,
    create_time: AT / 1000,
    content: JSON.stringify({
      conversation_id: "a-chat",
      message_id: id,
      type: "text",
      text: { body: WRITTEN },
      timestamp: AT,
      from_user: received ? ana : account,
      to_user: received ? account : ana,
      ...said,
    }),
  };
};

const CHANNELS: Record<string, Channel> = {
  "the bridge, contract 1": {
    service: "whatsapp-web",
    webhook: "generic-webhook",
    says: bridge,
    post: (said, { address }) => ({
      path: "whatsapp-web-webhook",
      body: { organization_address: address, ...said as object },
      headers: bearer,
    }),
  },
  "the bridge, contract 2": {
    service: "whatsapp-web",
    webhook: "generic-webhook",
    says: bridge,
    post: (said, { organization_id, address }) => {
      const session = `${address}@${organization_id}`;
      const body = {
        session,
        organization_address: address,
        ...said as object,
      };
      return {
        path: `whatsapp-web-webhook/${organization_id}`,
        body: {
          session,
          items: [{ cursor: "0", type: "batch", body }],
          cursor: "1",
          filter_revision: null,
        },
        headers: bearer,
      };
    },
  },
  "Meta's WhatsApp": {
    service: "whatsapp",
    webhook: "whatsapp-webhook",
    says: {
      message: (id) => fromAna(id, { type: "text", text: { body: WRITTEN } }),
      picture: (id) => fromAna(id, menu),
      asset: (id) => fromAna(id, menu, "history"),
      edit: (id) =>
        fromAna(`${id}-edit`, {
          type: "edit",
          timestamp: seconds(LATER),
          edit: {
            original_message_id: id,
            message: { type: "text", text: { body: EDITED } },
          },
        }),
      deleted: (id) =>
        fromAna(`${id}-revoke`, {
          type: "revoke",
          timestamp: seconds(LATER),
          revoke: { original_message_id: id },
        }),
      history: (id) => past(id, { from: ANA, from_user_id: "US.ana" }),
      replied: (id, { address }) => past(id, { from: address }),
      reply: (id, { address }) => ({
        field: "smb_message_echoes",
        value: {
          message_echoes: [{
            from: address,
            to: ANA,
            id,
            timestamp: seconds(AT),
            type: "text",
            text: { body: WRITTEN },
          }],
        },
      }),
      delivered: (id) => ({
        field: "messages",
        value: {
          statuses: [{
            id,
            status: "delivered",
            timestamp: seconds(LATER),
            recipient_id: ANA,
          }],
        },
      }),
    },
    post: (said, { address }) => {
      const { field, value } = said as { field: string; value: object };
      const metadata = {
        display_phone_number: address,
        phone_number_id: address,
      };
      return {
        body: {
          object: "whatsapp_business_account",
          entry: [{
            id: "a-business",
            changes: [{
              field,
              value: { messaging_product: "whatsapp", metadata, ...value },
            }],
          }],
        },
        headers: byMeta,
      };
    },
  },
  Instagram: {
    service: "instagram",
    webhook: "instagram-webhook",
    says: {
      message: (mid, account) =>
        event(account, { message: { mid, text: WRITTEN } }),
      edit: (mid, account) =>
        event(account, {
          timestamp: LATER,
          message_edit: { mid, text: EDITED, num_edit: 1 },
        }),
      deleted: (mid, account) =>
        event(account, {
          timestamp: LATER,
          message: { mid, is_deleted: true },
        }),
      reply: (mid, account) =>
        event(
          account,
          { message: { mid, text: WRITTEN, is_echo: true } },
          "account",
        ),
      delivered: (mid, account) => event(account, { read: { mid } }),
    },
    post: (said, { address }) => ({
      body: {
        object: "instagram",
        entry: [{ id: address, time: AT, messaging: [said] }],
      },
      headers: byMeta,
    }),
  },
  TikTok: {
    service: "tiktok",
    webhook: "tiktok-webhook",
    says: {
      message: (id) => direct(id, "im_receive_msg"),
      reply: (id) => direct(id, "im_send_msg"),
      delivered: (id) =>
        direct(id, "im_send_msg", { message_tag: { source: "API" } }),
    },
    post: (said, { address }) => ({
      body: { user_openid: address, ...said as object },
      headers: byTikTok,
    }),
  },
};

const handlers = new Map<string, Handler>();

/** A webhook's handler, which it gives to Deno.serve as it loads. */
async function handlerOf(webhook: keyof typeof WEBHOOKS): Promise<Handler> {
  if (!handlers.has(webhook)) {
    const serve = Deno.serve;
    Deno.serve = ((given: Handler) => {
      handlers.set(webhook, given);
    }) as unknown as typeof Deno.serve;
    await WEBHOOKS[webhook]();
    Deno.serve = serve;
  }
  return handlers.get(webhook)!;
}

/** Runs with the services' own APIs answered here: a file is had from Meta, and
 * nothing else is. */
async function offline<T>(run: () => Promise<T>): Promise<T> {
  const { fetch } = globalThis;
  const own = new URL(Deno.env.get("SUPABASE_URL")!).host;

  const answer = ({ host, pathname }: URL) => {
    if (host === "files.test") {
      return new Response("menu", {
        headers: { "Content-Type": "image/jpeg" },
      });
    }
    if (pathname.endsWith("/a-file")) {
      const url = "https://files.test/menu.jpg";
      return Response.json({ url, mime_type: "image/jpeg", file_size: 4 });
    }
    const error = { message: "No such thing" };
    return Response.json({ error }, { status: 400 });
  };

  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.host === own ? fetch(input, init) : Promise.resolve(answer(url));
  };

  try {
    return await run();
  } finally {
    globalThis.fetch = fetch;
  }
}

const AGENT = "handle_incoming_message_to_agent";
const MEDIA = "handle_message_to_media_preprocessor";

type Client = ReturnType<typeof createUnsecureClient>;

/** An account made for the run, and how often each function was called for it. */
async function withAccount<T>(
  service: Channel["service"] | "slack",
  run: (
    client: Client,
    account: Account,
    calls: () => Promise<{ agent: number; media: number; queued: number }>,
  ) => Promise<T>,
): Promise<T> {
  const client = createUnsecureClient();
  const address = `5550${Math.floor(Math.random() * 1e8)}`;

  // Where the triggers note each function they call: no API has it.
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1 });
  const [{ last }] = await sql`
    select coalesce(max(id), 0) as last from supabase_functions.hooks`;

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Arrivals" })
    .select("id")
    .single()
    .throwOnError();

  try {
    await client
      .from("organizations_addresses")
      .insert({ organization_id, service, address })
      .throwOnError();

    return await run(client, { organization_id, address }, async () => {
      const [{ agent, media }] = await sql`
        select
          count(*) filter (where starts_with(hook_name, ${AGENT}))::int as agent,
          count(*) filter (where starts_with(hook_name, ${MEDIA}))::int as media
        from supabase_functions.hooks where id > ${last}`;
      const [{ queued }] = await sql`
        select count(*)::int as queued from public.dispatch_queue
        where organization_id = ${organization_id}`;
      return { agent, media, queued };
    });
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

/** What the words leave when the channel says them in turn, of the message m1
 * unless they name another. */
function after(channel: Channel, ...words: (Word | [Word, string])[]) {
  return offline(() =>
    withAccount(channel.service, async (client, account, calls) => {
      const handler = await handlerOf(channel.webhook);

      for (const said of words) {
        const [word, id = "m1"] = [said].flat() as [Word, string?];
        const { path = channel.webhook, body, headers } = channel.post(
          channel.says[word]!(id, account),
          account,
        );
        const json = JSON.stringify(body);
        const response = await handler(
          new Request(`http://localhost/${path}`, {
            method: "POST",
            headers: headers?.(json),
            body: json,
          }),
        );
        await response.body?.cancel();
        deepStrictEqual(response.status, 200, word);
      }

      const { data: messages } = await client
        .from("messages")
        .select("external_id, sender_address, content, status")
        .eq("organization_id", account.organization_id)
        .order("created_at")
        .throwOnError();
      const m1 = messages.find((row) => row.external_id === "m1")!;

      return {
        calls: await calls(),
        by: m1.sender_address,
        text: (m1.content as { text?: string }).text,
        armed: !!(m1.status as { pending?: string }).pending,
        arrived: messages.map((row) => row.external_id),
      };
    })
  );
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
      for (
        const name of [
          "WHATSAPP_WEB_TOKEN",
          "META_APP_SECRET",
          "INSTAGRAM_APP_SECRET",
          "TIKTOK_APP_SECRET",
          "META_APP_ID",
          "INSTAGRAM_APP_ID",
          "TIKTOK_APP_ID",
        ]
      ) {
        Deno.env.set(name, SECRET);
      }
      return run();
    },
  });
}

for (const [name, channel] of Object.entries(CHANNELS)) {
  /** Those of the lists that the channel has every word of. */
  const said = (...lists: Word[][]) =>
    lists.filter((words) => words.every((word) => channel.says[word]));

  test(`${name}: a message wakes the agent once, as it comes`, async () => {
    for (
      const before of said([], ["read"], ["edit"], ["read", "edit"], [
        "edit",
        "read",
      ])
    ) {
      for (const [message] of said(["message"], ["picture"])) {
        const order = [...before, message].join(", ");
        const came = await after(channel, ...before, message);

        // the agent reads the edited text, whenever the edit came
        deepStrictEqual(came, {
          calls: { agent: 1, media: message === "picture" ? 1 : 0, queued: 0 },
          by: ANA,
          text: before.includes("edit") ? EDITED : WRITTEN,
          armed: true,
          arrived: ["m1"],
        }, order);

        deepStrictEqual(
          await after(channel, ...before, message, message),
          came,
          `${order}, and again`,
        );

        for (
          const [then] of said(["read"], ["edit"], ["deleted"], ["history"], [
            "asset",
          ])
        ) {
          const { calls } = await after(
            channel,
            ...before,
            message,
            then,
            message,
          );
          deepStrictEqual(calls, came.calls, `${order}, ${then}, and again`);
        }
      }
    }
  });

  test(`${name}: nothing else wakes it`, async () => {
    for (
      const words of said(
        ["read"],
        ["edit"],
        ["deleted"],
        // the account's own, from its phone
        ["reply"],
        ["delivered", "reply"],
        ["reply", "delivered"],
        // and one it wrote to itself, which Instagram gives back as a contact's
        ["reply", "message"],
        // what was stored without waking it stays so, whatever is said of it
        ["history"],
        ["asset"],
        ["read", "history"],
        ["edit", "history"],
        ["history", "read"],
        ["history", "edit"],
        ["history", "deleted"],
        // gone before it came
        ["deleted", "message"],
        ["deleted", "picture"],
        ["deleted", "message", "message"],
      )
    ) {
      const { calls, armed } = await after(channel, ...words);

      deepStrictEqual(
        { calls, armed },
        { calls: { agent: 0, media: 0, queued: 0 }, armed: false },
        words.join(", "),
      );
    }
  });

  test(`${name}: what the account wrote is its own, and is not sent`, async () => {
    for (
      const words of said(
        ["reply"],
        ["replied"],
        ["delivered", "replied"],
        // recent enough to come both ways
        ["reply", "replied"],
        ["replied", "reply"],
      )
    ) {
      const { by, calls, armed } = await after(channel, ...words);

      deepStrictEqual(
        { by, calls, armed },
        {
          by: null,
          calls: { agent: 0, media: 0, queued: 0 },
          armed: false,
        },
        words.join(", "),
      );
    }
  });

  // The agent answers the newest, and API clients poll from their last.
  test(`${name}: a message is as new as when it came`, async () => {
    for (const [first] of said(["read"], ["edit"], ["message"])) {
      const { arrived } = await after(
        channel,
        first,
        ["message", "m2"],
        "message",
      );

      deepStrictEqual(
        arrived,
        first === "message" ? ["m1", "m2"] : ["m2", "m1"],
        first,
      );
    }
  });
}

const file = {
  version: "1",
  type: "file",
  kind: "image",
  file: { uri: "https://files.test/menu.jpg", mime_type: "image/jpeg" },
};

test("a send armed again goes out again, and its file is not preprocessed again", () =>
  withAccount("whatsapp", async (client, account, calls) => {
    const { data: { id } } = await client
      .from("messages")
      .insert({
        organization_id: account.organization_id,
        service: "whatsapp",
        organization_address: account.address,
        conversation_address: ANA,
        content: file as never,
        // far ahead, so nothing takes it from the queue
        timestamp: iso(Date.now() + 60 * 60 * 1000),
      })
      .select("id")
      .single()
      .throwOnError();

    for (
      const status of [
        { pending: null, failed: iso(Date.now()) },
        { pending: iso(Date.now()), failed: null },
      ]
    ) {
      await client.from("messages").update({ status }).eq("id", id)
        .throwOnError();
    }

    deepStrictEqual(await calls(), { agent: 0, media: 1, queued: 1 });

    // and it is still to go: what is queued goes only while it is armed
    const { data } = await client
      .from("messages")
      .select("pending:status->>pending")
      .eq("id", id)
      .single()
      .throwOnError();
    ok(data.pending);
  }));

test("a member's send echoed by Slack stays as it was", () =>
  withAccount("slack", async (client, account, calls) => {
    const row = {
      organization_id: account.organization_id,
      service: "slack" as const,
      organization_address: account.address,
      conversation_address: "a-channel",
      external_id: "m1",
      content: file as never,
    };
    const read = async () =>
      (await client
        .from("messages")
        .select("created_at, pending:status->>pending")
        .eq("organization_id", account.organization_id)
        .single()
        .throwOnError()).data;

    await client.from("messages").insert(row).throwOnError();
    await client
      .from("messages")
      .update({ status: { pending: null, accepted: iso(Date.now()) } })
      .eq("organization_id", account.organization_id)
      .throwOnError();
    const written = await read();

    await client
      .from("messages")
      .upsert({
        ...row,
        sender_address: "a-member",
        status: { pending: iso(Date.now()), sent: iso(Date.now()) },
      }, { onConflict: "organization_id,external_id" })
      .throwOnError();

    const { agent, media } = await calls();
    deepStrictEqual({ agent, media }, { agent: 0, media: 1 });
    deepStrictEqual(await read(), written);
  }));
