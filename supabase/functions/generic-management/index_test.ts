// What each of the bridge's words for a session leaves on its account.
//
// It runs the function on a real database, whose triggers write part of it, the
// bridge being a server of the test's. With the local stack up
// (`npx supabase start`):
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     SUPABASE_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
//     deno test --allow-env --allow-net generic-management
//
// Without them the tests are skipped.
import { deepStrictEqual } from "node:assert/strict";
import postgres from "postgres";
import { createUnsecureClient, type Json } from "../_shared/supabase.ts";

type Word = {
  event: string;
  extra?: Record<string, Json>;
  /** Whose session says it, when not the organization's: the other one's, or
   * each its own at once. */
  by?: "elsewhere" | "both";
};

/** What an admin of the organization asks of its account: how its session is, or
 * to disconnect it. */
type Ask = { admin: "GET" | "DELETE" };

/** An account as the test puts it, before the words. */
type Account = {
  status: "connected" | "disconnected";
  issue?: { reason: "logged_out" | "replaced" | "outdated" };
};

const TOKEN = "a-token-of-the-tests";

/** What the bridge was asked, and what it answers, one after another: 200 when
 * they run out. */
let asked: string[] = [];
let bridgeAnswers: number[] = [];

/** The last pairing the bridge was asked for, and by which contract. */
let pairing: Record<string, unknown> = {};

/** The answers to the words, by the session that said each. The bridge ends no
 * session before it has this one's, or gives up on it. */
const answering = new Map<string, Promise<Response>>();

/** What the function left for after its answer, as on the deployed runtime. */
const background: Promise<unknown>[] = [];
(globalThis as Record<string, unknown>).EdgeRuntime = {
  waitUntil: (work: Promise<unknown>) => background.push(work),
};

/** What is done while the function waits to ask the bridge again. The test does
 * not wait: it notes how long the function would. */
let meanwhile = async () => {};
const { setTimeout } = globalThis;
globalThis.setTimeout = ((...call: Parameters<typeof setTimeout>) => {
  const [run, ms] = call;
  if (ms !== 5_000 && ms !== 15_000) return setTimeout(...call);
  asked.push(`${ms / 1000} s later`);
  meanwhile().then(run as () => void);
}) as typeof setTimeout;

let handler: (request: Request) => Promise<Response>;

/** The function's handler, which it gives to Deno.serve as it loads, reading
 * where the bridge is. */
async function management() {
  if (handler) return handler;

  const serve = Deno.serve;
  const bridge = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const { pathname } = new URL(request.url);
      asked.push(`${request.method} ${pathname}`);
      const status = bridgeAnswers.shift() ?? 200;

      if (request.method === "POST") {
        const contract = request.headers.get("Bridge-Contract");
        pairing = { contract, ...await request.json() };
      }

      const answer = answering.get(pathname);
      if (request.method === "DELETE" && answer) {
        const { promise: gaveUp, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(() => {
          asked.push("gave up on the answer to a word");
          resolve();
        }, 1000);
        await Promise.race([answer, gaveUp]);
        clearTimeout(timer);
      }
      return Response.json({}, { status });
    },
  );
  bridge.unref();
  Deno.env.set("WHATSAPP_WEB_URL", `http://127.0.0.1:${bridge.addr.port}`);
  Deno.env.set("WHATSAPP_WEB_TOKEN", TOKEN);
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

/** A new admin of an organization: who they are, and the token they ask with. */
async function admin(organization_id: string) {
  const client = createUnsecureClient();
  const login = {
    email: `${crypto.randomUUID()}@example.com`,
    password: crypto.randomUUID(),
  };
  const { data: { user } } = await client.auth.admin.createUser({
    ...login,
    email_confirm: true,
  });
  await client
    .from("agents")
    .insert({ organization_id, user_id: user!.id, name: "Ana", role: "admin" })
    .throwOnError();

  // signed in on a client of its own, which goes on as them
  const { data: { session } } = await createUnsecureClient().auth
    .signInWithPassword(login);
  return { id: user!.id, token: session!.access_token };
}

/** Says the words of an account's session in turn, or asks what an admin does,
 * and answers what is left: the account and its log, the same number in another
 * organization, what the function answered and what it asked the bridge. */
