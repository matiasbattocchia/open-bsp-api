import { deepStrictEqual } from "node:assert/strict";
import { describeQuota } from "./quota.ts";

Deno.test("a quota's way out: a plan, or the agents' own keys for AI credits", () => {
  const described = (product_id: string, name: string, kind: string) => {
    const { lines, action } = describeQuota(
      "Beta",
      { name, kind, unit: kind === "balance" ? "usd" : "count" },
      {
        product_id,
        interval: "lifetime",
        level: "capped",
        quantity: kind === "balance" ? 0 : 3,
        cap: kind === "balance" ? 0 : 3,
      },
      null,
      "https://app.test",
    );
    return [...lines, action.url];
  };

  deepStrictEqual(described("ai_credits", "AI Credits", "balance"), [
    "Beta has no AI Credits left.",
    "AI agents without their own API key stop replying.",
    "Add your AI provider's API key to each agent and it goes on answering, on any plan.",
    "https://app.test/agents",
  ]);
  deepStrictEqual(
    described("organizations_addresses", "Connections", "gauge"),
    [
      "Beta has used 3 of 3 connections.",
      "No more accounts can be connected.",
      "A higher plan raises the limit.",
      "https://app.test/settings/plans",
    ],
  );
});
