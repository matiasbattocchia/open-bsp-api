// Where the answers of somebody the account wrote to are filed, when the service
// has them under another address than the one written: what the dispatcher
// records of it on the contact.
//
// It runs the function on a real database, as index_test.ts does, and is
// skipped without it.
import { deepStrictEqual } from "node:assert/strict";
import { createUnsecureClient, type Json } from "../_shared/supabase.ts";

type Client = ReturnType<typeof createUnsecureClient>;

const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads. */
async function dispatcher() {
  if (handler) return handler;

  const serve = Deno.serve;
  Deno.serve = ((given: typeof handler) => {
    handler = given;
  }) as unknown as typeof Deno.serve;
  await import("./index.ts");
  Deno.serve = serve;

  return handler;
}

/** Sends a message to `written`, whom the service answers it has as `named`,
 * and gives the contacts and the messages left. */
async function send(
  service: "whatsapp-web" | "telegram",
  written: string,
  named: string,
  /** What is stored just before the bridge answers. */
  before: (client: Client, account: {
    organization_id: string;
    organization_address: string;
    service: typeof service;
  }) => PromiseLike<unknown> = () => Promise.resolve(),
) {
  const client = createUnsecureClient();
  const organization_address = `5550${Math.floor(Math.random() * 1e8)}`;
  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Addresses" })
    .select("id")
    .single()
    .throwOnError();
  const account = { organization_id, organization_address, service };

  const connector = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      await request.body?.cancel();
      await before(client, account);
      return Response.json({
        external_id: "sent.1",
        status: "sent",
        conversation_address: named,
      });
    },
  );
  const setting = service === "telegram" ? "TELEGRAM_URL" : "WHATSAPP_WEB_URL";
  Deno.env.set(setting, `http://127.0.0.1:${connector.addr.port}`);

  try {
    await client
      .from("organizations_addresses")
      .insert({ organization_id, service, address: organization_address })
      .throwOnError();
    const { data: record } = await client
      .from("messages")
      .insert({
        ...account,
        conversation_address: written,
        sender_address: null,
        content: { version: "1", type: "text", kind: "text", text: "At five" },
        timestamp: TOMORROW,
      })
      .select()
      .single()
      .throwOnError();

    const dispatch = await dispatcher();
    const response = await dispatch(
      new Request(`http://localhost/${service}-dispatcher`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: JSON.stringify({ record }),
      }),
    );
    await response.body?.cancel();

    const { data: contacts } = await client
      .from("contacts_addresses")
      .select("address, extra")
      .eq("organization_id", organization_id)
      .order("address")
      .throwOnError();
    const { data: messages } = await client
      .from("messages")
      .select("external_id, conversation_address")
      .eq("organization_id", organization_id)
      .order("external_id")
      .throwOnError();

    return {
      contacts: Object.fromEntries(
        contacts.map(({ address, extra }) => [address, extra as Json]),
      ),
      messages: messages.map((message) => Object.values(message)),
    };
  } finally {
    await connector.shutdown();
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
    // the client keeps its connections open
    sanitizeResources: false,
    sanitizeOps: false,
    fn: run,
  });
}

const ANA = "777000111";

/** A message of a chat, as the webhook stores it. */
const stored = (external_id: string, sender_address: string | null) =>
(
  client: Client,
  account: {
    organization_id: string;
    organization_address: string;
    service: "whatsapp-web" | "telegram";
  },
) =>
  client
    .from("messages")
    .insert({
      ...account,
      external_id,
      conversation_address: ANA,
      sender_address,
      content: { version: "1", type: "text", kind: "text", text: "At five" },
      status: { sent: new Date().toISOString() },
    })
    .throwOnError();

test("WhatsApp's number for somebody is recorded on the contact written", async () => {
  const { contacts, messages } = await send(
    "whatsapp-web",
    "5511987654321",
    "551187654321",
  );
  deepStrictEqual(contacts, {
    "5511987654321": { phone_number: "551187654321" },
  });
  deepStrictEqual(messages, [["sent.1", "5511987654321"]]);
});

test("Telegram's id for somebody is recorded on the contact written", async () => {
  for (const written of ["+5491155551234", "@ana"]) {
    const { contacts, messages } = await send("telegram", written, ANA);
    deepStrictEqual(contacts, { [written]: { user_id: ANA } });
    deepStrictEqual(messages, [["sent.1", written]]);
  }
});

test("the message said back before its answer is not a chat of theirs", async () => {
  const { contacts, messages } = await send(
    "telegram",
    "@ana",
    ANA,
    stored("sent.1", null),
  );
  deepStrictEqual(contacts["@ana"], { user_id: ANA });
  // one row, in the chat written
  deepStrictEqual(messages, [["sent.1", "@ana"]]);
});

test("somebody with a chat under their id keeps it", async () => {
  const { contacts, messages } = await send(
    "telegram",
    "@ana",
    ANA,
    stored("before.1", ANA),
  );
  deepStrictEqual(contacts["@ana"], undefined);
  deepStrictEqual(messages, [["before.1", ANA], ["sent.1", "@ana"]]);
});
