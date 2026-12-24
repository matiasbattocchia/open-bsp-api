import OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessage,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions";
import type {
  LocalToolInfo,
  MessageInsert,
  MessageRow,
  Part,
  ToolEventInfo,
  ToolInfo,
} from "../../_shared/supabase.ts";
import { isToolTrace } from "../../_shared/supabase.ts";
import {
  type AgentProtocolHandler,
  type AgentRowWithExtra,
  contextHeaders,
  failedTurnNote,
  inContext,
  normalizeToolName,
  type RequestContext,
  type ResponseContext,
} from "./base.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AgentTool } from "../index.ts";
import * as log from "../../_shared/logger.ts";
import { defaultModel } from "./catalog.ts";
import { getFileMetadata } from "../../_shared/media.ts";
import { serializePartAsXML } from "./serializer.ts";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { inspect } from "node:util";
dayjs.extend(utc);

// Whether this agent answers by calling `respond` (several messages per
// turn) or in plain text (one). Opt out per agent — see AIAgentExtra.
const multiMessageResponse = (agent: AgentRowWithExtra): boolean =>
  agent.extra.multi_message_response ?? true;

const isGemini = ({ extra: { api_url } }: AgentRowWithExtra): boolean =>
  api_url === "google" || Boolean(api_url?.includes("googleapis.com"));

// A tool call with what its provider attached to it, which the client's types
// leave out.
type SignedToolCall = ChatCompletionMessageToolCall & {
  extra_content?: ToolInfo["extra_content"];
};

/**
 * Google's OpenAI-compatible endpoint sends an error inside a list, which the
 * client takes for an answer with no body.
 */
class ChatClient extends OpenAI {
  protected override makeStatusError(
    status: number,
    error: object,
    message: string | undefined,
    headers: Headers,
  ) {
    return super.makeStatusError(
      status,
      Array.isArray(error) ? error[0] : error,
      message,
      headers,
    );
  }
}

const RESPOND_FUNCTION_NAME = "respond";

const RESPOND_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: RESPOND_FUNCTION_NAME,
    description:
      "Default tool. Always call this to send messages to the user, unless you need to call another tool first. Call with an empty messages array to skip responding.",
    parameters: {
      type: "object",
      properties: {
        messages: {
          type: "array",
          items: {
            anyOf: [
              {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["text"] },
                  text: { type: "string" },
                },
                required: ["type", "text"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["file"] },
                  uri: { type: "string", description: "internal:// file URI" },
                  name: { type: "string" },
                  text: { type: "string", description: "Optional caption" },
                },
                required: ["type", "uri"],
                additionalProperties: false,
              },
            ],
          },
        },
      },
      additionalProperties: false,
    },
  },
};

export interface ChatCompletionsRequest {
  messages: ChatCompletionMessageParam[];
  tools: ChatCompletionTool[];
}

export interface ChatCompletionsResponse {
  finish_reason: ChatCompletion["choices"][number]["finish_reason"];
  message: ChatCompletionMessage;
}

