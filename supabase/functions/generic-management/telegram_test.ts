// What Telegram's sessions have that WhatsApp Web's don't: a pairing in steps, a
// number apart from the account's address, and an account the platform bans or
// freezes. What both have is in index_test.ts.
//
// It runs the function on a real database, as that one does, and is skipped
// without it.
import { deepStrictEqual } from "node:assert/strict";
import { createUnsecureClient, type Json } from "../_shared/supabase.ts";

type Row = Record<string, Json>;

const TOKEN = "a-token-of-the-tests";

/** What the bridge was asked, and what it answers. */
let asked: { call: string; body: Json }[] = [];
let answer: () => Response = () => Response.json({});

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads. */
async function management() {
  if (handler) return handler;

  const serve = Deno.serve;
  const bridge = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const { pathname } = new URL(request.url);
      const body = await request.text();
      asked.push({
        call: `${request.method} ${pathname}`,
        body: body ? JSON.parse(body) : null,
      });
      return answer();
    },
  );
  bridge.unref();
  Deno.env.set("TELEGRAM_URL", `http://127.0.0.1:${bridge.addr.port}`);
  Deno.env.set("TELEGRAM_TOKEN", TOKEN);
  // Any key opens the API: who asks is in the token beside it.
  Deno.env.set(
    "SUPABASE_ANON_KEY",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  Deno.serve = ((given: typeof handler) => {
    handler = given;
  }) as unknown as typeof Deno.serve;
  await import("./index.ts");
  Deno.serve = serve;

  return handler;
}

/** An organization with a member who can ask for its sessions, and what `run`
 * does with it. */
