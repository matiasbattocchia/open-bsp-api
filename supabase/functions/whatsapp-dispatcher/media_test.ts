// What WhatsApp is sent of a header's file, an interactive message's or a
// template's: a stored one goes up first and is named by its media id, a link
// stays one.
//
// It runs the function on a real database, as the connectors' tests do, and is
// skipped without it. Neither WhatsApp nor the storage is reached.
import { deepStrictEqual } from "node:assert/strict";
import { createUnsecureClient, type Json } from "../_shared/supabase.ts";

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

/**
 * The message WhatsApp gets of a content, whose stored files are `stored` and
 * hold so many bytes; or the errors it is left with.
 */
async function sent(content: (stored: string) => Json, bytes = 6) {
  const client = createUnsecureClient();
  const organization_address = `5550${Math.floor(Math.random() * 1e8)}`;
  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Headers" })
    .select("id")
    .single()
    .throwOnError();

  const { fetch } = globalThis;
  let payload: { type: string } & Record<string, Json> | undefined;

  try {
    await client
      .from("organizations_addresses")
      .insert({
        organization_id,
        service: "whatsapp",
        address: organization_address,
      })
      .throwOnError();

    const { data: record } = await client
      .from("messages")
      .insert({
        organization_id,
        organization_address,
        service: "whatsapp",
        conversation_address: "777000111",
        sender_address: null,
        content: content(
          `internal://media/organizations/${organization_id}/attachments/photo`,
        ) as never,
        timestamp: TOMORROW,
      })
      .select()
      .single()
      .throwOnError();

    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/storage/v1/object/")) {
        return new Response(new Uint8Array(bytes), {
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (!url.startsWith("https://graph.facebook.com/")) {
        return fetch(input, init);
      }
      if (url.endsWith("/media")) return Response.json({ id: "media.1" });
      payload = JSON.parse(await new Response(init!.body).text());
      return Response.json({ messages: [{ id: "wamid.1" }], contacts: [] });
    };

    const dispatch = await dispatcher();
    const response = await dispatch(
      new Request("http://localhost/whatsapp-dispatcher", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: JSON.stringify({ record }),
      }),
    );
    await response.body?.cancel();

    if (payload) return payload[payload.type];

    const { data: { status } } = await client
      .from("messages")
      .select("status")
      .eq("id", record.id)
      .single()
      .throwOnError();
    return (status as { errors?: Json }).errors;
  } finally {
    globalThis.fetch = fetch;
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

const LINK = "https://example.com/photo.jpg";

const template = (...parameters: Json[]) => ({
  name: "sale",
  language: { code: "en" },
  components: [
    { type: "header", parameters },
    { type: "body", parameters: [{ type: "text", text: "Ana" }] },
  ],
});

test("a template's file goes up, and a link or a text stays as it is", async () => {
  const cases: [(stored: string) => Json, Json][] = [
    [
      (link) => ({ type: "image", image: { link } }),
      { type: "image", image: { id: "media.1" } },
    ],
    [
      (link) => ({ type: "document", document: { link, filename: "a.pdf" } }),
      { type: "document", document: { id: "media.1", filename: "a.pdf" } },
    ],
    [
      () => ({ type: "video", video: { link: LINK } }),
      { type: "video", video: { link: LINK } },
    ],
    [
      () => ({ type: "text", text: "Ana" }),
      { type: "text", text: "Ana" },
    ],
  ];

  for (const [written, parameter] of cases) {
    deepStrictEqual(
      await sent((stored) => ({
        version: "1",
        type: "data",
        kind: "template",
        data: template(written(stored)),
      })),
      template(parameter),
    );
  }
});

test("the file of each of a carousel's cards goes up", async () => {
  const carousel = (header: Json) => ({
    name: "sale",
    language: { code: "en" },
    components: [
      { type: "body", parameters: [{ type: "text", text: "Ana" }] },
      {
        type: "carousel",
        cards: [0, 1].map((card_index) => ({
          card_index,
          components: [
            { type: "header", parameters: [header] },
            {
              type: "button",
              sub_type: "url",
              index: "0",
              parameters: [{ type: "text", text: `sale/${card_index}` }],
            },
          ],
        })),
      },
    ],
  });

  deepStrictEqual(
    await sent((link) => ({
      version: "1",
      type: "data",
      kind: "template",
      data: carousel({ type: "image", image: { link } }),
    })),
    carousel({ type: "image", image: { id: "media.1" } }),
  );
});

test("a file too large for WhatsApp says so", async () => {
  deepStrictEqual(
    await sent((link) => ({
      version: "1",
      type: "data",
      kind: "template",
      data: template({ type: "image", image: { link } }),
    }), 6_000_000),
    ["File too large for WhatsApp: 6.0 MB (limit: 5.0 MB for image)"],
  );
});

test("an interactive message's file goes up too", async () => {
  const buttons = (header: Json) => ({
    type: "button",
    header,
    body: { text: "Shall we?" },
    action: { buttons: [{ type: "reply", reply: { id: "y", title: "Yes" } }] },
  });

  deepStrictEqual(
    await sent((link) => ({
      version: "1",
      type: "data",
      kind: "interactive",
      data: buttons({ type: "image", image: { link } }),
    })),
    buttons({ type: "image", image: { id: "media.1" } }),
  );
});
