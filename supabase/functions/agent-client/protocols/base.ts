import type {
  AgentIssue,
  AgentRow,
  AIAgentExtra,
  ConversationRow,
  MessageInsert,
  MessageRow,
  OrganizationRow,
  Part,
} from "../../_shared/supabase.ts";
import { isInternal, isToolTrace } from "../../_shared/supabase.ts";
import type { AgentTool } from "../index.ts";

// The peer as the protocol handlers care about it: a display name resolved
// from the conversation's contacts_addresses row (or the author agent on a
// local DM).
export interface ContactInfo {
  name?: string;
  /** Their number, digits, where their address is another thing. */
  phone_number?: string;
}

/**
 * Whom the agent answers, as a number to dial: the '+address' spelling is a
 * phone-space thing. A local DM's address is a roster of agent ids; Telegram's
 * is a user id, or the number or @handle the account wrote to first.
 */
export function phoneOf(
  { conversation: { service, address }, contact }: RequestContext,
): string | undefined {
  if (service === "local" || !address) return undefined;
  if (service !== "telegram") return `+${address}`;
  if (address.startsWith("+")) return address;
  return contact?.phone_number && `+${contact.phone_number}`;
}

export type AgentRowWithExtra = Omit<AgentRow, "extra" | "issue"> & {
  extra: AIAgentExtra;
  issue: AgentIssue | null;
};

export interface RequestContext {
  organization: OrganizationRow;
  conversation: ConversationRow;
  messages: MessageRow[];
  /**
   * The posts the chat's comments are on, by their publication's id: a
   * comment is filed in its post's publication, and says which post only by
   * where it is.
   */
  posts?: Map<string, MessageRow>;
  contact?: ContactInfo;
  agent: AgentRowWithExtra;
  /**
   * The labels of the agent's MCP servers that could not be reached: it
   * answers without their tools, and is told so.
   */
  unavailable?: string[];
  /** The turn's last step: the agent is offered `respond` alone. */
  last_step?: boolean;
}

const RESPONSE_DELAY_SECS = 3;

/** How long an agent waits for more messages before it reads the chat. */
export function responseDelay(agent: AgentRowWithExtra | undefined): number {
  return (agent?.extra?.response_delay_seconds ?? RESPONSE_DELAY_SECS) * 1000;
}

// The function is only sure to live for 200 seconds after it takes a message;
// the rest is for what it does besides waiting.
const LIFETIME_MS = 190 * 1000;
const ANSWER_TIMEOUT_MS = 150 * 1000;
const MIN_ANSWER_TIMEOUT_MS = 30 * 1000;

/**
 * How long an agent's model has for one answer, all the tries included: a slow
 * one that is asked again starts over. Less after a long delay of the agent's
 * own, which is time of the function's too.
 */
export function answerTimeout(agent: AgentRowWithExtra): number {
  return Math.max(
    MIN_ANSWER_TIMEOUT_MS,
    Math.min(ANSWER_TIMEOUT_MS, LIFETIME_MS - responseDelay(agent)),
  );
}

/** What the agent is told on the last step. */
export const LAST_STEP =
  "you have no more tools in this turn, only respond: answer with what you have, and say nothing is done that isn't";

/**
 * What a row says in context, before its own words: the post a comment is on
 * (its publication's), and the message it replies or reacts to.
 */
export function inContext(
  row: MessageRow,
  context: RequestContext,
  referenced: MessageRow | undefined,
  serialize: (content: MessageRow["content"]) => string,
): string {
  const lines: string[] = [];

  const post = row.content.kind === "comment"
    ? context.posts?.get(row.conversation_id)
    : undefined;
  if (post) lines.push(`<on-post>${serialize(post.content)}</on-post>`);

  if (referenced) {
    // Reactions are DataParts since 2026-07-26; the text shape is the legacy
    // Meta one, still around read-side. Either way the kind says what it is.
    const tag = row.content.kind === "reaction"
      ? "in-reaction-to"
      : "in-reply-to";
    lines.push(`<${tag}>${serialize(referenced.content)}</${tag}>`);
  }

  return lines.map((line) => `${line}\n`).join("");
}

export interface ResponseContext {
  organization?: OrganizationRow;
  conversation?: ConversationRow;
  messages?: MessageInsert[];
  agent?: AgentRowWithExtra;
}

/**
 * What `respond` says of itself. An agent may have no instructions, so this is
 * where a model learns whom it is talking to: without it, a comment under its
 * post reads as something its owner shows it, and the contact gets notes on
 * their own words. It holds on a local chat too, whose user is a member.
 */
