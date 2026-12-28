//   cd supabase/functions && deno test _shared
import { deepStrictEqual, throws } from "node:assert/strict";
import { historyDays, historySince, keepSince } from "./history.ts";

type History = Parameters<typeof keepSince>[0];

/** The timestamp of a message sent so many days ago, as Meta writes it. */
const ago = (days: number) =>
  String(Math.floor(historySince(days).getTime() / 1000));

const message = (id: string, days: number) => ({ id, timestamp: ago(days) });

const kept = (value: unknown, days: number) => {
  keepSince(value as History, historySince(days));
  return value;
};

Deno.test("a request that names no days gets a month", () => {
  deepStrictEqual([undefined, null, 0, 90, 180].map(historyDays), [
    30,
    30,
    0,
    90,
    180,
  ]);
});

Deno.test("days that aren't a whole number of the range are refused", () => {
  for (const asked of [-1, 181, 1.5, NaN, "30", true, {}]) {
    throws(() => historyDays(asked), { status: 400 });
  }
});

Deno.test("a chat keeps its recent messages, and goes when it has none", () => {
  const recent = message("recent", 29);

  deepStrictEqual(
    kept({
      history: [{
        metadata: { phase: 1 },
        threads: [
          { id: "both", messages: [recent, message("old", 31)] },
          { id: "old", messages: [message("older", 170)] },
        ],
      }],
    }, 30),
    {
      history: [{
        metadata: { phase: 1 },
        threads: [{ id: "both", messages: [recent] }],
      }],
    },
  );
});

Deno.test("a declined history is left as it is", () => {
  const declined = () => ({ history: [{ errors: [{ code: 2593109 }] }] });
  deepStrictEqual(kept(declined(), 30), declined());
});

Deno.test("an old message's file goes, with the contact it names", () => {
  const contacts = [{ wa_id: "1" }];
  const sent = message("sent", 3);

  deepStrictEqual(kept({ contacts, message_echoes: [sent] }, 7), {
    contacts,
    messages: undefined,
    message_echoes: [sent],
  });
  deepStrictEqual(kept({ contacts, messages: [message("old", 8)] }, 7), {
    contacts: [],
    messages: [],
    message_echoes: undefined,
  });
});
