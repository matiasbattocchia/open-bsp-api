// An account that connects has its metrics read by the service's metrics
// function, which answers only to the service role key.
//
//   deno test --allow-env _shared/connections_test.ts
import { deepStrictEqual } from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { readFirstMetrics } from "./connections.ts";
import { type Database, isServiceRole } from "./supabase.ts";

/** One of each kind Supabase gives: a JWT, and a secret key. */
const KEYS = { jwt: "a.b.c", secret: "sb_secret_abc" };

for (const [kind, key] of Object.entries(KEYS)) {
  Deno.test({
    name: `a new account's metrics are asked for with the ${kind} key`,
    ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted",
    fn: async () => {
      const before = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", key);

      try {
        const asked: { path: string; allowed: boolean; body: unknown }[] = [];

        const client = createClient<Database>("http://project.invalid", key, {
          auth: { persistSession: false },
          global: {
            fetch: (input, init) => {
              asked.push({
                path: new URL(String(input)).pathname,
                allowed: isServiceRole(
                  new Headers(init?.headers).get("Authorization"),
                ),
                body: JSON.parse(String(init?.body)),
              });
              return Promise.resolve(new Response());
            },
          },
        });

        await readFirstMetrics(client, "tiktok", "an-org", "an-account");

        deepStrictEqual(asked, [{
          path: "/functions/v1/tiktok-metrics",
          allowed: true,
          body: {
            account: { organization_id: "an-org", address: "an-account" },
            days: 30,
          },
        }]);
      } finally {
        if (before === undefined) {
          Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
        } else {
          Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", before);
        }
      }
    },
  });
}
