// When the AI agent answers, and when it leaves the chat to the organization: it
// answers while the peer has the last word, by when things were said, and not
// once anything went out from the organization after it (settledBy).
//
// It runs the function on a real database, as generic-webhook's tests do, with
// a model made up here, and is skipped without one:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net agent-client
import { deepStrictEqual } from "node:assert/strict";
import {
  createUnsecureClient,
  type Json,
  type MessageInsert,
  type MessageRow,
} from "../_shared/supabase.ts";

const ANA = "5550101";
const ANSWER = "The answer";
const HOUR = 60 * 60;
const THUMBS_UP = {
  version: "1",
  type: "data",
  kind: "reaction",
  data: { action: "added", name: "👍", unicode: "👍" },
};

/** Who writes a row, and in which form it is stored. */
const WRITERS = {
  contact: () => ({ sender_address: ANA }),
  // on the account's phone, by hand or by itself (a greeting, an away message)
  phone: () => ({}),
  // the same, as WhatsApp Web's bridge says it: from the account's number
  "phone's number": ({ address }: Chat) => ({ sender_address: address }),
  member: ({ member }: Chat) => ({ agent_id: member }),
  campaign: ({ member }: Chat) => ({
    agent_id: member,
    content: {
      version: "1",
      type: "data",
      kind: "template",
      data: { name: "a_template", language: { code: "en" } },
    },
  }),
  // one that never went out
  failed: ({ member }: Chat) => ({
    agent_id: member,
    status: { failed: new Date().toISOString() },
  }),
  // one WhatsApp held back, to go tomorrow (whatsapp-webhook's reschedule.ts)
  "put off": ({ member }: Chat) => ({
    agent_id: member,
    status: {
      pending: new Date().toISOString(),
      rescheduled: new Date(Date.now() + 24 * HOUR * 1000).toISOString(),
    },
  }),
  reaction: () => ({ content: THUMBS_UP }),
  "contact's reaction": () => ({ sender_address: ANA, content: THUMBS_UP }),
  agent: ({ agent }: Chat) => ({ agent_id: agent }),
  // written for the team, and never sent
  note: ({ member }: Chat) => ({
    agent_id: member,
    content: {
      version: "1",
      type: "text",
      kind: "text",
      text: "A note",
      internal: true,
    },
  }),
  // a receipt that came before its message, which may never come
  receipt: () => ({ content: {} }),
};

/** A row of the chat, and how many seconds after the first word it was said. */
type Line = [by: keyof typeof WRITERS, at: number];

type Chat = {
  organization_id: string;
  service: "whatsapp-web" | "local";
  address: string;
  peer: string;
  agent: string;
  member: string;
};

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads. */
async function agentClient(record: MessageRow) {
  if (!handler) {
    const serve = Deno.serve;
    Deno.serve = ((given: typeof handler) => {
      handler = given;
    }) as unknown as typeof Deno.serve;
    await import("./index.ts");
    Deno.serve = serve;
  }

  const response = await handler(
    new Request("http://localhost/agent-client", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: JSON.stringify({ record }),
    }),
  );
  await response.body?.cancel();
  deepStrictEqual(response.status, 200);
}

/**
 * How often the model was asked, and how many answers went out, when the lines
 * came in turn, or `together` in one batch, and the peer's last to come woke
 * the agent. `meanwhile` comes while the model writes for the first time, and
 * it asks for so many `tools` then, before it answers.
 */