async function after(words: (Word | Ask)[], before: {
  account?: Account;
  /** The number in another organization, or that one with no account of it. */
  elsewhere?: Account | "no account";
  /** Whether the organization is deleted before the words. */
  deleted?: boolean;
  /** How many other accounts the organization has connected. */
  others?: number;
  /** What is done just before the words. */
  first?: (address: string, organization_id: string) => Promise<void>;
  /** What the bridge answers when it is asked. */
  bridge?: number[];
  /** What is done while the function waits to ask the bridge again. */
  meanwhile?: (address: string, organization_id: string) => Promise<void>;
} = {}) {
  const client = createUnsecureClient();
  const address = `5550${Math.floor(Math.random() * 1e8)}`;
  const organizations: string[] = [];
  const users: string[] = [];

  const organization = async (account?: Account) => {
    const { data: { id } } = await client
      .from("organizations")
      .insert({ name: "Words" })
      .select("id")
      .single()
      .throwOnError();
    organizations.push(id);

    if (account) {
      await client
        .from("organizations_addresses")
        .insert({
          organization_id: id,
          service: "whatsapp-web",
          address,
          ...account,
        })
        .throwOnError();
    }
    return id;
  };

  const account = async (organization_id: string) => {
    const { data } = await client
      .from("organizations_addresses")
      .select("status, issue, extra")
      .eq("organization_id", organization_id)
      .eq("address", address)
      .maybeSingle()
      .throwOnError();
    return data;
  };

  try {
    const elsewhere = before.elsewhere && await organization(
      before.elsewhere === "no account" ? undefined : before.elsewhere,
    );
    const organization_id = await organization(before.account);

    for (let n = 0; n < (before.others ?? 0); n++) {
      await client
        .from("organizations_addresses")
        .insert({
          organization_id,
          service: "whatsapp-web",
          address: `${address}${n}`,
        })
        .throwOnError();
    }

    if (before.deleted) {
      await client
        .from("organizations")
        .delete()
        .eq("id", organization_id)
        .throwOnError();
    }

    const take = await management();
    const say = async (organization_id: string, word: Word) => {
      const session = `/sessions/${address}@${organization_id}`;
      const answer = take(
        new Request(
          "http://localhost/whatsapp-web-management/sessions/events",
          {
            method: "POST",
            headers: { Authorization: `Bearer ${TOKEN}` },
            body: JSON.stringify({ organization_id, address, ...word }),
          },
        ),
      );
      answering.set(session, answer);
      const response = await answer;
      answering.delete(session);
      await response.body?.cancel();
      return response.status;
    };
    const ask = async (method: Ask["admin"]) => {
      const { id, token } = await admin(organization_id);
      users.push(id);
      const response = await take(
        new Request(
          `http://localhost/whatsapp-web-management/sessions/${address}?organization_id=${organization_id}`,
          { method, headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      await response.body?.cancel();
      return response.status;
    };

    await before.first?.(address, organization_id);

    asked = [];
    bridgeAnswers = [...before.bridge ?? []];
    meanwhile = async () => await before.meanwhile?.(address, organization_id);
    const answers: number[] = [];
    for (const word of words) {
      if ("admin" in word) {
        answers.push(await ask(word.admin));
        await Promise.all(background.splice(0));
        continue;
      }

      const by = {
        elsewhere: [elsewhere!],
        both: [organization_id, elsewhere!],
      };
      answers.push(
        ...await Promise.all(
          (word.by ? by[word.by] : [organization_id])
            .map((speaker) => say(speaker, word)),
        ),
      );
      await Promise.all(background.splice(0));
    }

    const { data: logs } = await client
      .from("logs")
      .select("category, message")
      .eq("organization_id", organization_id)
      .throwOnError();

    return {
      answers,
      asked: asked.map((call) =>
        call
          .replace(address, "<number>")
          .replace(organization_id, "<organization>")
          .replace(elsewhere || "<none>", "<elsewhere>")
      ),
      address,
      account: await account(organization_id),
      elsewhere: elsewhere ? await account(elsewhere) : null,
      logs: logs.map((log) => `${log.category}: ${log.message}`),
    };
  } finally {
    // An organization with a connected account is not deleted.
    await client
      .from("organizations_addresses")
      .update({ status: "disconnected" })
      .in("organization_id", organizations)
      .throwOnError();
    await client
      .from("organizations")
      .delete()
      .in("id", organizations)
      .throwOnError();
    for (const id of users) await client.auth.admin.deleteUser(id);
  }
}

function test(name: string, run: () => Promise<void>) {
  Deno.test({
    name,
    ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted" ||
      !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
      !Deno.env.get("SUPABASE_DB_URL"),
    // the client and the bridge keep their connections open
    sanitizeResources: false,
    sanitizeOps: false,
    fn: run,
  });
}

const PAIRED: Word = {
  event: "connected",
  extra: { device_jid: "5550100:7@s.whatsapp.net" },
};
const RECONNECTED: Word = { event: "connected" };

test("a pairing asks for the organization's stream, an item a post", async () => {
  const client = createUnsecureClient();
  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Pairing" })
    .select("id")
    .single()
    .throwOnError();
  const { id, token } = await admin(organization_id);

  try {
    const take = await management();
    const response = await take(
      new Request("http://localhost/whatsapp-web-management/sessions", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ organization_id, history_days: 0 }),
      }),
    );
    await response.body?.cancel();

    deepStrictEqual([response.status, pairing], [200, {
      contract: "2",
      owner: organization_id,
      webhook_url: `${
        Deno.env.get("SUPABASE_URL")
      }/functions/v1/whatsapp-web-webhook/${organization_id}`,
      limit: 1,
      no_history: true,
    }]);
  } finally {
    await client.from("organizations").delete().eq("id", organization_id)
      .throwOnError();
    await client.auth.admin.deleteUser(id);
  }
});

