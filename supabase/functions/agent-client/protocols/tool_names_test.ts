// The name a model calls a tool by, `<label>__<name>`, is read back as the
// label and the name it was made of, however the agent's owner wrote the label.
import { deepStrictEqual } from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AgentTool } from "../index.ts";
import { type RequestContext, sanitizeLabel } from "./base.ts";
import {
  ChatCompletionsHandler,
  type ChatCompletionsResponse,
} from "./chat-completions.ts";
import {
  ResponsesHandler,
  type ResponsesResponseWrapper,
} from "./responses.ts";

const LABELS = {
  "crm": "crm",
  "My CRM": "my_crm",
  "Atención": "atencion",
  "sales-2": "sales-2",
  // At its ends, and more than one in a row, what is no letter would read as
  // the `__` between the label and the name.
  "general attendant ": "general_attendant",
  " crm": "crm",
  "sales & support": "sales_support",
  "my__crm_": "my_crm",
};

const context = {
  agent: { id: "an-agent", extra: {} },
  conversation: {},
} as unknown as RequestContext;

const client = {} as SupabaseClient;

/** What each protocol makes of a call to `called`. */
function processed(tools: AgentTool[], called: string, input = "{}") {
  return Promise.all([
    new ChatCompletionsHandler(tools, context, client).processResponse({
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "call",
          type: "function",
          function: { name: called, arguments: input },
        }],
      },
    } as unknown as ChatCompletionsResponse),
    new ResponsesHandler(tools, context, client).processResponse({
      output: [{
        type: "function_call",
        call_id: "call",
        name: called,
        arguments: input,
      }],
    } as unknown as ResponsesResponseWrapper),
  ]);
}

/** What each protocol records of a call to `called`. */
async function recorded(tools: AgentTool[], called: string) {
  const answers = await processed(tools, called);

  return answers.map(({ messages }) => {
    const { tool } = messages![0].content as { tool: Record<string, string> };
    return { type: tool.type, label: tool.label, name: tool.name };
  });
}

Deno.test("a label holds no separator, nor half of one at its ends", () => {
  for (const [label, sanitized] of Object.entries(LABELS)) {
    deepStrictEqual(sanitizeLabel(label), sanitized, label);
  }
});

Deno.test("a tool is found by the name it is offered under", async () => {
  for (const written of Object.keys(LABELS)) {
    const label = sanitizeLabel(written);

    for (const name of ["status", "list__all", "_private"]) {
      const tool = { provider: "local", type: "sql", label, name };

      deepStrictEqual(
        await recorded([tool as unknown as AgentTool], `${label}__${name}`),
        Array(2).fill({ type: "sql", label, name }),
        `${written}: ${name}`,
      );
    }
  }
});

const inbox = {
  provider: "local",
  type: "mcp",
  label: "crm",
  name: "inbox",
} as unknown as AgentTool;

Deno.test("respond is the answer, with a server's label before it or its list written as text", async () => {
  const said = [
    { type: "text", text: "Hi" },
    { type: "text", text: " " },
    { type: "text", text: "We open at 9" },
  ];

  for (const called of ["respond", "crm__respond", "crm___respond"]) {
    for (const messages of [said, JSON.stringify(said)]) {
      const input = JSON.stringify({ messages });
      const answers = await processed([inbox], called, input);

      deepStrictEqual(
        answers.map(({ messages }) => messages!.map(({ content }) => content)),
        Array(2).fill(["Hi", "We open at 9"].map((text) => ({
          version: "1",
          type: "text",
          kind: "text",
          text,
        }))),
        `${called}: ${input}`,
      );
    }
  }
});

Deno.test("a server's own respond is a tool like any other", async () => {
  const respond = { ...inbox, name: "respond" } as AgentTool;

  deepStrictEqual(
    await recorded([inbox, respond], "crm__respond"),
    Array(2).fill({ type: "mcp", label: "crm", name: "respond" }),
  );
});
