// What becomes of a request to the database whose connection drops: a read is
// made again, by the library, and a write is not, since it may have landed.
import { deepStrictEqual } from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

const { test } = Deno;

/** A client whose first request finds no answer, and how many it makes. */
function dropped() {
  const made: string[] = [];

  const client = createClient("http://database.invalid", "a-key", {
    auth: { persistSession: false },
    global: {
      fetch: (_input, init) => {
        made.push(init?.method ?? "GET");
        return made.length === 1
          ? Promise.reject(new TypeError("connection reset"))
          : Promise.resolve(Response.json([{ id: 1 }]));
      },
    },
  });

  return { client, made };
}

test("a read whose connection drops is made again", async () => {
  const { client, made } = dropped();
  const { data } = await client.from("messages").select("id").throwOnError();

  deepStrictEqual(data, [{ id: 1 }]);
  deepStrictEqual(made, ["GET", "GET"]);
});

test("a write whose connection drops is not", async () => {
  const { client, made } = dropped();
  const { error } = await client.from("messages").insert({ id: 1 });

  deepStrictEqual(error?.message, "TypeError: connection reset");
  deepStrictEqual(made, ["POST"]);
});
