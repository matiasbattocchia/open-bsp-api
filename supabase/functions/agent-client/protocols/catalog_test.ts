// The provider an agent runs on when it names none.
import { strictEqual } from "node:assert/strict";
import { agentProvider } from "./catalog.ts";

Deno.test("an agent with no provider, model or key runs on Anthropic", () => {
  strictEqual(agentProvider({}, undefined), "anthropic");
  strictEqual(
    agentProvider({ api_url: "", model: "" }, undefined),
    "anthropic",
  );
});

Deno.test("a key or a model with no provider is OpenAI's", () => {
  strictEqual(agentProvider({}, "a-key"), undefined);
  strictEqual(agentProvider({ model: "gpt-4.1" }, undefined), undefined);
  strictEqual(agentProvider({ api_url: "", model: "" }, "a-key"), undefined);
});

Deno.test("the provider an agent names is the one it runs on", () => {
  for (const api_url of ["openai", "groq", "https://llm.example.com/v1"]) {
    strictEqual(agentProvider({ api_url }, undefined), api_url);
    strictEqual(agentProvider({ api_url }, "a-key"), api_url);
  }
});
