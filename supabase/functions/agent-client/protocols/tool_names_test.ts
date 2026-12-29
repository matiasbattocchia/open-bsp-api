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

/** What each protocol records of a call to `called`. */
async function recorded(tools: AgentTool[], called: string) {
  const answers = await Promise.all([
    new ChatCompletionsHandler(tools, context, client).processResponse({
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "call",
          type: "function",
          function: { name: called, arguments: "{}" },
        }],
      },
    } as unknown as ChatCompletionsResponse),
    new ResponsesHandler(tools, context, client).processResponse({
      output: [{
        type: "function_call",
        call_id: "call",
        name: called,
        arguments: "{}",
      }],
    } as unknown as ResponsesResponseWrapper),
  ]);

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
