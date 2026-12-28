// What of the merge needs no database. That it leaves what the database would is
// told by the webhook's own tests (../generic-webhook/index_test.ts).
//
//   cd supabase/functions && deno test _shared
import { deepStrictEqual, ok } from "node:assert/strict";
import { mergeRepeats } from "./merge_patch.ts";

type Row = { id: string; status?: Record<string, unknown> };

const merged = (rows: Row[]) => mergeRepeats(rows, (row) => row.id, ["status"]);

const AT = "2026-01-05T10:00:00+00:00";

// A live message has no status, and one named would be written as null.
Deno.test("a column that no row has stays out", () => {
  deepStrictEqual(merged([{ id: "m1" }, { id: "m1" }]), [{ id: "m1" }]);
});

Deno.test("the rows given are left as they are", () => {
  const rows = () => [
    { id: "m1", status: { read: { ana: AT } } },
    { id: "m1", status: { read: { bruno: AT }, delivered: { bruno: AT } } },
    { id: "m1", status: { delivered: { ana: AT } } },
  ];
  const given = rows();

  deepStrictEqual(merged(given), [{
    id: "m1",
    status: {
      read: { ana: AT, bruno: AT },
      delivered: { ana: AT, bruno: AT },
    },
  }]);
  deepStrictEqual(given, rows());
});

// Supabase stops a function at 2 s of CPU. This takes some 30 ms, and took
// seconds when each receipt copied the readers before it.
Deno.test("a thousand people read five messages", () => {
  const receipts: Row[] = [];
  for (let reader = 0; reader < 1000; reader++) {
    for (const key of ["delivered", "read"]) {
      for (let message = 0; message < 5; message++) {
        const status = { [key]: { [`reader ${reader}`]: AT } };
        receipts.push({ id: `m${message}`, status });
      }
    }
  }

  const start = performance.now();
  const rows = merged(receipts);
  const took = performance.now() - start;

  deepStrictEqual(
    rows.map(({ status }) => Object.keys(status!.read as object).length),
    [1000, 1000, 1000, 1000, 1000],
  );
  ok(took < 1000, `${Math.round(took)} ms`);
});

// Deno has no `__proto__` accessor, and Supabase's runtime does.
Deno.test("a key named __proto__ reaches no other object", () => {
  Object.defineProperty(Object.prototype, "__proto__", {
    configurable: true,
    get() {
      return Object.getPrototypeOf(this);
    },
    set(prototype) {
      Object.setPrototypeOf(this, prototype);
    },
  });

  try {
    merged([
      { id: "m1", status: { sent: AT } },
      { id: "m1", status: JSON.parse(`{ "__proto__": { "read": "${AT}" } }`) },
    ]);
    ok(!("read" in {}));
  } finally {
    delete (Object.prototype as { read?: string }).read;
    Reflect.deleteProperty(Object.prototype, "__proto__");
  }
});