test("a pairing connects the number, and takes it from another organization", async () => {
  const { address, account, elsewhere } = await after([PAIRED], {
    elsewhere: { status: "connected" },
  });

  const { paired_at, ...extra } = account!.extra as Record<string, Json>;
  deepStrictEqual([account?.status, account?.issue, extra], [
    "connected",
    null,
    { ...PAIRED.extra, phone_number: address },
  ]);
  // contract 1 does not tell when a word was said: it is as it comes
  deepStrictEqual(Date.now() - Date.parse(paired_at as string) < 5000, true);
  deepStrictEqual([elsewhere?.status, elsewhere?.issue], [
    "disconnected",
    { reason: "moved" },
  ]);
});

test("a number two organizations pair at once is connected in one, which keeps its session", async () => {
  for (let n = 0; n < 15; n++) {
    const { asked, account, elsewhere } = await after(
      [{ ...PAIRED, by: "both" }, { ...RECONNECTED, by: "both" }],
      { elsewhere: "no account" },
    );

    deepStrictEqual([account?.status, elsewhere?.status].sort(), [
      "connected",
      "disconnected",
    ]);
    const left = account?.status === "connected"
      ? "<elsewhere>"
      : "<organization>";
    const kept = account?.status === "connected"
      ? "<organization>"
      : "<elsewhere>";
    deepStrictEqual([...new Set(asked)].sort(), [
      `DELETE /sessions/<number>@${left}`,
      `GET /sessions/<number>@${kept}`,
    ]);
  }
});

test("a pairing that Postgres ends in a deadlock is taken", async () => {
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1 });
  let other: Promise<void> | undefined;

  const { answers, account } = await after([PAIRED], {
    account: { status: "disconnected" },
    // another holds the number's lock, and then wants the account's row
    first: async (address, organization_id) => {
      await sql`begin`;
      await sql`select pg_advisory_xact_lock(
        hashtextextended(${`whatsapp-web:${address}`}, 0))`;
      other = (async () => {
        await new Promise((done) => setTimeout(done, 300));
        await sql`select from organizations_addresses
          where organization_id = ${organization_id} for update`;
        await sql`commit`;
      })();
    },
  });
  await other;
  await sql.end();

  deepStrictEqual([answers, account?.status], [[200], "connected"]);
});

test("the session a number left ends, whenever it left", async () => {
  for (
    const elsewhere of [
      { status: "connected" },
      { status: "disconnected" },
    ] as const
  ) {
    const { answers, asked } = await after([PAIRED], { elsewhere });

    deepStrictEqual([answers, asked], [
      [200],
      ["DELETE /sessions/<number>@<elsewhere>"],
    ]);
  }

  const { asked } = await after([PAIRED, RECONNECTED]);
  deepStrictEqual(asked, []);
});

test("a session that could not be ended is when it reconnects", async () => {
  const { answers, asked, account } = await after(
    [PAIRED, { ...RECONNECTED, by: "elsewhere" }],
    { elsewhere: { status: "connected" }, bridge: [500] },
  );

  deepStrictEqual([answers, account?.status], [[200, 200], "connected"]);
  deepStrictEqual(asked, [
    "DELETE /sessions/<number>@<elsewhere>",
    "GET /sessions/<number>@<organization>",
    "DELETE /sessions/<number>@<elsewhere>",
  ]);
});

