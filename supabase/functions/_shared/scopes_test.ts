import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { askedScopes, splitScopes } from "./scopes.ts";

const ALL = ["basic", "messages", "publish", "insights"];

Deno.test("with no test scopes, every login asks for them all", () => {
  for (const named of [undefined, "", " , "]) {
    assertEquals(splitScopes(ALL, named), { scopes: ALL, test_scopes: [] });
  }
});

Deno.test("the test scopes are left to test accounts", () => {
  assertEquals(splitScopes(ALL, "insights, publish"), {
    scopes: ["basic", "messages"],
    test_scopes: ["publish", "insights"],
  });
});

Deno.test("a name no login asks for changes nothing", () => {
  assertEquals(splitScopes(ALL, "publihs"), { scopes: ALL, test_scopes: [] });
});

Deno.test("what an account granted, it was asked for", () => {
  assertEquals(
    askedScopes({
      requested_scopes: ["basic", "messages"],
      scopes: ["basic", "publish"],
    }),
    ["basic", "messages", "publish"],
  );
  assertEquals(askedScopes({ scopes: ["basic"] }), ["basic"]);
  assertEquals(askedScopes({}), undefined);
});