async function organization(
  run: (organization: {
    organization_id: string;
    /** The member's agent. */
    agent_id: string;
    /** The account's user id, not connected yet. */
    address: string;
    /** Asks a route of the function as the member. */
    ask: (
      method: string,
      path: string,
      body?: Json | string,
    ) => Promise<{ status: number; body: Row }>;
    /** Says a word of the account's session, as the bridge does. */
    say: (event: string, extra?: Row) => Promise<void>;
    account: () => Promise<{ status: string; issue: Json; extra: Row }>;
    logs: () => Promise<string[]>;
  }) => Promise<void>,
) {
  const client = createUnsecureClient();
  const address = `7${Math.floor(1e8 + Math.random() * 9e8)}`;
  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Telegram" })
    .select("id")
    .single()
    .throwOnError();
  const login = {
    email: `${crypto.randomUUID()}@example.com`,
    password: crypto.randomUUID(),
  };
  const { data: { user } } = await client.auth.admin.createUser({
    ...login,
    email_confirm: true,
  });

  try {
    const { data: { id: agent_id } } = await client
      .from("agents")
      .insert({
        organization_id,
        user_id: user!.id,
        name: "Ana",
        role: "member",
      })
      .select("id")
      .single()
      .throwOnError();
    // signed in on a client of its own, which goes on as them
    const { data: { session } } = await createUnsecureClient().auth
      .signInWithPassword(login);
    const take = await management();
    asked = [];

    const post = async (
      method: string,
      path: string,
      token: string,
      body?: Json | string,
    ) => {
      const response = await take(
        new Request(`http://localhost/telegram-management${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}` },
          ...(body !== undefined && {
            body: typeof body === "string" ? body : JSON.stringify(body),
          }),
        }),
      );
      return { status: response.status, body: await response.json() as Row };
    };

    await run({
      organization_id,
      agent_id,
      address,
      ask: (method, path, body) =>
        post(method, path, session!.access_token, body),
      say: async (event, extra) => {
        const { status } = await post("POST", "/sessions/events", TOKEN, {
          event,
          organization_id,
          address,
          ...(extra && { extra }),
        });
        deepStrictEqual(status, 200);
      },
      account: async () => {
        const { data } = await client
          .from("organizations_addresses")
          .select("status, issue, extra")
          .eq("organization_id", organization_id)
          .eq("service", "telegram")
          .eq("address", address)
          .single()
          .throwOnError();
        return data as { status: string; issue: Json; extra: Row };
      },
      logs: async () => {
        const { data } = await client
          .from("logs")
          .select("message")
          .eq("organization_id", organization_id)
          .throwOnError();
        return data.map(({ message }) => message);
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
    await client.auth.admin.deleteUser(user!.id);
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

/** What is written to the console while `run` does its work. */
async function logged(run: () => Promise<void>): Promise<string> {
  const { log, info, warn, error } = console;
  const lines: string[] = [];
  const keep = (...said: unknown[]) => lines.push(Deno.inspect(said));
  Object.assign(console, { log: keep, info: keep, warn: keep, error: keep });
  try {
    await run();
  } finally {
    Object.assign(console, { log, info, warn, error });
  }
  return lines.join("\n");
}

test("a member pairs their own account, with no history asked for", () =>
  organization(async ({ organization_id, agent_id, ask }) => {
    const state = {
      session_id: "p1",
      status: "needs_code",
      code: { type: "app", next_type: "sms", length: 5, timeout: 60 },
    };
    answer = () => Response.json(state);

    const answered = await ask("POST", "/sessions", {
      organization_id,
      agent_id,
      phone_number: "+54 9 11 5555-1234",
    });
    // the bridge's own words
    deepStrictEqual(answered, { status: 200, body: state });

    const [{ call, body }] = asked;
    // the bridge reads no history at a pairing, so this one says nothing
    const { history_since: _since, ...pairing } = body as Row;
    deepStrictEqual([call, pairing], ["POST /sessions", {
      owner: organization_id,
      phone_number: "+54 9 11 5555-1234",
      agent_id,
      webhook_url: `${
        Deno.env.get("SUPABASE_URL")
      }/functions/v1/telegram-webhook/${organization_id}`,
      limit: 1,
    }]);

    // the organization's own is an admin's to pair
    deepStrictEqual(
      (await ask("POST", "/sessions", { organization_id })).status,
      403,
    );
  }));

test("a pairing goes on by its steps, whose secrets are kept nowhere", () =>
  organization(async ({ organization_id, ask }) => {
    const path = `/sessions/pending/p1?organization_id=${organization_id}`;
    answer = () => Response.json({ session_id: "p1", status: "paired" });

    const written = await logged(async () => {
      for (
        const step of [
          { code: "24680" },
          { password: "open sesame" },
          { resend: true },
        ]
      ) {
        asked = [];
        deepStrictEqual(await ask("POST", path, { ...step, more: 1 }), {
          status: 200,
          body: { session_id: "p1", status: "paired" },
        });
        deepStrictEqual(asked, [{
          call: "POST /sessions/pending/p1",
          body: step,
        }]);
      }

      asked = [];
      for (const body of ['password="open sesame"', "null"]) {
        const { status } = await ask("POST", path, body);
        deepStrictEqual([status, asked], [400, []]);
      }

      answer = () =>
        Response.json({ code: "password_invalid", message: "Wrong password" }, {
          status: 422,
        });
      await ask("POST", path, { password: "open sesame" });
    });
    deepStrictEqual(/24680|sesame/.test(written), false);
  }));

test("a step refused says what for, apart from a failure of the bridge", () =>
  organization(async ({ organization_id, ask }) => {
    const path = `/sessions/pending/p1?organization_id=${organization_id}`;

    for (
      const [status, body, heard] of [
        [422, { code: "code_invalid", message: "Wrong code" }, 422],
        [422, { code: "password_invalid", message: "Wrong password" }, 422],
        [400, { code: "invalid", message: "One of code or password" }, 400],
        [409, { code: "not_awaiting", message: "Not waiting for it" }, 409],
        [429, {
          code: "rate_limited",
          message: "Too soon",
          retry_after: 42,
        }, 429],
        [501, { code: "unsupported", message: "No steps" }, 501],
        [404, { code: "unknown_pairing", message: "No such pairing" }, 404],
        [500, { code: "internal", message: "Broken" }, 502],
      ] as const
    ) {
      answer = () => Response.json(body, { status });
      const answered = await ask("POST", path, { code: "24680" });
      deepStrictEqual([answered.status, answered.body.cause], [heard, body]);
    }
  }));

test("a pairing connects the account by its id, its number apart", () =>
  organization(async ({ address, say, account }) => {
    answer = () =>
      Response.json({ state: "connected", phone: "5491155551234" });
    await say("connected", { device: "1234567890" });

    const { status, extra: { paired_at: _paired, ...extra } } = await account();
    deepStrictEqual([status, extra], ["connected", {
      device: "1234567890",
      phone_number: "5491155551234",
    }]);
    deepStrictEqual(asked.map(({ call }) => call.split("@")[0]), [
      `GET /sessions/${address}`,
    ]);
  }));

test("a banned account is disconnected, and says why", () =>
  organization(async ({ say, account, logs }) => {
    answer = () => Response.json({ state: "connected" });
    await say("connected", { device: "1234567890" });
    await say("banned", { reason: "USER_DEACTIVATED_BAN" });

    const { status, issue } = await account();
    deepStrictEqual([status, (issue as Row).reason], [
      "disconnected",
      "banned",
    ]);
    deepStrictEqual(await logs(), ["Telegram banned the account"]);
  }));

test("a frozen account stays connected, until Telegram lifts it", () =>
  organization(async ({ say, account, logs }) => {
    answer = () => Response.json({ state: "connected" });
    await say("connected", { device: "1234567890" });
    await say("restricted");

    const now = async () => {
      const { status, issue } = await account();
      return [status, (issue as Row | null)?.reason];
    };
    deepStrictEqual(await now(), ["connected", "restricted"]);
    deepStrictEqual(await logs(), [
      "Telegram froze the account: it receives, and cannot send",
    ]);

    // back after a drop, it is still frozen
    answer = () => Response.json({ state: "restricted" });
    await say("connected");
    deepStrictEqual(await now(), ["connected", "restricted"]);

    answer = () => Response.json({ state: "connected" });
    await say("connected");
    deepStrictEqual(await now(), ["connected", undefined]);
  }));
