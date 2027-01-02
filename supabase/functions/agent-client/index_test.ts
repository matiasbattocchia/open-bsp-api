// When the AI agent answers, and when it leaves the chat to the organization: it
// answers while the peer has the last word, by when things were said, and not
// once anything went out from the organization after it (settledBy). And what
// becomes of an answer that names a file that isn't there (refusal).
//
// It runs the function on a real database, as generic-webhook's tests do, with
// a model made up here, and is skipped without one:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net agent-client
import { deepStrictEqual } from "node:assert/strict";
import {
  type ConversationExtra,
  createUnsecureClient,
  type Json,
  type MessageInsert,
  type MessageRow,
} from "../_shared/supabase.ts";

const ANA = "5550101";
const META_AI = "867051314767696@bot";
const ANSWER = "The answer";
const HOUR = 60 * 60;
const THUMBS_UP = {
  version: "1",
  type: "data",
  kind: "reaction",
  data: { action: "added", name: "👍", unicode: "👍" },
};

const MENU = {
  version: "1",
  type: "text",
  kind: "text",
  text: "Hi! Choose an option: 1. Sales 2. Support",
};
const KEEPS_COMING =
  "Not answered: the same message keeps coming, as from another bot. Once they write something else, the agent answers again.";

/** Who writes a row, and in which form it is stored. */
const WRITERS = {
  contact: ({ peer }: Chat) => ({ sender_address: peer }),
  // another business's, which says the same to whatever it is told
  bot: ({ peer }: Chat) => ({ sender_address: peer, content: MENU }),
  // someone else in the chat
  "another's bot": () => ({ sender_address: "5550102", content: MENU }),
  // the agent, of a message that keeps coming
  told: ({ agent }: Chat) => ({
    agent_id: agent,
    content: { ...MENU, text: KEEPS_COMING, internal: true },
  }),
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

/** What the function left for after its answer, as on the deployed runtime. */
let background: Promise<unknown> | undefined;
(globalThis as Record<string, unknown>).EdgeRuntime = {
  waitUntil: (work: Promise<unknown>) => background = work,
};

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads. It answers
 * its caller first, whatever the agent takes. */
async function agentClient(record: MessageRow, attempt?: number) {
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
      body: JSON.stringify({ record, attempt }),
    }),
  );
  deepStrictEqual(response.status, 202);
  await background;
}

/**
 * What the model calls `respond` with: texts, and the organization's files. Or
 * the call's arguments, as they come.
 */
type Reply = (string | { file: string })[] | string;

/** What a row of the agent's holds: an internal one went to nobody. */
type Said = {
  text?: string;
  file?: { uri: string };
  internal?: boolean;
  tool?: { event: "use" | "result" };
  data?: Json;
  artifacts?: Json;
};

type Options = {
  service?: Chat["service"];
  contact?: string;
  together?: boolean;
  meanwhile?: Line[];
  tools?: number;
  tireless?: boolean;
  replies?: Reply[];
  unreadable?: { code: string; message: string };
  protocol?: "chat_completions" | "responses";
  calls?: number[];
  refusals?: string[];
  extra?: ConversationExtra;
  returns?: Json[];
  pace?: (number | "busy")[];
  others?: number;
};

/** An MCP server with one tool, `ledger`, which returns that. */
const toolServer = (content: Json[]) =>
  Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      if (request.method !== "POST") return new Response(null, { status: 405 });

      const { id, method, params } = await request.json();
      if (id === undefined) return new Response(null, { status: 202 });

      const results: Record<string, Json> = {
        initialize: {
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "crm", version: "1" },
        },
        "tools/list": {
          tools: [{ name: "ledger", inputSchema: { type: "object" } }],
        },
        "tools/call": { content },
      };
      return Response.json({ jsonrpc: "2.0", id, result: results[method] });
    },
  );

/**
 * What the model was asked each time, and the agent's rows, when the lines
 * came in turn, or `together` in one batch, and the peer's last to come woke
 * the agent. `meanwhile` comes while the model writes for the first time, and
 * it asks for so many `tools` then, before it answers; a `tireless` one asks
 * for one as long as it is offered any but `respond`. With `replies`, it
 * calls `respond` with one each time; the organization's only file is
 * menu.jpg, and `unreadable` is what looking for one fails with. `calls` are
 * the database's for that message, each by its attempt. The model's provider
 * answers with each of the `refusals` first, the agent woken again after each;
 * `issues` is what the agent's row said of it every time. `extra` is what the
 * chat's row holds. With `returns`, the model first calls a tool that returns
 * that, and then sends the file it was told of. `pace` is how many
 * milliseconds it takes each time, or that it is too busy to answer. `others`
 * is how many of the agent's answers elsewhere have failed in a row by the time
 * it says anything.
 */
