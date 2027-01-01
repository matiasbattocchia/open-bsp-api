// How often the model is asked about a file: once more when its answer can't be
// read, and only then. What each call leaves in the ledger, and on the message.
//
// It runs the function on a real database, as agent-client's tests do, with a
// model and a file made up here, and is skipped without one:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net media-preprocessor
import { deepStrictEqual } from "node:assert/strict";
import {
  createUnsecureClient,
  type MessageInsert,
  type MessageRow,
} from "../_shared/supabase.ts";

const ANA = "5550101";
const GOOD = '{"description":"A cat"}';
const CUT_SHORT = '{"description":"A c';

/** What the function left for after its answer, as on the deployed runtime. */
let background: Promise<unknown> | undefined;
(globalThis as Record<string, unknown>).EdgeRuntime = {
  waitUntil: (work: Promise<unknown>) => background = work,
};

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads. */
async function mediaPreprocessor(record: MessageRow) {
  if (!handler) {
    const serve = Deno.serve;
    Deno.serve = ((given: typeof handler) => {
      handler = given;
    }) as unknown as typeof Deno.serve;
    await import("./index.ts");
    Deno.serve = serve;
  }

  const response = await handler(
    new Request("http://localhost/media-preprocessor", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: JSON.stringify({ record }),
    }),
  );
  deepStrictEqual(response.status, 202);
  await background;
}

/**
 * How often the model was asked about a photo when it answers with each of
 * these in turn (a number is an HTTP error), the calls in the ledger, and what
 * the message says then: its description, and whether it is done with. The
 * photo is a stored one, or the link given.
 */
async function run(answers: (string | number)[], link?: string) {
  const client = createUnsecureClient();
  const address = `5550${Math.floor(Math.random() * 1e8)}`;
  let asked = 0;

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({
      name: "Photos",
      extra: { media_preprocessing: { mode: "active" } },
      vault: { media_preprocessing: { api_key: "none" } },
    } as never)
    .select("id")
    .single()
    .throwOnError();

  const { fetch } = globalThis;
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/storage/v1/object/media/")) {
      return Promise.resolve(new Response("a photo"));
    }
    if (!url.includes("generativelanguage.googleapis.com")) {
      return fetch(input, init);
    }
    const text = answers[asked++];
    return Promise.resolve(
      typeof text === "number"
        ? Response.json({ error: { code: text, message: "No" } }, {
          status: text,
        })
        : Response.json({
          candidates: [{ content: { role: "model", parts: [{ text }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 },
        }),
    );
  };

  try {
    await client
      .from("organizations_addresses")
      .insert({ organization_id, service: "whatsapp-web", address })
      .throwOnError();

    const { data: message } = await client
      .from("messages")
      .insert({
        organization_id,
        service: "whatsapp-web",
        organization_address: address,
        conversation_address: ANA,
        sender_address: ANA,
        content: {
          version: "1",
          type: "file",
          kind: "image",
          file: {
            mime_type: "image/jpeg",
            uri: link ??
              `internal://media/organizations/${organization_id}/a.jpg`,
            size: 7,
          },
        },
        // stated, so nothing is woken but what the test calls
        status: {},
      } as MessageInsert)
      .select()
      .single()
      .throwOnError();

    await mediaPreprocessor(message);

    const { count: charged } = await client
      .schema("billing")
      .from("ledger")
      .select("*", { count: "exact", head: true })
      .eq("organization_id", organization_id)
      .eq("provider", "google")
      .throwOnError();

    const { data: { content, status } } = await client
      .from("messages")
      .select("content, status")
      .eq("id", message.id)
      .single()
      .throwOnError();

    const { artifacts } = content as { artifacts?: { text?: string }[] };

    return {
      asked,
      charged,
      description: artifacts?.[0]?.text,
      done: Boolean((status as Record<string, string>).preprocessed),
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

const NOTHING = { description: undefined, done: true };
const FOUND = { description: "A cat", done: true };

const cases: [
  string,
  (string | number)[],
  Awaited<ReturnType<typeof run>>,
  string?,
][] = [
  ["a good answer is the only one", [GOOD], {
    asked: 1,
    charged: 1,
    ...FOUND,
  }],
  ["an empty answer is asked for again", ["", GOOD], {
    asked: 2,
    charged: 2,
    ...FOUND,
  }],
  ["so is one cut short", [CUT_SHORT, GOOD], {
    asked: 2,
    charged: 2,
    ...FOUND,
  }],
  ["and one that is no object", ["null", GOOD], {
    asked: 2,
    charged: 2,
    ...FOUND,
  }],
  ["only once", ["", CUT_SHORT, GOOD], {
    asked: 2,
    charged: 2,
    ...NOTHING,
  }],
  ["a refusal is not asked again", [400, GOOD], {
    asked: 1,
    charged: 0,
    ...NOTHING,
  }],
  ["a link outside our storage is not read", [GOOD], {
    asked: 0,
    charged: 0,
    ...NOTHING,
  }, "https://example.com/a.jpg"],
];

for (const [name, answers, expected, link] of cases) {
  Deno.test({
    name,
    ignore: !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    // supabase-js's and the background's timers
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => deepStrictEqual(await run(answers, link), expected),
  });
}