test("a refused pairing is ended again until it is gone", async () => {
  const ended = "DELETE /sessions/<number>@<organization>";
  for (
    const [bridge, expected] of [
      [[404], [ended]],
      [[500, 404], [ended, "5 s later", ended]],
      [[500, 500], [ended, "5 s later", ended, "15 s later", ended]],
    ] as [number[], string[]][]
  ) {
    const { answers, asked } = await after([PAIRED], { others: 3, bridge });

    deepStrictEqual([answers, asked], [[402], expected]);
  }
});

test("a refused pairing is not ended again once the number is connected", async () => {
  const { asked, account } = await after([PAIRED], {
    others: 3,
    bridge: [500],
    // a place is made, and the number paired again
    meanwhile: async (address, organization_id) => {
      const client = createUnsecureClient();
      await client
        .from("organizations_addresses")
        .update({ status: "disconnected" })
        .eq("organization_id", organization_id)
        .throwOnError();
      await client
        .from("organizations_addresses")
        .insert({ organization_id, service: "whatsapp-web", address })
        .throwOnError();
    },
  });

  deepStrictEqual(account?.status, "connected");
  deepStrictEqual(asked, [
    "DELETE /sessions/<number>@<organization>",
    "5 s later",
  ]);
});

test("a number's only session does not end, whoever has the number", async () => {
  for (const answer of [404, 500]) {
    const { answers, asked } = await after([RECONNECTED], {
      account: { status: "disconnected" },
      elsewhere: { status: "connected" },
      bridge: [answer],
    });

    deepStrictEqual([answers, asked], [
      [200],
      ["GET /sessions/<number>@<elsewhere>"],
    ]);
  }
});

test("a pairing that ends after its organization was deleted takes nothing", async () => {
  const { asked, account, elsewhere } = await after([PAIRED], {
    deleted: true,
    elsewhere: { status: "connected" },
  });

  deepStrictEqual([account?.status, elsewhere?.status], [
    "disconnected",
    "connected",
  ]);
  deepStrictEqual(asked, ["DELETE /sessions/<number>@<organization>"]);
});

test("an admin reaches their organization's session alone", async () => {
  const { answers, asked, account, elsewhere } = await after(
    [{ admin: "GET" }, { admin: "DELETE" }],
    {
      account: { status: "disconnected" },
      elsewhere: { status: "connected" },
    },
  );

  deepStrictEqual(answers, [200, 200]);
  deepStrictEqual(asked, [
    "GET /sessions/<number>@<organization>",
    "DELETE /sessions/<number>@<organization>",
  ]);
  deepStrictEqual([account?.status, elsewhere?.status], [
    "disconnected",
    "connected",
  ]);
});

test("an account is disconnected whatever the bridge answers", async () => {
  const ended = "DELETE /sessions/<number>@<organization>";
  for (
    const [bridge, expected] of [
      [[200], [ended]],
      [[404], [ended]],
      [[500, 200], [ended, "5 s later", ended]],
      [[500, 500, 500], [ended, "5 s later", ended, "15 s later", ended]],
    ] as [number[], string[]][]
  ) {
    const { answers, asked, account } = await after([{ admin: "DELETE" }], {
      account: { status: "connected" },
      bridge,
    });

    deepStrictEqual([answers, account?.status, asked], [
      [200],
      "disconnected",
      expected,
    ]);
  }
});

test("a disconnect leaves the number with the organization that has it", async () => {
  const { answers, account, elsewhere } = await after([{ admin: "DELETE" }], {
    account: { status: "disconnected" },
    elsewhere: { status: "connected" },
    bridge: [500, 500, 500],
  });

  deepStrictEqual([answers, account?.status, elsewhere?.status], [
    [200],
    "disconnected",
    "connected",
  ]);
});

test("a session its member left with the bridge down ends as it is back", async () => {
  // one that was down for what a reconnect mends does not connect either
  for (
    const account of [
      { status: "connected" },
      { status: "disconnected", issue: { reason: "replaced" } },
    ] as const
  ) {
    const left = await after([{ admin: "DELETE" }, RECONNECTED], {
      account,
      bridge: [500, 500, 500],
    });

    deepStrictEqual(
      [left.answers, left.account?.status, left.account?.issue],
      [[200, 200], "disconnected", null],
    );
    deepStrictEqual(left.asked.slice(-2), [
      "GET /sessions/<number>@<organization>",
      "DELETE /sessions/<number>@<organization>",
    ]);
  }
});