export class ChatCompletionsHandler
  implements
    AgentProtocolHandler<ChatCompletionsRequest, ChatCompletionsResponse> {
  private tools: AgentTool[];
  private context: RequestContext;
  private client: SupabaseClient;
  private FUNCTION_NAME_SEPARATOR = "__";
  private messagesByExternalId = new Map<string, MessageRow>();

  constructor(
    tools: AgentTool[],
    context: RequestContext,
    client: SupabaseClient,
  ) {
    this.tools = tools;
    this.context = context;
    this.client = client;
  }

  /**
   * An assistant message with 'tool_calls' must be followed by
   * tool messages responding to each 'tool_call_id'.
   *
   * The problem is that the tool messages order is not guaranteed.
   */
  private sortToolMessages(messages: MessageRow[]): MessageRow[] {
    const taskMap = new Map<
      string,
      {
        uses: MessageRow[];
        results: MessageRow[];
      }
    >();

    const withoutTools: MessageRow[] = [];

    for (const row of messages) {
      if (isToolTrace(row)) {
        const taskId = row.content.task?.id;

        if (!taskId) {
          throw new Error("Task id is required");
        }

        let task = taskMap.get(taskId);

        if (!task) {
          task = {
            uses: [],
            results: [],
          };

          taskMap.set(taskId, task);
        }

        if (row.content.tool.event === "use") {
          if (!task.uses.length) {
            // Use the first appeareance of a tool use within a task as a placeholder.
            withoutTools.push(row);
          }

          task.uses.push(row);
        } else {
          task.results.push(row);
        }

        continue;
      }

      withoutTools.push(row);
    }

    const sorted: MessageRow[] = [];

    for (const row of withoutTools) {
      if (isToolTrace(row)) {
        const taskId = row.content.task!.id;

        const task = taskMap.get(taskId)!;

        sorted.push(...task.uses, ...task.results);

        continue;
      }

      sorted.push(row);
    }

    return sorted;
  }

  private removeOtherAgentsToolMessages(messages: MessageRow[]): MessageRow[] {
    return messages.filter((message) => {
      if (isToolTrace(message)) {
        return message.agent_id === this.context.agent.id;
      }

      return true;
    });
  }

  private removeUnpairedToolMessages(messages: MessageRow[]): MessageRow[] {
    const toolUseSet = new Set<string>();
    const pairedToolUseSet = new Set<string>();

    for (const message of messages) {
      if (isToolTrace(message)) {
        const toolUseId = message.content.tool.use_id;

        if (toolUseSet.has(toolUseId)) {
          pairedToolUseSet.add(toolUseId);
        } else {
          toolUseSet.add(toolUseId);
        }
      }
    }

    return messages.filter((message) => {
      if (isToolTrace(message)) {
        return pairedToolUseSet.has(message.content.tool.use_id);
      }

      return true;
    });
  }

  /**
   * Expects tool messages to be sorted.
   */
  private mergeToolUseMessages(
    messages: MessageRow[],
  ): ChatCompletionMessageParam[] {
    const messageParams: ChatCompletionMessageParam[] = [];

    for (const row of messages) {
      const lastParam = messageParams.at(-1);

      const param = this.toChatCompletion(row);

      if (
        lastParam &&
        "tool_calls" in lastParam &&
        Array.isArray(lastParam.tool_calls) &&
        "tool_calls" in param &&
        Array.isArray(param.tool_calls)
      ) {
        lastParam.tool_calls.push(...param.tool_calls);

        continue;
      }

      messageParams.push(param);
    }

    return messageParams;
  }

  /**
   * Chat Completions does not keep the message history of the conversation.
   * That's why we do not send files but some text representation of them.
   * It would be costly to send the same files over and over again during the conversation.
   */
  private toChatCompletion(
    row: MessageRow,
  ): ChatCompletionMessageParam {
    const part = row.content as Part & ToolInfo;
    const role = row.agent_id === this.context.agent.id ? "assistant" : "user";

    const note = failedTurnNote(row, this.context.agent.id);

    if (note) return { role: "user", content: note };

    if (part.tool?.provider === "local") {
      if (part.tool.event === "use") {
        const name = ["label" in part.tool && part.tool.label, part.tool.name]
          .filter(Boolean)
          .join(this.FUNCTION_NAME_SEPARATOR);

        // Which KIND of call this was is `tool.type`, not how the row stores
        // the payload: processResponse records every trace as a text part, so
        // reading the part would replay an ordinary function call as a
        // `custom` one. OpenAI tolerates that; a strict provider rejects the
        // whole request, and since the row replays on every later turn the
        // conversation stays broken until it falls out of the window.
        if (part.type === "data" || part.type === "text") {
          const input = part.type === "data"
            ? JSON.stringify(part.data)
            : part.text;

          const toolCall: SignedToolCall = {
            ...(part.tool.type === "custom"
              ? {
                id: part.tool.use_id,
                custom: { name, input },
                type: "custom",
              }
              : {
                id: part.tool.use_id,
                function: { name, arguments: input },
                type: "function",
              }),
            ...(part.extra_content && { extra_content: part.extra_content }),
          };

          const message: ChatCompletionAssistantMessageParam = {
            role: "assistant",
            tool_calls: [toolCall],
          };

          return message;
        }
      }

      if (part.tool.event === "result") {
        if (part.type === "data") {
          const message: ChatCompletionToolMessageParam = {
            role: "tool",
            content: JSON.stringify(part.data),
            tool_call_id: part.tool.use_id,
          };

          return message;
        }

        if (part.type === "text") {
          const message: ChatCompletionToolMessageParam = {
            role: "tool",
            content: part.text,
            tool_call_id: part.tool.use_id,
          };

          return message;
        }
      }
    }

    const referenced = row.content.re_message_id
      ? this.messagesByExternalId.get(row.content.re_message_id)
      : undefined;
    const serialized = inContext(
      row,
      this.context,
      referenced,
      (content) => serializePartAsXML(content as Part & ToolInfo),
    ) + serializePartAsXML(part);

    return {
      role,
      content: serialized,
    };
  }

  prepareRequest(): Promise<ChatCompletionsRequest> {
    let { messages, agent } = this.context;

    const max = agent.extra.max_messages;

    if (max && messages.length > max) {
      // TODO: Watch out for tools/tasks requests and responses, it would make no sense to cut the message
      // history after the request and before the response.
      messages = messages.slice(-max);
    }

    // Another agent's tool rows would otherwise render as THIS agent's own
    // tool_calls — toChatCompletion maps any local tool trace to the
    // assistant role regardless of author.
    messages = this.removeOtherAgentsToolMessages(messages);
    // TODO: remove tool messages of missing tool definitions (this.tools)?
    // They tend to confuse the model with unexpected tool calls.
    // Reply/reaction context index. re_message_id carries an external id on
    // mirrored services and a row id on local ones (a DM reply has no
    // external id to point at), so index by both.
    this.messagesByExternalId = new Map(
      messages.flatMap((m): [string, MessageRow][] =>
        m.external_id ? [[m.id, m], [m.external_id, m]] : [[m.id, m]]
      ),
    );

    messages = this.removeUnpairedToolMessages(messages);
    messages = this.sortToolMessages(messages);

    // The window can open at the agent's own tool calls, a history Gemini
    // refuses.
    const opening = messages.findIndex((message) => !isToolTrace(message));

    if (opening > 0) messages = messages.slice(opening);

    const chatCompletionMessages = this.mergeToolUseMessages(messages);

    // Gemini refuses a tool call of the current turn (since the last user
    // message) without the signature it came with. Earlier turns, which it
    // doesn't check, and other providers go without.
    const turn = isGemini(agent)
      ? chatCompletionMessages.findLastIndex(({ role }) => role === "user")
      : chatCompletionMessages.length;

    for (const message of chatCompletionMessages.slice(0, Math.max(turn, 0))) {
      if (message.role !== "assistant") continue;

      for (const toolCall of message.tool_calls ?? []) {
        delete (toolCall as SignedToolCall).extra_content;
      }
    }

    const context = {
      now: dayjs.utc().format("dddd, YYYY-MM-DD HH:mm [UTC]"),
      user: {
        name: this.context.contact?.name,
        // The '+address' spelling is a phone-space thing; a local DM's
        // address is a roster of agent ids, not something to dial.
        phone: this.context.conversation.service !== "local" &&
            this.context.conversation.address
          ? "+" + this.context.conversation.address
          : undefined,
      },
      // Servers that could not be reached: their tools are not offered.
      ...(this.context.unavailable?.length
        ? {
          unavailable_tools: this.context.unavailable.map((label) =>
            `${label}: unreachable right now`
          ),
        }
        : {}),
    };

    let content = inspect(context, {
      compact: false,
      depth: Infinity,
      colors: false,
    });

    if (agent.extra.instructions) {
      content = agent.extra.instructions + "\n\n" + content;
    }

    chatCompletionMessages.unshift({
      role: "system",
      content,
    });

    const chatCompletionTools: ChatCompletionTool[] = this.tools.map((
      tool,
    ) => ({
      type: "function" as const,
      function: {
        name: ["label" in tool && tool.label, tool.name]
          .filter(Boolean)
          .join(this.FUNCTION_NAME_SEPARATOR),
        description: tool.description,
        parameters: tool.inputSchema,
        /**
         * NOTE:
         * - For each object in the parameters schema, set `additionalProperties: false`.
         * - All fields in `properties` must be included in `required`.
         * - To denote optional fields, add `null` as a type option in the schema.
         * - Anthropic does not support (ignores) `strict` mode.
         */
        //strict: true,
      },
    }));

    if (multiMessageResponse(agent)) {
      chatCompletionTools.push(RESPOND_TOOL);
    }

    return Promise.resolve({
      messages: chatCompletionMessages,
      tools: chatCompletionTools,
    });
  }

  private calculateCost(
    usage: ChatCompletion["usage"],
    pricing: Record<string, number>,
    quantity: number,
  ): number {
    if (!usage) return 0;

    const prompt = usage.prompt_tokens ?? 0;
    const completion = usage.completion_tokens ?? 0;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    const audio_in = usage.prompt_tokens_details?.audio_tokens ?? 0;
    const audio_out = usage.completion_tokens_details?.audio_tokens ?? 0;
    const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;
    // Google's OpenAI-compatible endpoint counts thinking in total_tokens
    // alone, in neither completion_tokens nor reasoning_tokens; it bills it as
    // output. Elsewhere the total is exactly prompt plus completion.
    const unreported = Math.max(
      0,
      (usage.total_tokens ?? 0) - prompt - completion,
    );

    const cost = (prompt - cached - audio_in) * (pricing.input ?? 0) +
      cached * (pricing.cache_read ?? pricing.input ?? 0) +
      audio_in * (pricing.audio_input ?? pricing.input ?? 0) +
      (completion - reasoning - audio_out) * (pricing.output ?? 0) +
      (reasoning + unreported) * (pricing.reasoning ?? pricing.output ?? 0) +
      audio_out * (pricing.audio_output ?? pricing.output ?? 0);

    return cost / quantity;
  }

  async sendRequest(
    request: ChatCompletionsRequest,
  ): Promise<ChatCompletionsResponse> {
    const { agent, organization } = this.context;

    let provider = agent.extra.api_url;
    let baseURL = agent.extra.api_url;
    // The customer's own key, kept in the agent's vault.
    const ownKey = agent.decrypted_vault?.api_key;
    let apiKey = ownKey;
    let model = agent.extra.model;

    switch (baseURL) {
      case "groq":
        baseURL = "https://api.groq.com/openai/v1";
        apiKey ||= Deno.env.get("GROQ_API_KEY");
        break;
      case "anthropic":
        baseURL = "https://api.anthropic.com/v1";
        apiKey ||= Deno.env.get("ANTHROPIC_API_KEY");
        break;
      case "google":
        baseURL = "https://generativelanguage.googleapis.com/v1beta/openai";
        apiKey ||= Deno.env.get("GOOGLE_API_KEY");
        break;
      case "openai":
        // undefined makes OpenAI use the default base URL
        // and api key from the OPENAI_API_KEY environment variable.
        baseURL = undefined;
      /* falls through */
      default:
        // remove /chat/completions from the base URL if it exists,
        // the client appends it automatically.
        baseURL = baseURL?.replace("/chat/completions", "") || undefined;
        apiKey ||= undefined;
        provider = !!baseURL && baseURL !== "openai" ? "custom" : "openai";
    }
    // Note: for Bedrock, the base URL is https://${bedrock-runtime-endpoint}/openai/v1

    // No model set: the provider's first one offered on credits.
    model ||= await defaultModel(this.client, provider);

    if (!model) {
      throw new Error(
        `The agent has no model set, and ${provider} offers none on credits`,
      );
    }

    const billable = !ownKey;

    // Fetch cost pricing before the LLM call
    const { data: row } = await this.client
      .schema("billing")
      .from("costs")
      .select("pricing, quantity")
      .eq("provider", provider)
      .eq("product", model)
      .lte("effective_at", new Date().toISOString())
      .order("effective_at", { ascending: false })
      .limit(1)
      .maybeSingle()
      .throwOnError();
    // A row with no price withdraws the model from its date on.
    const costs = row?.pricing ? row : null;

    if (billable) {
      // Block if we don't have pricing for this model
      if (!costs) {
        throw new Error(`No pricing found for ${provider}/${model}`);
      }

      // Check AI credits balance
      await this.client
        .schema("billing")
        .rpc("check_limit", {
          _organization_id: organization.id,
          _product_id: "ai_credits",
          _amount: 0,
        })
        .throwOnError();
    }

    const openai = new ChatClient({
      baseURL,
      apiKey,
      timeout: 30000, // 30 seconds
      maxRetries: 2,
      defaultHeaders: contextHeaders(this.context),
    });

    let response;

    let retries = 0;
    const maxRetries = 3;
    // When `respond` is required, Groq checks the answer afterwards and
    // refuses the whole of it (tool_use_failed) if the model wrote text or
    // botched the call, and the newer Claude models (Sonnet 5.5, Opus 5.5,
    // Fable) refuse any required tool outright. Both are a 400: asked once
    // more with the tool optional, a text answer goes out as a plain reply.
    let toolOptional = false;

    while (true) {
      try {
        response = await openai.chat.completions.create({
          model,
          max_completion_tokens: agent.extra.max_tokens ?? undefined,
          messages: request.messages,
          // TOOLS
          tools: request.tools.length ? request.tools : undefined,
          tool_choice: multiMessageResponse(agent) && !toolOptional
            ? "required"
            : undefined,
          parallel_tool_calls: request.tools.length ? true : undefined,
          // THINKING
          // ts-expect-error
          //thinking: { type: "enabled", budget_tokens: 2000 },
          //reasoning_effort: agent.extra.thinking || "low",
        });

        break;
      } catch (error) {
        if (
          !toolOptional &&
          multiMessageResponse(agent) &&
          error instanceof OpenAI.APIError &&
          error.status === 400
        ) {
          log.warn(`Retrying with the tool optional... ${error.message}`);
          toolOptional = true;
          continue;
        }

        if (
          retries < maxRetries &&
          error instanceof Error &&
          "status" in error &&
          error.status === 400
        ) {
          log.warn(`Retrying with error context... ${error.message}`);

          // Create a defensive copy of messages to ensure we don't mutate the original request
          const messages = [...request.messages];

          messages.push({
            role: "user", // Phantom message
            content: `Previous request failed with error: ${error.message}`,
          });

          // Update the request reference to use the new messages array for the next iteration
          request = { ...request, messages };

          retries++;
          continue;
        }

        throw error;
      }
    }

    // Record AI usage in the ledger
    if (response.usage) {
      const cost = costs
        ? this.calculateCost(
          response.usage,
          costs.pricing as Record<string, number>,
          costs.quantity,
        )
        : 0;

      await this.client
        .schema("billing")
        .from("ledger")
        .insert({
          organization_id: organization.id,
          product_id: "ai_credits",
          type: "consumption",
          quantity: -cost,
          agent_id: agent.id,
          provider,
          model,
          billable,
          metadata: response.usage,
        })
        .throwOnError();
    }

    const [choice] = response.choices ?? [];

    // An endpoint can answer 200 without a completion (a proxy, or a server
    // that only looks OpenAI-compatible): say so, with what it sent.
    if (!choice?.message) {
      throw new Error(
        `The model endpoint answered without a completion: ${
          JSON.stringify(response).slice(0, 300)
        }`,
      );
    }

    return {
      finish_reason: choice.finish_reason,
      message: choice.message,
    };
  }

  private async processRespondCall(
    respondCall: ChatCompletionMessageToolCall,
  ): Promise<MessageInsert[]> {
    const { agent, conversation } = this.context;

    if (respondCall.type !== "function") {
      return [];
    }

    const args = JSON.parse(respondCall.function.arguments) as {
      messages: Array<
        | { type: "text"; text: string }
        | { type: "file"; uri: string; name?: string; text?: string }
      >;
    };

    // A text with nothing in it has nothing to send: dropped, and a call left
    // with none is the empty list, no reply.
    const messages = (args.messages ?? []).filter(
      (msg) => msg.type !== "text" || msg.text?.trim(),
    );

    if (!messages.length) {
      log.info("Respond called with empty messages. No response to user.");
      return [];
    }

    const outgoing: MessageInsert[] = [];

    for (const msg of messages) {
      if (msg.type === "text") {
        outgoing.push({
          organization_id: conversation.organization_id,
          service: conversation.service,
          organization_address: conversation.organization_address,
          conversation_address: conversation.address,
          agent_id: agent.id,
          content: {
            version: "1",
            type: "text",
            kind: "text",
            text: msg.text,
          },
        });
      } else if (msg.type === "file") {
        const file = await getFileMetadata(this.client, msg.uri);

        if (msg.name) {
          file.name = msg.name;
        }

        const mimePrefix = file.mime_type.split("/")[0];
        const kind = (
          ["audio", "image", "video"].includes(mimePrefix)
            ? mimePrefix
            : "document"
        ) as "audio" | "image" | "video" | "document";

        outgoing.push({
          organization_id: conversation.organization_id,
          service: conversation.service,
          organization_address: conversation.organization_address,
          conversation_address: conversation.address,
          agent_id: agent.id,
          content: {
            version: "1",
            type: "file",
            kind,
            file,
            text: msg.text,
          },
        });
      }
    }

    return outgoing;
  }

  async processResponse(
    response: ChatCompletionsResponse,
  ): Promise<ResponseContext> {
    const { finish_reason, message } = response;
    const { agent, conversation } = this.context;

    if (finish_reason === "tool_calls" && message.tool_calls?.length) {
      // Check for the virtual respond tool call
      const respondCall = message.tool_calls.find(
        (tc) =>
          tc.type === "function" &&
          normalizeToolName(tc.function.name) === RESPOND_FUNCTION_NAME,
      );

      if (respondCall) {
        const messages = await this.processRespondCall(respondCall);
        return { messages };
      }

      // Regular tool calls — existing logic
      const taskId = crypto.randomUUID();

      const messages = message.tool_calls.map((toolCall): MessageInsert => {
        let tool: ToolEventInfo & LocalToolInfo;
        let name: string;
        let text: string;

        if (toolCall.type === "custom") {
          name = normalizeToolName(toolCall.custom.name);
          text = toolCall.custom.input;
        } else {
          name = normalizeToolName(toolCall.function.name);
          text = toolCall.function.arguments;
        }

        if (name.includes(this.FUNCTION_NAME_SEPARATOR)) {
          const [label, _name] = name.split(this.FUNCTION_NAME_SEPARATOR);

          const toolInfo = this.tools.find(
            (t) => t.label === label && t.name === _name,
          );

          tool = {
            use_id: toolCall.id,
            event: "use",
            provider: "local",
            // Default: Pick any type. Function name check is performed elsewhere.
            type: (toolInfo?.type || "mcp") as "mcp" | "sql" | "http",
            label,
            name: _name,
          };
        } else {
          const toolInfo = this.tools.find((t) => t.name === name);

          tool = {
            use_id: toolCall.id,
            event: "use",
            provider: "local",
            type: (toolInfo?.type as "function" | "custom") || "function",
            name,
          };
        }

        const { extra_content } = toolCall as SignedToolCall;

        return {
          organization_id: conversation.organization_id,
          service: conversation.service,
          organization_address: conversation.organization_address,
          conversation_address: conversation.address,
          agent_id: agent.id,
          content: {
            version: "1" as const,
            internal: true as const,
            task: {
              // This id will be used to merge all the tool calls together
              // in one single message during prepareRequest().
              id: taskId,
            },
            tool: tool!,
            ...(extra_content && { extra_content }),
            type: "text" as const,
            kind: "text" as const,
            // Note: Function arguments are parsed during tool handling.
            // TODO: custom tool input is text (do not parse).
            text,
          },
        };
      });

      return {
        messages,
      };
    }

    // TODO: finish reasons: length, content filter

    if (finish_reason === "stop" && message.content) {
      if (multiMessageResponse(agent)) {
        log.warn(
          "Unexpected stop finish_reason with tool_choice: required. Falling back to text response.",
        );
      }

      return {
        messages: [
          {
            organization_id: conversation.organization_id,
            service: conversation.service,
            organization_address: conversation.organization_address,
            conversation_address: conversation.address,
            agent_id: agent.id,
            content: {
              version: "1",
              type: "text",
              kind: "text",
              text: message.content,
            },
          },
        ],
      };
    }

    return {
      messages: [],
    };
  }
}
