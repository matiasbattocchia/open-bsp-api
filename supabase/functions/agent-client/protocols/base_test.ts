import { deepStrictEqual } from "node:assert/strict";
import { type AgentRowWithExtra, answerTimeout } from "./base.ts";

Deno.test("an agent's own delay leaves its model less time past a point", () => {
  const seconds = (response_delay_seconds?: number) =>
    answerTimeout({
      extra: { response_delay_seconds },
    } as AgentRowWithExtra) / 1000;

  deepStrictEqual(
    [undefined, 0, 40, 60, 120, 600].map(seconds),
    [150, 150, 150, 130, 70, 30],
  );
});