export const RESPOND_DESCRIPTION = [
  "Default tool. Always call this to send messages to the user, unless you need to call another tool first.",
  "The user is the person this chat is with, and gets your messages at once, exactly as you write them: talk to them, not about them.",
  "A <comment> is what the user wrote under one of your organization's posts (<on-post>): answer it as said to you, never describe it, translate it or offer replies to it.",
  "Call with an empty messages array to skip responding.",
].join(" ");

/**
 * A tool's label as it goes in the name the model calls, `<label>__<name>`.
 * It has no two underscores in a row and none at its ends, so the first `__`
 * of the name is always where the label stops.
 */
export function sanitizeLabel(label: string): string {
  return label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "_")
    .replace(/^_|_$/g, "");
}

/** The label and the name in `<label>__<name>`: the name may hold a `__` too. */
export function splitToolName(name: string): [label: string, name: string] {
  const [label, ...rest] = name.split("__");
  return [label, rest.join("__")];
}

/**
 * The tool name as the model meant it, not as the provider spelled it.
 * gpt-oss (harmony) leaks its own framing into the name it emits — a
 * `functions.` namespace prefix, or a trailing `<|channel|>commentary`
 * marker — and matching those literally drops the call on the floor: the
 * answer the model wrote is recorded as a call to a tool nobody has, and the
 * user gets silence.
 *
 * A no-op on a well-behaved name, so it costs nothing to run on every call.
 */
export function normalizeToolName(name: string): string {
  return name.split("<|")[0].trim().replace(/^functions\./, "");
}

export const RESPOND_FUNCTION_NAME = "respond";

/**
 * Whether the model called `respond`. It may put the label of one of the
 * agent's servers before the name, as every other tool has one: that is still
 * its answer, unless that server does have a `respond`.
 */
export function isRespondCall(called: string, tools: AgentTool[]): boolean {
  const name = normalizeToolName(called);
  if (name === RESPOND_FUNCTION_NAME) return true;

  const [label, unlabeled] = splitToolName(name);

  return unlabeled.replace(/^_+/, "") === RESPOND_FUNCTION_NAME &&
    !tools.some((tool) => tool.label === label && tool.name === unlabeled);
}

export type RespondMessage =
  | { type: "text"; text: string }
  | { type: "file"; uri: string; name?: string; text?: string };

/** A call to `respond` with what is no list of messages: broken JSON, mostly. */
export class UnreadableAnswer extends Error {}

/**
 * The messages a call to `respond` carries. A model may write the list as
 * text, JSON within the JSON. A text with nothing in it has nothing to send:
 * dropped, and a call left with none is the empty list, no reply. So is a call
 * with nothing in it.
 */
export function respondMessages(input: string): RespondMessage[] {
  try {
    const { messages } = JSON.parse(input.trim() || "{}") as {
      messages?: RespondMessage[] | string;
    };
    const list: RespondMessage[] = typeof messages === "string"
      ? JSON.parse(messages.trim() || "[]")
      : messages ?? [];

    return list.filter((msg) => msg.type !== "text" || msg.text?.trim());
  } catch (error) {
    throw new UnreadableAnswer(
      `The model's answer can't be read: ${(error as Error).message}`,
      { cause: error },
    );
  }
}

/**
 * A turn that failed leaves its error as an internal text row of the agent's
 * own (tool traces are the agent's other internal rows). It goes back to the
 * model as a note, not as the agent's words: the contact got nothing, so the
 * message before it is still unanswered.
 */
export function failedTurnNote(
  row: MessageRow,
  agentId: string,
): string | undefined {
  if (row.agent_id !== agentId || !isInternal(row) || isToolTrace(row)) {
    return;
  }

  const part = row.content as Part;

  if (part.type !== "text") return;

  return `<error>This reply failed and the contact did not get it: ${part.text}</error>`;
}

export function contextHeaders(
  context: RequestContext,
): Record<string, string> {
  return {
    "organization-id": context.organization.id,
    "organization-address": context.conversation.organization_address,
    "conversation-id": context.conversation.id,
    "agent-id": context.agent.id,
    // Header name kept for the agent APIs that already read it; the value is
    // the conversation's address, which says the same thing for a direct chat
    // and something truthful for a group.
    ...(context.conversation.address &&
      { "contact-address": context.conversation.address }),
  };
}

export interface AgentProtocolHandler<Request = unknown, Response = unknown> {
  prepareRequest(): Promise<Request>;

  sendRequest(request: Request): Promise<Response>;

  processResponse(response: Response): Promise<ResponseContext>;
}