async function run(
  lines: Line[],
  {
    service = "whatsapp-web",
    contact = ANA,
    together = false,
    meanwhile = [],
    tools = 0,
    tireless = false,
    replies,
    unreadable,
    protocol = "chat_completions",
    calls,
    refusals = [],
    extra,
    returns,
    pace = [],
    others,
  }: Options = {},
) {
  const client = createUnsecureClient();
  // on the second, as WhatsApp's times are
  const first = Math.floor(Date.now() / 1000 - 60) * 1000;
  const asked: string[] = [];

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

  const { fetch } = globalThis;
  const folder = `organizations/${organization_id}/files`;
  const menu = `${folder}/menu.jpg`;

  const respond = (reply: Reply) => ({
    name: "respond",
    arguments: typeof reply === "string" ? reply : JSON.stringify({
      messages: reply.map((said) =>
        typeof said === "string" ? { type: "text", text: said } : {
          type: "file",
          uri: said.file.startsWith("internal:")
            ? said.file
            : `internal://media/${folder}/${said.file}`,
        }
      ),
    }),
  });

  const answer = async (chat: Chat): Promise<Json> => {
    if (asked.length === 1) {
      for (const line of meanwhile) await write(chat, line);
    }
    if (replies || tireless || returns) {
      const file = asked.at(-1)!.match(/internal:\/\/media\/[^"\\]+/)?.[0];
      const call = replies
        ? respond(replies[asked.length - 1])
        : returns
        ? asked.length === 1
          ? { name: "crm__ledger", arguments: "{}" }
          : respond(file ? ["Your ledger:", { file }] : [ANSWER])
        : offered(asked.at(-1)!).includes("calculator")
        ? { name: "calculator", arguments: '{"expression":"1+1"}' }
        : respond([ANSWER]);
      const id = `call-${asked.length}`;
      return {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id, type: "function", function: call }],
        },
        // the same, as the Responses API has it
        ...call,
        type: "function_call",
        call_id: id,
      };
    }
    if (asked.length > 1 || !tools) {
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
      asked.push(await request.text());
      if (others) {
        await client
          .from("agents")
          .update({ issue: { failures: others, error: "No answer" } })
          .eq("id", chat.agent)
          .throwOnError();
      }
      const message = refusals[asked.length - 1];
      if (message) {
        return Response.json({ error: { message } }, { status: 401 });
      }
      const takes = pace[asked.length - 1] ?? 0;
      if (takes === "busy") {
        return Response.json({ error: { message: "Busy" } }, { status: 503 });
      }
      await new Promise((done) => setTimeout(done, takes));
      const given = await answer(chat) as object;
      return Response.json({
        id: "an-answer",
        model: "made-up",
        ...(protocol === "responses"
          ? { object: "response", created_at: 0, output: [given] }
          : {
            object: "chat.completion",
            created: 0,
            choices: [{ index: 0, ...given }],
          }),
      });
    },
  );

  const crm = returns && toolServer(returns);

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
            protocol,
            response_delay_seconds: 0,
            multi_message_response: Boolean(replies || returns),
            tools: [
              { provider: "local", type: "function", name: "calculator" },
              ...(crm
                ? [{
                  provider: "local",
                  type: "mcp",
                  label: "crm",
                  config: { url: `http://127.0.0.1:${crm.addr.port}/mcp` },
                }]
                : []),
            ],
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
      peer: local ? [agent.id, member.id].sort().join(":") : contact,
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

    if (extra) {
      await client
        .from("conversations")
        .update({ extra })
        .eq("id", rows[0].conversation_id)
        .throwOnError();
    }

    if (replies) {
      const { error } = await client.storage.from("media")
        .upload(menu, new Blob(["menu"], { type: "image/jpeg" }));
      if (error) throw error;
    }
    if (unreadable) {
      globalThis.fetch = (input, init) =>
        String(input).includes("/rest/v1/objects?")
          ? Promise.resolve(Response.json(unreadable, { status: 500 }))
          : fetch(input, init);
    }

    const incoming = rows.findLast((row) =>
      local ? row.agent_id === member.id : row.sender_address === contact
    )!;

    if (calls) {
      // armed, which puts its call on record
      await client
        .from("messages")
        .update({ status: { pending: new Date().toISOString() } })
        .eq("id", incoming.id)
        .throwOnError();
    }
    const issues: (Json | null)[] = [];
    for (const attempt of calls ?? Array(refusals.length + 1).fill(undefined)) {
      await agentClient(incoming, attempt);
      const { data } = await client
        .from("agents")
        .select("issue")
        .eq("id", agent.id)
        .single()
        .throwOnError();
      issues.push(data.issue);
    }

    const { data: said } = await client
      .from("messages")
      .select("content")
      .eq("organization_id", organization_id)
      .eq("agent_id", agent.id)
      .order("timestamp")
      .throwOnError();

    return { asked, said: said.map(({ content }) => content as Said), issues };
  } finally {
    globalThis.fetch = fetch;
    await model.shutdown();
    await crm?.shutdown();
    if (replies) await client.storage.from("media").remove([menu]);
    if (returns) {
      const made = `organizations/${organization_id}/artifacts`;
      const { data } = await client.storage.from("media").list(made);
      if (data?.length) {
        await client.storage.from("media")
          .remove(data.map(({ name }) => `${made}/${name}`));
      }
    }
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

/** The names of the tools a request offers the model, in either protocol. */
function offered(request: string): string[] {
  const { tools = [] } = JSON.parse(request) as {
    tools?: { name?: string; function?: { name: string } }[];
  };
  return tools.map((tool) => (tool.function?.name ?? tool.name)!);
}

/** How often the model was asked, and how many answers went out. */
async function after(lines: Line[], options?: Options) {
  const { asked, said } = await run(lines, options);

  return {
    asked: asked.length,
    answers: said.filter(({ text }) => text === ANSWER).length,
  };
}

/**
 * What went out of these replies, and what the agent was left with instead, in
 * each protocol. A file goes by its name.
 */
async function replying(
  replies: Reply[],
  { unreadable }: Pick<Options, "unreadable"> = {},
) {
  const results = [];

  for (const protocol of ["chat_completions", "responses"] as const) {
    const { asked, said } = await run(
      [["contact", 0]],
      { replies, unreadable, protocol },
    );
    const named = (text?: string) =>
      text?.replace(/internal:\S+\/files\//g, "");

    results.push({
      sent: said.filter(({ internal }) => !internal)
        .map(({ text, file }) => named(file?.uri) ?? text),
      kept: said.filter(({ internal }) => internal)
        .map(({ text }) => named(text)),
      // whether the model was told, the last time it was asked
      asked: asked.length,
      told: asked.at(-1)!.includes("There is no file internal://media/"),
    });
  }

  deepStrictEqual(results[0], results[1]);

  return results[0];
}

/**
 * What the model is told of what its tool returned, what the agent's row of it
 * keeps and what goes out after it, in each protocol. A stored file goes by
 * STORED.
 */
async function handing(...returns: Json[]) {
  const results = [];

  for (const protocol of ["chat_completions", "responses"] as const) {
    const { asked, said } = await run([["contact", 0]], { returns, protocol });
    const { messages, input } = JSON.parse(asked.at(-1)!) as Record<
      string,
      { role?: string; type?: string; content: string; output: string }[]
    >;
    const result = {
      asked: asked.length,
      told: (messages ?? input)
        .filter(({ role, type }) =>
          role === "tool" || type === "function_call_output"
        )
        .map(({ content, output }) => JSON.parse(content ?? output)),
      kept: said.filter(({ internal, tool }) =>
        internal && tool?.event === "result"
      ).map(({ data, artifacts }) => ({ data, artifacts })),
      sent: said.filter(({ internal }) => !internal)
        .map(({ text, file }) => file ?? text),
    };

    results.push(JSON.parse(
      JSON.stringify(result)
        .replace(/internal:\/\/media\/[^"]+\/artifacts\/[^"]+/g, STORED),
    ));
  }

  deepStrictEqual(results[0], results[1]);

  return results[0];
}

const STORED = "the stored file";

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

test("it leaves WhatsApp's own bots to the members", async () => {
  deepStrictEqual(
    await after([["contact", 0]], { contact: META_AI }),
    { asked: 0, answers: 0 },
  );
});

test("it stops answering a message that keeps coming", async () => {
  /** They say it so many times, and the agent answers all but the last. */
  const talk = (by: Line[0], times: number): Line[] =>
    Array.from({ length: times }, (_, n): Line[] => [
      [by, n * 10 - 60],
      ["agent", n * 10 - 55],
    ]).flat().slice(0, -1);

  const what = async (lines: Line[]) => {
    const { asked, said } = await run(lines);
    return {
      asked: asked.length,
      told:
        said.filter(({ text, internal }) => internal && text === KEEPS_COMING)
          .length,
    };
  };

  for (
    const lines of [
      talk("bot", 4),
      // something else
      [...talk("bot", 5), ["contact", 0]],
      // a word people say often
      talk("contact", 6),
      // not in minutes
      [["bot", -900], ["bot", -890], ["bot", -880], ["bot", -870], ["bot", 0]],
      // not the same person
      [...talk("another's bot", 5), ["bot", 0]],
    ] as Line[][]
  ) {
    deepStrictEqual(await what(lines), { asked: 1, told: 0 }, says(lines));
  }

  deepStrictEqual(await what(talk("bot", 5)), { asked: 0, told: 1 });
  // the members know
  deepStrictEqual(
    await what([...talk("bot", 5), ["told", -15], ["bot", 0]]),
    { asked: 0, told: 1 },
  );
});

test("it answers a message once, however many of its calls arrive", async () => {
  const lines: Line[] = [["contact", 0]];

  // both; and only the second, the first being lost
  for (const calls of [[1, 2], [2]]) {
    deepStrictEqual(await after(lines, { calls }), { asked: 1, answers: 1 });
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

test("it writes again, once, an answer with a file that isn't there", async () => {
  const gone = ["Our menu:", { file: "gone.jpg" }];
  const why =
    "There is no file gone.jpg: name one that exists, or answer without it.\n" +
    "What it said:\nOur menu:\n(document)";

  deepStrictEqual(
    await replying([gone, ["Our menu:", { file: "menu.jpg" }]]),
    { sent: ["Our menu:", "menu.jpg"], kept: [why], asked: 2, told: true },
  );
  deepStrictEqual(
    await replying([gone, gone]),
    { sent: [], kept: [why, why], asked: 2, told: true },
  );
});

test("a file its tool returns is the agent's, to send or not", async () => {
  const pdf = {
    type: "resource",
    resource: {
      uri: "file:///reports/Libro%20mayor.pdf?client=42",
      mimeType: "application/pdf",
      blob: btoa("%PDF-1.7"),
    },
  };
  const named = { mime_type: "application/pdf", name: "Libro mayor.pdf" };
  const given = { file_uri: STORED, ...named };
  const file = { uri: STORED, size: 8, ...named };
  const artifacts = [{ type: "file", kind: "document", file }];

  deepStrictEqual(await handing(pdf), {
    asked: 2,
    told: [given],
    kept: [{ data: given, artifacts }],
    sent: ["Your ledger:", file],
  });

  // with more beside it, it is still one result
  const note = { type: "text", text: "The ledger of client 42" };
  const data = { content: [note.text, given] };
  deepStrictEqual(await handing(note, pdf), {
    asked: 2,
    told: [data],
    kept: [{ data, artifacts }],
    sent: ["Your ledger:", file],
  });
});

test("a tool's image, text file and nothing at all reach the agent", async () => {
  const image = { type: "image", mimeType: "image/png", data: btoa("PNG") };
  const png = { file_uri: STORED, mime_type: "image/png" };
  const { told, kept: [{ artifacts: [{ kind }] }] } = await handing(image);
  deepStrictEqual({ told, kind }, { told: [png], kind: "image" });

  const csv = { uri: "file:///dues.csv", mimeType: "text/csv", text: "a,b" };
  const { told: [dues] } = await handing({ type: "resource", resource: csv });
  deepStrictEqual(dues, {
    file_uri: STORED,
    mime_type: "text/csv",
    name: "dues.csv",
    text: "a,b",
  });

  deepStrictEqual(await handing(), {
    asked: 2,
    told: [{ content: [] }],
    kept: [{ data: { content: [] } }],
    sent: [ANSWER],
  });
});

test("it is asked once more for an answer that can't be read", async () => {
  const told = false;
  const unread = (why: string) => `The model's answer can't be read: ${why}`;

  for (
    const [broken, why] of [
      ['{"messages":[{"type":"text","text":"It\\\'s open"}]}', "Bad escaped"],
      ['{"messages":[{"type":"text","te', "Unterminated string"],
      ['{"messages":{"type":"text","text":"Open"}}', "list.filter is not"],
    ]
  ) {
    deepStrictEqual(
      await replying([broken, ["It's open"]]),
      { sent: ["It's open"], kept: [], asked: 2, told },
      broken,
    );

    const { kept: [note, ...more], ...rest } = await replying([broken, broken]);
    deepStrictEqual(
      { ...rest, more, note: note?.slice(0, unread(why).length) },
      { sent: [], asked: 2, told, more: [], note: unread(why) },
      broken,
    );
  }
});

test("it is not asked again when it chose to say nothing", async () => {
  for (
    const nothing of [
      '{"messages":[]}',
      '{"messages":"[]"}',
      '{"messages":""}',
      '{"messages":null}',
      '{"messages":[{"type":"text","text":" "}]}',
      "{}",
      "",
    ]
  ) {
    deepStrictEqual(
      await replying([nothing]),
      { sent: [], kept: [], asked: 1, told: false },
      nothing,
    );
  }
});

test("on its last step it can only answer", async () => {
  for (const protocol of ["chat_completions", "responses"] as const) {
    const { asked, said } = await run(
      [["contact", 0]],
      { tireless: true, protocol },
    );

    deepStrictEqual(
      {
        offered: asked.map(offered),
        told: asked.map((request) => request.includes("last_step")),
        sent: said.filter(({ internal }) => !internal).map(({ text }) => text),
      },
      {
        offered: [...Array(9).fill(["calculator"]), ["respond"]],
        told: [...Array(9).fill(false), true],
        sent: [ANSWER],
      },
      protocol,
    );
  }
});

test("its provider's failures are counted until it answers", async () => {
  for (const protocol of ["chat_completions", "responses"] as const) {
    const { issues } = await run(
      [["contact", 0]],
      {
        protocol,
        refusals: ["No credits", "Wrong key: https://example.com/keys?key=abc"],
      },
    );

    deepStrictEqual(
      issues,
      [
        { failures: 1, error: "401 No credits" },
        { failures: 2, error: "401 Wrong key: https://example.com/keys" },
        null,
      ],
      protocol,
    );
  }
});

test("failures elsewhere while it was waiting are counted too", async () => {
  const { issues } = await run(
    [["contact", 0]],
    { refusals: ["No credits"], others: 2 },
  );

  deepStrictEqual(issues, [{ failures: 3, error: "401 No credits" }, null]);
});

test("a slow model gets one long wait, and a busy one is asked again", async () => {
  const { timeout } = AbortSignal;
  // a hundred times faster: 1.5 seconds for an answer
  AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms / 100);

  try {
    for (const protocol of ["chat_completions", "responses"] as const) {
      const cases: [Options["pace"], number, string][] = [
        [[600], 1, ANSWER],
        [["busy", 400], 2, ANSWER],
        [[2500], 1, "Request timed out."],
      ];
      for (const [pace, times, text] of cases) {
        const { asked, said } = await run([["contact", 0]], {
          protocol,
          pace,
          replies: [[ANSWER], [ANSWER]],
        });
        deepStrictEqual(
          [asked.length, said.map((row) => row.text)],
          [times, [text]],
          `${protocol}: ${pace}`,
        );
      }
    }
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test("a file that can't be looked for is not one that isn't there", async () => {
  const message = "canceling statement due to statement timeout";

  deepStrictEqual(
    await replying([["Our menu:", { file: "menu.jpg" }]], {
      unreadable: { code: "57014", message },
    }),
    { sent: [], kept: [message], asked: 1, told: false },
  );
});

test("it is quiet in a group that takes only its admins' messages", async () => {
  const contact = "123456789@g.us";
  const cases: [ConversationExtra, number][] = [
    [{ announce: true, admin: false }, 0],
    [{ announce: true, admin: true }, 1],
    [{ announce: false, admin: false }, 1],
  ];

  for (const [extra, times] of cases) {
    deepStrictEqual(
      await after([["contact", 0]], { contact, extra }),
      { asked: times, answers: times },
      JSON.stringify(extra),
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
