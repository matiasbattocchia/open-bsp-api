//   cd supabase/functions && deno test _shared
import { deepStrictEqual } from "node:assert/strict";
import { startOf } from "./split_text.ts";

// An emoji takes two of the units a string counts.
Deno.test("a text is cut before an emoji, never through it", () => {
  deepStrictEqual(
    [3, 4, 5, 6].map((length) => startOf("new📦🔥", length)),
    ["new", "new", "new📦", "new📦"],
  );
});