async function after(
  lines: Line[],
  { service = "whatsapp-web", together = false, meanwhile = [], tools = 0 }: {
    service?: Chat["service"];
    together?: boolean;
    meanwhile?: Line[];
    tools?: number;
  } = {},
) {
  const client = createUnsecureClient();
  // on the second, as WhatsApp's times are
  const first = Math.floor(Date.now() / 1000 - 60) * 1000;
  let asked = 0;

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Answers" })
    .select("id")
    .single()
    .throwOnError();

  const { data: { user } } = await client.auth.admin.createUser({
    email: `${crypto.randomUUID()}@example.com`,
  });

  const write = async (chat: Chat, ...batch: Line[]) => {
    const rows = batch.map(([by, at]) => ({
      organization_id,
      service,
      organization_address: chat.address,
      conversation_address: chat.peer,
      content: { version: "1", type: "text", kind: "text", text: by },
      timestamp: new Date(first + at * 1000).toISOString(),
      ...WRITERS[by](chat),
      // stated, so nothing is woken or sent but what the test calls
      status: {},
    } as MessageInsert));

    const { data } = await client
      .from("messages")
      .insert(rows)
      .select()
      .throwOnError();

    // what became of each comes later
    for (const [n, [by]] of batch.entries()) {
      const { status } = WRITERS[by](chat) as { status?: Json };
      if (!status) continue;
      await client
        .from("messages")
        .update({ status })
        .eq("id", data[n].id)
        .throwOnError();
    }

    return data;
  };

  const answer = async (chat: Chat): Promise<Json> => {
    if (++asked === 1) {
      for (const line of meanwhile) await write(chat, line);
    }
    if (asked > 1 || !tools) {
      return {
        finish_reason: "stop",
        message: { role: "assistant", content: ANSWER },
      };
    }
    return {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: Array.from({ length: tools }, (_, i) => ({
          id: `call-${i}`,
          type: "function",
          function: { name: "calculator", arguments: '{"expression":"1+1"}' },
        })),
      },
    };
  };

  let chat: Chat;
  const model = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      await request.body?.cancel();
      return Response.json({
        id: "an-answer",
        object: "chat.completion",
        created: 0,
        model: "made-up",
        choices: [{ index: 0, ...await answer(chat) as object }],
      });
    },
  );

  try {
    const { data: [agent, member] } = await client
      .from("agents")
      .insert([
        {
          organization_id,
          name: "The agent",
          user_id: null,
          extra: {
            mode: "active",
            api_url: `http://127.0.0.1:${model.addr.port}`,
            model: "made-up",
            response_delay_seconds: 0,
            multi_message_response: false,
            tools: [{
              provider: "local",
              type: "function",
              name: "calculator",
            }],
          },
          vault: { api_key: "none" },
        },
        {
          organization_id,
          name: "Luis",
          user_id: user!.id,
          extra: {},
          vault: {},
        },
      ] as never)
      .select("id")
      .throwOnError();

    const local = service === "local";
    const address = local
      ? organization_id
      : `5550${Math.floor(Math.random() * 1e8)}`;
    chat = {
      organization_id,
      service,
      address,
      peer: local ? [agent.id, member.id].sort().join(":") : ANA,
      agent: agent.id,
      member: member.id,
    };

    if (!local) {
      await client
        .from("organizations_addresses")
        .insert({ organization_id, service, address })
        .throwOnError();
    }

    const rows: MessageRow[] = [];
    for (const batch of together ? [lines] : lines.map((line) => [line])) {
      rows.push(...await write(chat, ...batch));
    }

    await agentClient(
      rows.findLast((row) =>
        local ? row.agent_id === member.id : row.sender_address === ANA
      )!,
    );

    const { data: said } = await client
      .from("messages")
      .select("content")
      .eq("organization_id", organization_id)
      .eq("agent_id", agent.id)
      .throwOnError();

    return {
      asked,
      answers: said.filter(({ content }) =>
        (content as { text?: string }).text === ANSWER
      ).length,
    };
  } finally {
    await model.shutdown();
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
    await client.auth.admin.deleteUser(user!.id);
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

const says = (lines: Line[]) => lines.map((line) => line.join(" ")).join(", ");

test("it answers while the contact has the last word", async () => {
  for (
    const lines of [
      [["contact", 0]],
      [["phone", -5], ["contact", 0]],
      [["contact", 0], ["phone", 5], ["contact", 10]],
      // of two that crossed the reply, the first to be said came last
      [["contact", 10], ["phone", 5], ["contact", 0]],
      // within a second, the last to come: ours has its milliseconds, and
      // WhatsApp's has none
      [["phone", 0], ["contact", 0]],
      [["member", 0.3], ["contact", 0]],
      // its own answer to what was said before
      [["agent", 5], ["contact", 0]],
      // a reaction to what it said
      [["contact", 0], ["agent", 5], ["contact's reaction", 10]],
      // what didn't go out, or nobody can tell what it was
      [["contact", 0], ["note", 5]],
      [["contact", 0], ["failed", 5]],
      [["contact", 0], ["put off", 5]],
      [["contact", 0], ["receipt", 5]],
      // scheduled, and not said yet
      [["contact", 0], ["member", HOUR]],
    ] as Line[][]
  ) {
    deepStrictEqual(await after(lines), { asked: 1, answers: 1 }, says(lines));
  }
});

test("it leaves the chat to the organization once it has answered", async () => {
  for (const by of ["phone", "member", "campaign", "reaction"] as const) {
    for (
      const lines of [
        [["contact", 0], [by, 5]],
        // at once, as a greeting does
        [["contact", 0], [by, 0]],
        // the contact's comes after the reply to it
        [[by, 5], ["contact", 0]],
        // a reaction to it asks for no answer
        [["contact", 0], [by, 5], ["contact's reaction", 10]],
      ] as Line[][]
    ) {
      deepStrictEqual(
        await after(lines),
        { asked: 0, answers: 0 },
        says(lines),
      );
    }
  }

  // a greeting that comes in the batch of the message it greets
  deepStrictEqual(
    await after([["contact", 0], ["phone", 0]], { together: true }),
    { asked: 0, answers: 0 },
  );

  // a row that holds the account's number reads as one more of the chat's
  // people, whose message is newer
  deepStrictEqual(
    await after([["contact", 0], ["phone's number", 5]]),
    { asked: 0, answers: 0 },
  );
});

test("it drops its answer to what was settled while it wrote", async () => {
  for (
    const by of [
      "phone",
      "phone's number",
      "member",
      "reaction",
      "contact",
    ] as const
  ) {
    for (const tools of [0, 1]) {
      deepStrictEqual(
        await after([["contact", 0]], { meanwhile: [[by, 5]], tools }),
        { asked: 1, answers: 0 },
        `${by}, ${tools} tools`,
      );
    }
  }

  // what a long run writes for itself hides nothing
  deepStrictEqual(
    await after([["contact", 0]], { meanwhile: [["phone", 5]], tools: 30 }),
    { asked: 1, answers: 0 },
  );

  for (const by of ["note", "failed", "receipt", "agent"] as const) {
    deepStrictEqual(
      await after([["contact", 0]], { meanwhile: [[by, 5]], tools: 1 }),
      { asked: 2, answers: 1 },
      by,
    );
  }
});

test("in a member's chat with it, the member is the peer", async () => {
  const service = "local";

  deepStrictEqual(
    await after([["member", 0]], { service }),
    { asked: 1, answers: 1 },
  );
  deepStrictEqual(
    await after([["agent", 5], ["member", 0]], { service }),
    { asked: 1, answers: 1 },
  );
  deepStrictEqual(
    await after([["member", 0]], { service, meanwhile: [["member", 5]] }),
    { asked: 1, answers: 0 },
  );
  // nobody's name on it: an API client's
  deepStrictEqual(
    await after([["member", 0], ["phone", 5]], { service }),
    { asked: 0, answers: 0 },
  );
});