test("a pairing over the plan's connections is refused and logged out", async () => {
  const { answers, asked, account, logs } = await after([PAIRED], {
    others: 3,
    elsewhere: { status: "connected" },
  });

  deepStrictEqual([answers, account], [[402], null]);
  deepStrictEqual(asked, ["DELETE /sessions/<number>@<organization>"]);
  deepStrictEqual(logs, [
    "billing: Account not connected: the plan's connection limit is reached",
  ]);
});

test("a reconnect lifts what it mends alone", async () => {
  const connected = { status: "connected" } as const;
  const down = (reason: "logged_out" | "replaced" | "outdated") =>
    ({ status: "disconnected", issue: { reason } }) as const;

  for (
    const [before, elsewhere, status] of [
      [down("replaced"), undefined, "connected"],
      [down("outdated"), undefined, "connected"],
      [down("logged_out"), undefined, "disconnected"],
      [down("replaced"), connected, "disconnected"],
    ] as const
  ) {
    const { account } = await after([RECONNECTED], {
      account: before,
      elsewhere,
    });
    deepStrictEqual([before, account?.status], [before, status]);
  }
});

test("the words of a number moved to contract 2 leave it connected", async () => {
  const { account, logs } = await after([
    { event: "logged_out", extra: { cause: "replaced" } },
  ], { account: { status: "connected" } });

  deepStrictEqual([account?.status, logs], ["connected", []]);
});

test("a session gone down says why, once", async () => {
  for (
    const [event, reason, message] of [
      [
        "logged_out",
        "logged_out",
        "WhatsApp Web session logged out; re-pairing required",
      ],
      ["temporary_ban", "banned", "WhatsApp Web number temporarily banned"],
      [
        "replaced",
        "replaced",
        "WhatsApp Web session taken over by another connection; it reconnects when the bridge restarts",
      ],
      [
        "client_outdated",
        "outdated",
        "WhatsApp refuses the bridge's client as outdated; it reconnects once the bridge is upgraded",
      ],
    ]
  ) {
    const { account, logs } = await after([{ event }, { event }], {
      account: { status: "connected" },
    });

    // with no time of the word, which the stream's could not be compared with
    deepStrictEqual(account, {
      status: "disconnected",
      issue: { reason },
      extra: {},
    });
    deepStrictEqual(logs, [`session: ${message}`]);
  }
});

test("a ban says when it lifts", async () => {
  const { account } = await after([
    { event: "temporary_ban", extra: { code: 101, expire: 3600 } },
  ], { account: { status: "connected" } });

  const { until } = account!.issue as { until: string };
  const minutes = Math.round((Date.parse(until) - Date.now()) / 60_000);
  deepStrictEqual(minutes, 60);
});

test("each read of the account's profile replaces the one before", async () => {
  const first = {
    name: "Ana Pérez",
    username: "ana",
    profile: {
      about: "Open from nine",
      birthday: "--05-17",
      picture_id: "1",
      visibility: { personal: false },
    },
  };
  // its username, birthday, about and picture were taken off
  const profile = { about: "", picture_id: "" };
  const second = { name: "Ana", username: null, profile };
  // a bridge that doesn't read names
  const nameless = { profile };

  for (
    const [reads, kept] of [
      [[first], first],
      [[first, second], { name: "Ana", profile }],
      [[first, nameless], { name: "Ana Pérez", username: "ana", profile }],
      [[nameless], { profile }],
    ] as const
  ) {
    const { account } = await after(
      reads.map((extra) => ({ event: "profile", extra })),
      { account: { status: "connected" } },
    );
    deepStrictEqual(account!.extra, kept);
  }
});

test("the account's profile is kept, and other words change nothing", async () => {
  const profile = { about: "Open from nine", picture_id: "1" };

  const { answers, account, logs } = await after([
    { event: "profile", extra: { profile } },
    { event: "disconnected" },
    { event: "a_word_of_a_newer_bridge" },
  ], { account: { status: "connected" } });

  deepStrictEqual(answers, [200, 200, 200]);
  deepStrictEqual(account, {
    status: "connected",
    issue: null,
    extra: { profile },
  });
  deepStrictEqual(logs, []);
});
