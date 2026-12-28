import { strictEqual } from "node:assert/strict";
import { isDatabaseUnavailable, isRefusal } from "./db_errors.ts";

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

/** As Storage answers what its database did, which is a 500 whatever it was. */
const stored = (code: string): Error =>
  Object.assign(new Error(`database error, code: ${code}`), {
    name: "StorageApiError",
    status: 500,
  });

const refusals: [string, unknown, boolean][] = [
  ["a NUL in a text", { code: "22P05", message: "unsupported" }, true],
  ["a check", { code: "23514", message: "violates check" }, true],
  ["a trigger's raise", { code: "P0001", message: "no" }, true],
  ["a text too large to index", { code: "54000", message: "row" }, true],
  ["the plan's cap", { code: "PT402", message: "Usage limit reached" }, true],
  ["a NUL in a file's name", stored("22P05"), true],
  ["a full storage plan", stored("PT402"), true],
  [
    "a column with nothing",
    {
      code: "23502",
      message:
        'null value in column "timestamp" of relation "messages" violates not-null constraint',
    },
    true,
  ],
  [
    "a trigger that does not know where the functions are",
    {
      code: "23502",
      message:
        'null value in column "url" of relation "http_request_queue" violates not-null constraint',
    },
    false,
  ],
  ["a key another row holds", { code: "23505", message: "deleting" }, false],
  ["a deadlock", { code: "40P01", message: "deadlock" }, false],
  ["a timeout", { code: "57014", message: "canceling" }, false],
  ["the gateway's page", { message: "<!DOCTYPE html>" }, false],
  ["a column of tomorrow", { code: "42703", message: "no column" }, false],
  ["a deadlock in Storage", stored("40P01"), false],
  ["no answer", new TypeError("fetch failed"), false],
  ["a closed connection", { code: "ECONNRESET", message: "reset" }, false],
];

for (const [name, error, expected] of refusals) {
  Deno.test(`isRefusal: ${name}`, () => {
    strictEqual(isRefusal(error), expected);
    // never both: a line that can land later is not passed
    strictEqual(isRefusal(error) && isDatabaseUnavailable(error), false);
  });
}
