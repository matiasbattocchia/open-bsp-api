import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { Hono } from "@hono/hono";
import { loggable, readBody } from "./signup.ts";

Deno.test("the logs keep neither the code nor what opens the link", () => {
  assertEquals(
    loggable({
      ...{ waba_id: "1", history_days: 30 },
      code: "the-code",
      verify_token: "the-verify-token",
      token: "0f6b1c9a-1111-4000-8000-000000000000",
    }),
    { waba_id: "1", history_days: 30, token: "0f6b1c9a" },
  );
  assertEquals(loggable({ code: "the-code" }), {});
});

Deno.test("a body that is no JSON object is a 400", async () => {
  const app = new Hono();
  app.post("/", async (c) => c.json(await readBody(c)));

  const post = async (body?: string) => {
    const response = await app.request("/", { method: "POST", body });
    await response.body?.cancel();
    return response.status;
  };

  assertEquals(await post(), 400);
  assertEquals(await post("{"), 400);
  assertEquals(await post("null"), 400);
  assertEquals(await post('"text"'), 400);
  assertEquals(await post('{"token":"a"}'), 200);
});
