// What comes back of what we send. Instagram gives an account all it sends, from
// its app or through the API, and only the id tells them apart: ours is a row
// already, and is never stored as somebody else's (sentByUs, and the
// dispatcher's keepIds).
//
// It runs the dispatcher and the webhook on a real database, as
// generic-webhook's tests do, with an Instagram made up here, and is skipped
// without one:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net instagram-webhook
import { deepStrictEqual } from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  createUnsecureClient,
  type Json,
  type MessageInsert,
} from "../_shared/supabase.ts";

const ANA = "5550101";
const SECRET = "a-secret";
const MENU = "https://files.test/menu.jpg";
const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

const TEXT = { version: "1", type: "text", kind: "text", text: "Hi, Ana" };
const CAPTIONED = {
  version: "1",
  type: "file",
  kind: "image",
  text: "Our menu",
  file: { uri: MENU, mime_type: "image/jpeg", name: "menu.jpg", size: 4 },
};

type Handler = (request: Request) => Promise<Response>;
/** What Instagram is asked to send. */
type Sent = { text?: string; attachment?: Json };

const handlers: Record<string, Handler> = {};

/** A function's handler, which it gives to Deno.serve as it loads. */
async function handlerOf(name: string, load: () => Promise<unknown>) {
  if (!handlers[name]) {
    const serve = Deno.serve;
    Deno.serve = ((given: Handler) => {
      handlers[name] = given;
    }) as unknown as typeof Deno.serve;
    await load();
    Deno.serve = serve;
  }
  return handlers[name];
}

/**
 * The chat with Ana, once the agent sent her a message and what Instagram gives
 * back of it came: `before` Instagram answered the dispatcher, or after. It may
 * refuse to send texts, and be a chat with `oneself`, whose echoes are marked
 * so. `written` in Instagram's app is a text that is not ours. With `full`, the
 * database takes no new row from the dispatcher.
 */
