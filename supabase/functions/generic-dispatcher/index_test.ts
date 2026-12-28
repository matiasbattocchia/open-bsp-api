// What a connector is asked when a message is tried again, and what its refusals
// leave: a send whose answer was lost must be the same request, or it goes out
// twice or is refused, and one refused for now must not fail for good.
//
// It runs the function on a real database, the connector being a server of the
// test's. With the local stack up (`npx supabase start`):
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net generic-dispatcher
//
// Without them the tests are skipped.
import { deepStrictEqual } from "node:assert/strict";
import {
  createUnsecureClient,
  type Json,
  type MessageRow,
} from "../_shared/supabase.ts";

type Asked = {
  path: string;
  contract: string | null;
  key: string | null;
  body: Json;
};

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

/** An account whose connector answers as told, and what `run` does with it.
 * `asked` is what the connector was asked. */
async function connected(
  answer: (n: number) => Response,
  run: (account: {
    client: ReturnType<typeof createUnsecureClient>;
    asked: Asked[];
    /** Writes a message to each of the people, which the queue leaves to the
     * test, being for tomorrow. */
    write: (people: string[]) => Promise<string[]>;
    /** Posts to the dispatcher, as the queue does. */
    post: (body: Json) => Promise<void>;
  }) => Promise<void>,
) {
  const client = createUnsecureClient();
  const organization_address = `5550${Math.floor(Math.random() * 1e8)}`;

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Dispatches" })
    .select("id")
    .single()
    .throwOnError();

  const asked: Asked[] = [];
  const connector = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      asked.push({
        path: new URL(request.url).pathname.replace(
          `${organization_address}@${organization_id}`,
          "<session>",
        ),
        contract: request.headers.get("bridge-contract"),
        key: request.headers.get("idempotency-key"),
        body: await request.json(),
      });
      return answer(asked.length - 1);
    },
  );
  Deno.env.set("WHATSAPP_WEB_URL", `http://127.0.0.1:${connector.addr.port}`);

  try {
    await client
      .from("organizations_addresses")
      .insert({
        organization_id,
        service: "whatsapp-web",
        address: organization_address,
      })
      .throwOnError();

    const dispatch = await dispatcher();

    await run({
      client,
      asked,
      write: async (people) => {
        const { data } = await client
          .from("messages")
          .insert(people.map((conversation_address) => ({
            organization_id,
            organization_address,
            service: "whatsapp-web" as const,
            conversation_address,
            sender_address: null,
            content: {
              version: "1" as const,
              type: "text" as const,
              kind: "text" as const,
              text: "At five",
            },
            timestamp: TOMORROW,
          })))
          .select("id")
          .throwOnError();
        return data.map(({ id }) => id);
      },
      post: async (body) => {
        const response = await dispatch(
          new Request("http://localhost/whatsapp-web-dispatcher", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${
                Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
              }`,
            },
            body: JSON.stringify(body),
          }),
        );
        await response.body?.cancel();
      },
    });
  } finally {
    await connector.shutdown();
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

/** Tries a message once for each of the connector's answers, and gives what it
 * was asked and the message's status after each try. */
async function tries(answers: (() => Response)[]) {
  const statuses: Record<string, Json>[] = [];
  let tried: { id: string; asked: Asked[] };

  await connected(
    (n) => answers[n](),
    async ({ client, asked, write, post }) => {
      const [id] = await write(["5550101"]);
      const row = async () => {
        const { data } = await client
          .from("messages")
          .select()
          .eq("id", id)
          .single()
          .throwOnError();
        return data as MessageRow;
      };

      while (statuses.length < answers.length) {
        await post({ record: await row() } as unknown as Json);
        statuses.push((await row()).status as Record<string, Json>);
      }
      tried = { id, asked };
    },
  );

  return { ...tried!, statuses };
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

const sent = () => Response.json({ external_id: "wmw.1", status: "sent" });

const refused = (
  status: number,
  code: string,
  headers?: Record<string, string>,
) =>
() => Response.json({ code, message: `it is ${code}` }, { status, headers });

/** What a server answers a route it does not have. */
const noRoute = () => new Response("404 page not found", { status: 404 });

test("a message tried again is the same request under the same key", async () => {
  const { id, asked, statuses } = await tries([
    refused(503, "not_connected"),
    sent,
  ]);

  // the first try is written on the row, and does not reach the second
  deepStrictEqual(statuses[0].errors, [
    "Connector responded 503: it is not_connected",
  ]);
  deepStrictEqual(asked[1], asked[0]);
  deepStrictEqual([asked[0].path, asked[0].contract, asked[0].key], [
    "/sessions/<session>/dispatch",
    "2",
    id,
  ]);
  deepStrictEqual([!!statuses[1].sent, "pending" in statuses[1]], [
    true,
    false,
  ]);
});

test("a message fails for good when it is the one refused", async () => {
  for (
    const [answer, forGood] of [
      [refused(409, "in_flight", { "Retry-After": "1" }), false],
      [refused(429, "rate_limited", { "Retry-After": "10" }), false],
      [refused(429, "rate_limited"), false],
      [refused(504, "unconfirmed"), false],
      // an older bridge, or whatever answers in its place
      [noRoute, false],
      [refused(404, "not_found"), false],
      [refused(404, "unknown_session"), true],
      [refused(404, "unknown_peer"), true],
      [refused(409, "outside_filter"), true],
      [refused(422, "refused"), true],
    ] as const
  ) {
    const { asked, statuses: [status] } = await tries([answer]);

    deepStrictEqual(
      [status.errors, "failed" in status, "pending" in status],
      [status.errors, forGood, !forGood],
    );
    deepStrictEqual(asked.length, 1);
  }
});

test("an account that has to wait holds its other sends back", async () => {
  // more people than the dispatcher writes to at once
  const people = Array.from({ length: 30 }, (_, n) => `55502${n + 10}`);

  for (
    const [answer, held] of [
      [refused(503, "not_connected"), true],
      [refused(429, "rate_limited", { "Retry-After": "600" }), true],
      [noRoute, true],
      // these are about the one message
      [refused(504, "unconfirmed"), false],
      [refused(422, "refused"), false],
    ] as const
  ) {
    await connected(answer, async ({ client, asked, write, post }) => {
      const ids = await write(people);
      const claimed_at = new Date().toISOString();
      await client
        .from("dispatch_queue")
        .update({ claimed_at })
        .in("message_id", ids)
        .throwOnError();

      await post({ claimed_at, service: "whatsapp-web" });

      deepStrictEqual([asked.length < people.length, held], [held, held]);

      // no try is counted, and the message is not failed
      if (held) {
        const { data: queue } = await client
          .from("dispatch_queue")
          .select("attempts, claimed_at")
          .in("message_id", ids)
          .throwOnError();
        deepStrictEqual(
          queue,
          people.map(() => ({ attempts: 0, claimed_at: null })),
        );
      }
    });
  }
});
