import { strictEqual } from "node:assert/strict";
import { isDatabaseUnavailable } from "./db_errors.ts";

/** As `.throwOnError()` throws one. */
function thrown(error: { message: string; code?: string }): Error {
  return Object.assign(new Error(error.message), {
    name: "PostgrestError",
    code: error.code,
  });
}

const cases: [string, unknown, boolean][] = [
  [
    "a statement timed out",
    { code: "57014", message: "canceling statement due to statement timeout" },
    true,
  ],
  [
    "no connection for PostgREST",
    thrown({
      code: "PGRST003",
      message: "Timed out acquiring connection from connection pool.",
    }),
    true,
  ],
  [
    "no schema cache",
    thrown({
      code: "PGRST002",
      message: "Could not query the database for the schema cache. Retrying.",
    }),
    true,
  ],
  ["a deadlock", { code: "40P01", message: "deadlock detected" }, true],
  [
    "too many connections",
    { code: "53300", message: "sorry, too many clients already" },
    true,
  ],
  [
    "the gateway's timeout",
    thrown({ message: "upstream request timeout" }),
    true,
  ],
  ["the gateway's page", { message: "<!DOCTYPE html>" }, true],
  [
    "a row that repeats",
    { code: "23505", message: "duplicate key value" },
    false,
  ],
  [
    "a date it cannot read",
    thrown({ code: "22007", message: "invalid input syntax" }),
    false,
  ],
  [
    "one row expected",
    { code: "PGRST116", message: "Cannot coerce the result" },
    false,
  ],
  ["a body that is not JSON", new SyntaxError("Unexpected token"), false],
  ["a batch without its fields", new TypeError("x is undefined"), false],
  ["a string", "boom", false],
  ["nothing", null, false],
];

for (const [name, error, expected] of cases) {
  Deno.test(`isDatabaseUnavailable: ${name}`, () => {
    strictEqual(isDatabaseUnavailable(error), expected);
  });
}