async function chatAfter(
  content: Json,
  { before = false, refused = false, oneself = false, full = false, written }: {
    before?: boolean;
    refused?: boolean;
    oneself?: boolean;
    full?: boolean;
    written?: string;
  } = {},
) {
  const client = createUnsecureClient();
  const address = `5550${Math.floor(Math.random() * 1e8)}`;
  const { fetch } = globalThis;

  const dispatcher = await handlerOf(
    "instagram-dispatcher",
    () => import("../instagram-dispatcher/index.ts"),
  );
  const webhook = await handlerOf(
    "instagram-webhook",
    () => import("./index.ts"),
  );

  const giveBack = async (mid: string, { text, attachment }: Sent) => {
    const body = JSON.stringify({
      object: "instagram",
      entry: [{
        id: address,
        time: Date.now(),
        messaging: [{
          sender: { id: address },
          recipient: { id: ANA },
          timestamp: Date.now(),
          message: {
            mid,
            is_echo: true,
            ...(oneself && { is_self: true }),
            ...(text && { text }),
            ...(attachment && { attachments: [attachment] }),
          },
        }],
      }],
    });
    const response = await webhook(
      new Request("http://localhost/instagram-webhook", {
        method: "POST",
        headers: {
          "X-Hub-Signature-256": `sha256=${
            createHmac("sha256", SECRET).update(body).digest("hex")
          }`,
        },
        body,
      }),
    );
    await response.body?.cancel();
    deepStrictEqual(response.status, 200);
  };

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Echoes" })
    .select("id")
    .single()
    .throwOnError();

  const sent: [mid: string, Sent][] = [];
  let dispatching = false;

  // Nothing leaves this machine: Instagram and the files are these.
  const own = new URL(Deno.env.get("SUPABASE_URL")!).host;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      full && dispatching && init?.method === "POST" &&
      url.pathname === "/rest/v1/messages"
    ) {
      return Response.json({ message: "No room" }, { status: 500 });
    }
    if (url.host === own) return await fetch(input, init);
    if (url.href === MENU) {
      return new Response("menu", {
        headers: { "Content-Type": "image/jpeg" },
      });
    }

    const message: Sent | undefined = init?.method === "POST"
      ? JSON.parse(init.body as string).message
      : undefined;
    if (!message || (refused && message.text)) {
      const error = { message: "No such thing", code: 100 };
      return Response.json({ error }, { status: 400 });
    }

    const mid = `m${sent.length + 1}`;
    sent.push([mid, message]);
    if (before) await giveBack(mid, message);
    return Response.json({ recipient_id: ANA, message_id: mid });
  };

  try {
    await client
      .from("organizations_addresses")
      .insert({
        organization_id,
        service: "instagram",
        address,
        vault: { access_token: "none" },
      })
      .throwOnError();

    const { data: agent } = await client
      .from("agents")
      .insert({ organization_id, name: "The agent", user_id: null })
      .select("id")
      .single()
      .throwOnError();

    // for tomorrow, so that the queue leaves it to the test
    const { data: { id: message_id } } = await client
      .from("messages")
      .insert({
        organization_id,
        service: "instagram",
        organization_address: address,
        conversation_address: ANA,
        agent_id: agent.id,
        content,
        timestamp: TOMORROW,
      } as MessageInsert)
      .select("id")
      .single()
      .throwOnError();

    const claimed_at = new Date().toISOString();
    await client
      .from("dispatch_queue")
      .update({ claimed_at })
      .eq("message_id", message_id)
      .throwOnError();

    dispatching = true;
    const response = await dispatcher(
      new Request("http://localhost/instagram-dispatcher", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: JSON.stringify({ claimed_at, service: "instagram" }),
      }),
    );
    await response.body?.cancel();
    dispatching = false;

    for (const [mid, message] of before ? [] : sent) {
      await giveBack(mid, message);
    }
    if (written) await giveBack("another", { text: written });

    const { data: rows } = await client
      .from("messages")
      .select("sender_address, agent_id, content, status")
      .eq("organization_id", organization_id)
      .order("created_at")
      .throwOnError();

    return {
      sent: sent.length,
      chat: rows
        // a row with nothing in it says nothing
        .filter(({ content }) => Object.keys(content as object).length)
        .map(({ sender_address, agent_id, content, status }) => [
          sender_address ?? (agent_id ? "agent" : "somebody"),
          (content as { text?: string }).text,
          ["failed", "sent"].find((word) => word in (status as object)),
        ]),
    };
  } finally {
    globalThis.fetch = fetch;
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
    fn: () => {
      Deno.env.set("INSTAGRAM_APP_ID", "an-app");
      Deno.env.set("INSTAGRAM_APP_SECRET", SECRET);
      return fn();
    },
  });
}

test("what we sent comes back as ours, whenever it does", async () => {
  for (const before of [true, false]) {
    deepStrictEqual(
      await chatAfter(TEXT, { before }),
      { sent: 1, chat: [["agent", "Hi, Ana", "sent"]] },
    );
    // it goes out as two, the file and its caption
    deepStrictEqual(
      await chatAfter(CAPTIONED, { before }),
      { sent: 2, chat: [["agent", "Our menu", "sent"]] },
    );
  }
});

test("what went out before a failure is ours too", async () => {
  for (const before of [true, false]) {
    deepStrictEqual(
      await chatAfter(CAPTIONED, { before, refused: true }),
      { sent: 1, chat: [["agent", "Our menu", "failed"]] },
    );
  }
});

test("what went out is no failure when its id can't be kept", async () => {
  deepStrictEqual(
    await chatAfter(CAPTIONED, { full: true }),
    {
      sent: 2,
      chat: [["agent", "Our menu", "sent"], ["somebody", "Our menu", "sent"]],
    },
  );
});

test("in a chat with oneself, the answer stays the agent's", async () => {
  deepStrictEqual(
    await chatAfter(TEXT, { oneself: true }),
    { sent: 1, chat: [["agent", "Hi, Ana", "sent"]] },
  );
});

test("what is written in Instagram's app is stored", async () => {
  deepStrictEqual(
    await chatAfter(TEXT, { written: "Hi, Ana" }),
    {
      sent: 1,
      chat: [["agent", "Hi, Ana", "sent"], ["somebody", "Hi, Ana", "sent"]],
    },
  );
});
