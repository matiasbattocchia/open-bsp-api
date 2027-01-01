import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as log from "../_shared/logger.ts";
import { inBackground } from "../_shared/background.ts";
import {
  type AgentVault,
  type AIAgentExtra,
  contactName,
  type ConversationRow,
  createUnsecureClient,
  type Database,
  type DataPart,
  type InternalMessage,
  isInternal,
  isServiceRole,
  isToolTrace,
  type Json,
  type LocalMCPToolConfig,
  type MessageInsert,
  type MessageRow,
  type OutgoingMessage,
  type OutgoingStatus,
  type Part,
  POST_KINDS,
  type TextPart,
  type ToolInfo,
  type WebhookPayload,
} from "../_shared/supabase.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ProtocolFactory } from "./protocols/index.ts";
import { callTool, initMCP, type MCPServer } from "./tools/mcp.ts";
import { Toolbox } from "./tools/index.ts";
import { z } from "zod";
import OpenAI from "openai";
import Ajv2020 from "ajv";
import {
  type AgentRowWithExtra,
  type ContactInfo,
  type ResponseContext,
  sanitizeLabel,
  UnreadableAnswer,
} from "./protocols/base.ts";
import { type FileMetadata, getFileMetadata } from "../_shared/media.ts";
import { isWhatsAppBot } from "../_shared/bridge.ts";
import { splitText } from "../_shared/split_text.ts";
import { chatOfComment, isAdminsOnly, readChat } from "../_shared/chat.ts";
import { readReach, type Send, unsendable } from "../_shared/inbox.ts";

// An agent's tools as they run: each with the secrets the agent's vault keeps
// under its label (headers, password, token).
const withSecrets = (
  extra: AIAgentExtra,
  vault: AgentVault | null,
): AIAgentExtra => ({
  ...extra,
  ...(extra.tools && {
    tools: extra.tools.map((tool) =>
      "label" in tool
        ? {
          ...tool,
          config: { ...tool.config, ...vault?.tools?.[tool.label] },
        } as typeof tool
        : tool
    ),
  }),
});

export type AgentTool = {
  provider: "local";
  type: "function" | "custom" | "mcp" | "http" | "sql";
  label?: string;
  name: string;
  description?: string;
  inputSchema: z.core.JSONSchema.JSONSchema;
  outputSchema?: z.core.JSONSchema.JSONSchema;
  // deno-lint-ignore no-explicit-any
  implementation?: any;
  // deno-lint-ignore no-explicit-any
  config?: any;
};

/**
 * Internal comms: the services where the peer is a colleague, not a contact.
 * `discord` and `teams` are in the service enum but have no ingestion yet —
 * listed so they start on the right side of the rule when they arrive.
 *
 * One carve-out: a `local` DM whose roster names an AI agent (see AI DM
 * DETECTION below). Mirrored workspaces stay excluded wholesale.
 */
const TEAM_CHAT_SERVICES = new Set<Database["public"]["Enums"]["service"]>([
  "local",
  "slack",
  "discord",
  "teams",
]);

const MESSAGES_TIME_LIMIT = 7 * 24 * 60 * 60 * 1000; // 7 days
const MESSAGES_QUANTITY_LIMIT = 50;
const RESPONSE_DELAY_SECS = 3; // 3 seconds
const MEDIA_PREPROCESSING_TIMEOUT = 30 * 1000; // 30 seconds
const MEDIA_PREPROCESSING_POLLING_INTERVAL = 5 * 1000; // 5 seconds
const REPEATS_TIME_LIMIT = 10 * 60 * 1000; // 10 minutes
const REPEATS_ANSWERED = 4;
const REPEATS_MIN_LENGTH = 12; // "ok" and "yes" are said often
const REPEATS_NOTE =
  "Not answered: the same message keeps coming, as from another bot. Once they write something else, the agent answers again.";
const ISSUE_MAX_LENGTH = 500; // an error may be a whole page

/**
 * timestamp vs created_at
 *
 *  - timestamp is given by the service (i.e. WhatsApp) servers.
 *  - created_at is when the message arrived in our database (its row may have
 *    been there before it, see set_message_arrival).
 *
 *  The contact might send several messages very close in time. The goal is to react
 *  once for the whole batch. Each message will trigger a function. Only one of them
 *  should go through. The selection criteria is the function corresponding to the
 *  newest message by created_at.
 *
 *  The newest message might not be the one with the latest timestamp. The order of
 *  arrival is not guaranteed. Anyway, messages are ordered by timestamp, hence the
 *  agent will get the conversation history in the correct order.
 */

/**
 * Authorship. `sender_address` is a contact reference: set when the peer
 * authored the row, null when the account itself did. `content.internal`
 * marks record-only rows (tool traces, agent errors), which are recorded but
 * never spoken.
 *
 * These two are the CONTACT-space predicates. In a local DM the peer lives in
 * member space instead — see `fromPeer` in the handler, which picks the space
 * by service.
 */
const fromContact = (m: { sender_address: string | null }) =>
  m.sender_address !== null;

const spokenByUs = (m: { sender_address: string | null; content: unknown }) =>
  m.sender_address === null && !isInternal(m);

function getNewestIncomingMessage(
  incoming: MessageRow,
  messages: MessageRow[],
  fromPeer: (m: MessageRow) => boolean,
) {
  const incomingCreatedAt = new Date(incoming.created_at);

  const sortedMessages = messages
    .filter(fromPeer)
    .filter((m) => new Date(m.created_at) >= incomingCreatedAt)
    .sort((a, b) => {
      const dateA = +new Date(a.created_at);
      const dateB = +new Date(b.created_at);

      if (dateA !== dateB) {
        return dateB - dateA; // descending by created_at
      }

      // If created_at is the same, order by id descending
      if (a.id < b.id) return 1;
      if (a.id > b.id) return -1;
      return 0;
    });

  return sortedMessages.at(0);
}

const textOf = (m: MessageRow) =>
  ((m.content as { text?: string }).text ?? "").trim();

/** Whether a contact's message came, word for word, enough times in minutes. */
function keepsComing(incoming: MessageRow, messages: MessageRow[]) {
  const text = textOf(incoming);
  const since = +new Date(incoming.timestamp) - REPEATS_TIME_LIMIT;

  return text.length >= REPEATS_MIN_LENGTH &&
    messages.filter((m) =>
        fromContact(m) && m.sender_address === incoming.sender_address &&
        textOf(m) === text && +new Date(m.timestamp) > since
      ).length > REPEATS_ANSWERED;
}

/** An error's text without its URLs' queries, where a key may ride. */
const withoutQueries = (error: string) =>
  error.replace(/(https?:\/\/[^\s?#]+)[?#][^\s)]*/g, "$1");

/**
 * Keeps how an agent does with its AI provider (agents.issue): how many
 * answers in a row failed, with the last one's error, and nothing once one is
 * in. Only of an agent on its own key, whose organization is the one to fix it.
 */
async function keepIssue(
  client: SupabaseClient<Database>,
  agent: AgentRowWithExtra,
  error?: Error,
) {
  const failures = agent.issue?.failures ?? 0;

  if (error ? !agent.decrypted_vault?.api_key : !failures) return;

  try {
    await client
      .from("agents")
      .update({
        issue: error
          ? {
            failures: failures + 1,
            error: withoutQueries(error.message).slice(0, ISSUE_MAX_LENGTH),
          }
          : null,
      })
      .eq("id", agent.id)
      .throwOnError();
  } catch (keepError) {
    log.error("Could not keep an agent's issue", keepError as Error);
  }
}

/**
 * Tells the organization's logs that an agent's MCP server could not be
 * reached, at most once an hour per agent and server: a dead server is a
 * setting to fix, not news at every message. Its URL stays out (a key may
 * ride in its query), and so do the query strings in the error.
 */
async function reportUnreachable(
  client: SupabaseClient<Database>,
  context: {
    organization: { id: string };
    conversation: ConversationRow;
    agent: AgentRowWithExtra;
  },
  tool: LocalMCPToolConfig,
  reason: unknown,
) {
  const error = withoutQueries(
    reason instanceof Error ? reason.message : String(reason),
  );

  log.warn(`MCP server ${tool.label} unreachable`, {
    agent_id: context.agent.id,
    error,
  });

  try {
    const { data: recent } = await client
      .from("logs")
      .select("id")
      .eq("organization_id", context.organization.id)
      .eq("category", "agent")
      .eq("metadata->>agent_id", context.agent.id)
      .eq("metadata->>label", tool.label)
      .gte("created_at", new Date(Date.now() - 60 * 60 * 1000).toISOString())
      .limit(1)
      .throwOnError();

    if (recent.length) return;

    await client
      .from("logs")
      .insert({
        organization_id: context.organization.id,
        organization_address: context.conversation.organization_address,
        service: context.conversation.service,
        category: "agent",
        level: "warning",
        message:
          `${context.agent.name}: its MCP server ${tool.label} could not be reached, so it answers without that server's tools`,
        metadata: {
          agent_id: context.agent.id,
          label: tool.label,
          conversation_id: context.conversation.id,
          error,
        } as Json,
      })
      .throwOnError();
  } catch (logError) {
    log.error("Could not log an unreachable MCP server", logError as Error);
  }
}

/** Has the organization's agent answer a message, where it is to. */
async function answer(incoming: MessageRow): Promise<void> {
  const client = createUnsecureClient();

  // NO AI ANSWER TO A TIKTOK COMMENT
  //
  // TikTok lets a commenter be answered only in public, under the comment (an
  // Instagram comment, by contrast, opens a window for one DM). What a
  // business says in public is left to its members.

  if (incoming.service === "tiktok" && incoming.content.kind === "comment") {
    log.info(`Message ${incoming.id} is a TikTok comment. Skipping response.`);

    return;
  }

  // NO AI ANSWER TO WHATSAPP'S OWN BOTS
  //
  // Meta AI and its kind answer whatever they are told, so the two would talk
  // to each other without end. The members write to them.

  if (
    incoming.service === "whatsapp-web" &&
    isWhatsAppBot(incoming.sender_address ?? "")
  ) {
    log.info(`Message ${incoming.id} is a WhatsApp bot's. Skipping response.`);

    return;
  }

  // RETRIEVE CONVERSATION + ORGANIZATION + AGENTS (via organization, one-hop join)

  const loadConversation = async (id: string) =>
    (await client
      .from("conversations")
      .select(`
      *,
      organizations (*, agents (*, decrypted_vault))
    `)
      .eq("id", id)
      .single()
      .throwOnError()).data;

  const filedIn = await loadConversation(incoming.conversation_id);

  // A COMMENT IS ANSWERED IN ITS AUTHOR'S CHAT
  //
  // A contact's comment is filed in its post's publication, and the agent runs
  // once for it, as their chat: their direct conversation, whose history is
  // the chat rebuilt (their DMs and comments, _shared/chat.ts), whose memory
  // is the agent's, and where what it says goes out (on Instagram, to someone
  // who only commented, as the one DM their comment allows).

  const chat = filedIn.type === "publication"
    ? await chatOfComment(client, incoming)
    : incoming.conversation_id;

  if (!chat) {
    log.info(
      `Message ${incoming.id} is in a publication, with no chat to answer it in. Skipping response.`,
    );

    return;
  }

  const conv = chat === filedIn.id ? filedIn : await loadConversation(chat);

  if (!conv.extra) {
    conv.extra = {};
  }

  // NO AI ANSWER WHERE THE ACCOUNT CAN'T WRITE
  //
  // The service would refuse it, with the model already paid for.

  if (isAdminsOnly(conv)) {
    log.info(
      `Conversation ${conv.id} takes only its admins' messages. Skipping response.`,
    );

    return;
  }

  const {
    organizations: org,
    ...conversation
  } = conv;

  log.info("Agent client context", {
    conversation_id: conv.id,
    has_org: !!org,
  });

  const organization_id = org.id;

  if (!org.extra) {
    org.extra = {};
  }

  const { agents, ...organization } = org;

  // AI DM DETECTION (local only)
  //
  // A local direct's address IS its roster (two agent ids, sorted,
  // ':'-joined), and direct rosters are immutable identity — so the address
  // alone answers "is this a DM with an AI?". The rule: exactly ONE live AI
  // in the roster, and the author is the other slot. Requiring exactly one
  // also refuses an AI–AI room (a service-role insert can mint one), which
  // would otherwise be two armed repliers ping-ponging with an LLM bill
  // attached. This re-verifies what handle_local_message_to_agent already
  // checked: the trigger is the doorbell, this is the authority.

  const roster = conv.service === "local" ? conv.address?.split(":") ?? [] : [];

  const rosterAIs = roster.length === 2
    ? agents.filter((a) =>
      roster.includes(a.id) && a.user_id === null && a.deleted_at === null
    )
    : [];

  const dmAI = rosterAIs.length === 1 && rosterAIs[0].id !== incoming.agent_id
    ? rosterAIs[0] as AgentRowWithExtra
    : undefined;

  // NO AI IN TEAM CHAT — except a DM with one.
  //
  // Team chat is where colleagues talk to each other, and `local` is only the
  // half we host: a mirrored Slack workspace is the same conversation with
  // someone else's servers in the middle. An AI agent answering a ROOM would
  // need trigger rules this codebase does not have — who it answers, when,
  // and without replying to every message. A DM with the AI has no such
  // question: both slots of the address are known, one is the AI, and every
  // peer message is addressed to it.

  if (TEAM_CHAT_SERVICES.has(conv.service) && !dmAI) {
    log.info(`Conversation ${conv.id} is team chat. Skipping response.`);

    return;
  }

  // RETRIEVE CONTACT (external services only)
  //
  // The conversation's address is a soft reference (no FK, so no PostgREST
  // embed): the contact comes from its own query. On a direct chat the
  // conversation's address IS the contact's address; a group address simply
  // matches no contacts_addresses row and the contact stays null.
  //
  // A local roster would match nothing either — the peer is a colleague, not
  // a contact — so the DM path skips the query and shapes the author's agent
  // row like a contact instead: the protocol handlers only want a name.

  let contact: ContactInfo | undefined;

  if (conv.service === "local") {
    const author = agents.find((a) => a.id === incoming.agent_id);

    if (author) {
      contact = { name: author.name };
    }
  } else {
    const { data: contact_address } = await client
      .from("contacts_addresses")
      .select("*")
      .eq("organization_id", conv.organization_id)
      .eq("organization_address", conv.organization_address)
      .eq("service", conv.service)
      .eq("address", conv.address)
      .maybeSingle()
      .throwOnError();

    if (contact_address) {
      const { extra } = contact_address;
      const { phone_number } = (extra ?? {}) as { phone_number?: string };
      contact = { name: contactName(extra), phone_number };
    }
  }

  // AGENT SELECTION
  //
  // External: the oldest active AI agent in the organization — an AI agent
  // being one that is nobody's membership (no user_id) and has not been
  // retired (deleted_at). There is no per-conversation override: nothing can
  // write one, since members hold no UPDATE on conversations outside `local`.
  //
  // Local DM: there is nothing to select — the address names the agent.
  //
  // Selected before the delay because the delay is the agent's own.

  const agent = conv.service === "local"
    ? (dmAI?.extra?.mode !== "inactive" ? dmAI : undefined)
    : agents
      .filter((a) =>
        a.user_id === null && a.deleted_at === null &&
        a.extra?.mode !== "inactive"
      )
      .sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at))
      .at(0) as AgentRowWithExtra | undefined;

  // Authorship is space-relative: outside, the peer is whoever carries a
  // sender_address; in a local DM the peer is any member row that is not the
  // AI's own — and never an internal one (a note is addressed to nobody).
  const fromPeer = (m: MessageRow) =>
    conv.service === "local"
      ? m.agent_id !== null && m.agent_id !== dmAI?.id && !isInternal(m)
      : fromContact(m);

  // WHETHER THE MESSAGE IS STILL TO BE ANSWERED
  //
  // Asked of the chat as it stands after the delay, before each request to the
  // model and before its answer goes out. What settles it, if anything:
  //
  //  - a newer message of the peer's, by arrival: it has a run of its own,
  //    which answers it with this one in view;
  //  - an answer of the organization's: anything that went out from it after
  //    the peer last wrote (a reaction writes nothing), save the agent's own.
  //    By when things were said, as a message can reach us after the reply to
  //    it. Once the peer writes again, the agent may answer.
  const settledBy = (chat: MessageRow[]) => {
    const newest = getNewestIncomingMessage(incoming, chat, fromPeer);

    if (newest && newest.id !== incoming.id) return newest;

    // WhatsApp says when in whole seconds. Within one, by arrival; and of two
    // that arrived together, the organization's comes after: a greeting that
    // goes out at once is stored with the message it greets.
    const second = (m: MessageRow) => Math.floor(+new Date(m.timestamp) / 1000);
    const inOrder = (a: MessageRow, b: MessageRow) =>
      second(a) - second(b) ||
      +new Date(a.created_at) - +new Date(b.created_at);
    const last = chat
      .filter((m) => fromPeer(m) && m.content.kind !== "reaction")
      .sort(inOrder).at(-1);

    // Not a note, nor a failed message, nor one the service put off, until then.
    const wentOut = (m: MessageRow) => {
      const { failed, pending, rescheduled } = m.status as OutgoingStatus;

      return !isInternal(m) && !failed && !(pending && rescheduled);
    };

    return chat.find((m) =>
      !fromPeer(m) && m.agent_id !== agent?.id && wentOut(m) &&
      (!last || inOrder(m, last) >= 0)
    );
  };

  // WAIT FOR A NEWER MESSAGE

  const delay = (agent?.extra?.response_delay_seconds ?? RESPONSE_DELAY_SECS) *
    1000;

  if (delay > 0) {
    log.info(`Waiting ${delay}ms before processing the message...`);

    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  // RETRIEVE MESSAGES

  // The chat: a contact's comments too. `spoken` leaves out the record-only
  // rows, which a run writes as it goes and could fill the limit with.
  const readMessages = async ({ spoken = false } = {}) => {
    const messagesMixedVersions = await readChat<MessageRow>(
      client,
      conv,
      "*",
      {
        scope: (q) => {
          const recent = q
            .gt(
              "timestamp",
              new Date(+new Date() - MESSAGES_TIME_LIMIT).toISOString(),
            ) // Time constraint for the conversation.
            .lte("timestamp", new Date().toISOString()); // Scheduled messages have a future timestamp.

          return spoken ? recent.is("content->internal", null) : recent;
        },
        limit: MESSAGES_QUANTITY_LIMIT, // Size constraint for the conversation.
      },
    );

    // v0 is out of support: rows that predate the v1 content schema are
    // simply not part of the context window any more. Nor is a row that holds
    // nothing yet, as a receipt or a delete that came before its message.
    const messages = messagesMixedVersions
      .filter((m) => m.content.version === "1") as MessageRow[];

    // Query was done in descending order to apply the limit.
    // We need the messages in chronological order, though.
    return messages.reverse();
  };

  const messages = await readMessages();

  const settled = settledBy(messages);

  if (settled) {
    log.info(
      `Message ${settled.id} settles ${incoming.id} in conversation ${conv.id}. Skipping response.`,
    );

    return;
  }

  // The incoming message can fall outside the context window — a timestamp
  // older than it, as a backfill's has, or crowded out by newer ones — and
  // with no newer peer message there is nothing in view to answer.
  if (!messages.some((m) => m.id === incoming.id)) {
    log.info(
      `Message ${incoming.id} is outside the context window of conversation ${conv.id}. Skipping response.`,
    );

    return;
  }

  // SESSION RESTART if /new is found — USEFUL FOR WHATSAPP TESTING

  // content.text may be absent despite type === "text": legacy whatsapp-web
  // bridge builds emitted reactions as a TextPart with no text at all. One
  // such row in the window crashed this scan — and with it every later
  // inbound message of the conversation.
  const firstMessageIndex = messages.findLastIndex(
    (m) =>
      fromPeer(m) &&
      m.content.type === "text" &&
      typeof m.content.text === "string" &&
      m.content.text.startsWith("/new"),
  );

  if (firstMessageIndex > -1) {
    const firstMessage = messages[firstMessageIndex].content as TextPart;

    // Alone, it stays as it came: Anthropic refuses a request holding an empty
    // message, and this one opens the history from here on.
    firstMessage.text = firstMessage.text.replace("/new", "").trim() ||
      firstMessage.text;

    messages.splice(0, firstMessageIndex);

    // Also, reset the conversation memory
    if (conv.extra.memory && Object.keys(conv.extra.memory).length) {
      conv.extra.memory = {};

      await client
        .from("conversations")
        .update({ extra: conv.extra })
        .eq("id", conv.id)
        .throwOnError();
    }
  }

  log.info("Contact request", messages.at(-1)?.content);

  // The agent was chosen before the delay, above.

  if (!agent) {
    log.info(
      `No active AI agents found for conversation ${conv.id}. Skipping response.`,
    );
    return;
  }

  // NO ANSWER TO WHAT KEEPS COMING
  //
  // Another business's bot answers whatever it is told, so the two would talk
  // to each other without end. It says the same few texts over and over, which
  // people seldom do. The members are told in the chat, once.

  if (keepsComing(incoming, messages)) {
    log.info(`Message ${incoming.id} keeps coming. Skipping response.`);

    const told = messages.some((m) =>
      m.agent_id === agent.id && isInternal(m) && textOf(m) === REPEATS_NOTE &&
      +new Date(m.timestamp) > Date.now() - REPEATS_TIME_LIMIT
    );

    if (!told) {
      await client
        .from("messages")
        .insert({
          organization_id,
          conversation_id: conv.id,
          service: conv.service,
          organization_address: conv.organization_address,
          conversation_address: conv.address,
          agent_id: agent.id,
          content: {
            version: "1",
            internal: true,
            type: "text",
            kind: "text",
            text: REPEATS_NOTE,
          },
          status: {},
        })
        .throwOnError();
    }

    return;
  }

  // TEXT LIMITS
  //
  // A row holds at most what its service sends in one message (the database
  // refuses more, see limit_text_length), so a longer reply goes out as
  // several. The first piece keeps the message's own fields (what it replies
  // to, its artifacts); the rest follow as plain text of the same task. A
  // caption too long for its file follows the file as text.

  const limits = new Map<"text" | "file", number | null>();

  const textLimit = async (type: "text" | "file") => {
    if (!limits.has(type)) {
      const { data } = await client
        .rpc("text_limit", { service: conv.service, type })
        .throwOnError();
      limits.set(type, data);
    }
    return limits.get(type) ?? null;
  };

  const withinLimits = async <T extends MessageInsert>(messages: T[]) => {
    const result: T[] = [];

    for (const message of messages) {
      const content = message.content as OutgoingMessage;
      const limit = !isInternal(message) &&
          (content.type === "text" || content.type === "file") &&
          content.text
        ? await textLimit(content.type)
        : null;

      if (limit === null || [...content.text!].length <= limit) {
        result.push(message);
        continue;
      }

      const pieces = splitText(
        content.text!,
        await textLimit("text") ?? Infinity,
      );
      const head = content.type === "file"
        ? { ...content, text: undefined }
        : { ...content, text: pieces.shift() };

      result.push(
        { ...message, content: head },
        ...pieces.map((text) => ({
          ...message,
          content: {
            version: "1",
            type: "text",
            kind: "text",
            text,
            ...(content.task && { task: content.task }),
          },
        })),
      );
    }

    return result;
  };

  // REACH
  //
  // What can't reach the contact now is not queued: the service would refuse
  // it at dispatch, where the agent never hears it, and the part that went
  // may spend what the rest needed (a comment lets one text through). Nor is
  // an answer with a file that isn't there. Why, and whether an answer of
  // another shape could go; nothing when it can.
  // `complete`: no more of the answer follows.

  const refusal = async (rows: MessageInsert[], complete: boolean) => {
    const sends = rows
      .filter((m) => !isInternal(m))
      .map((m) => m.content as Send & { file?: FileMetadata });

    if (!sends.length) return;

    const missing = sends.flatMap(({ file }) => file?.missing ? [file] : []);
    const there = sends.filter(({ file }) => !file?.missing);

    const reach = await readReach(client, conv);
    const why = [
      ...missing.map(({ uri }) =>
        `There is no file ${uri}: name one that exists, or answer without it.`
      ),
      unsendable(conv.service, reach, there, {
        complete,
        textLimit: reach?.privately ? await textLimit("text") : undefined,
      }),
    ].filter(Boolean).join("\n");

    return why &&
      { why, reshape: !reach || reach.open || Boolean(reach.privately) };
  };

  // WELCOME MESSAGE
  //
  // The agent's, not the organization's — so it needs an agent; without
  // one, nobody greets. Still ahead of asking
  // the agent anything: it replaces the first answer rather than preceding it.
  //
  // Not in a DM: the member opened it, and the first word is theirs.

  if (
    conv.service !== "local" &&
    agent.extra.welcome_message &&
    !messages.some(spokenByUs)
  ) {
    const outgoing: MessageInsert = {
      organization_id: conv.organization_id,
      conversation_id: conv.id,
      service: conv.service,
      organization_address: conv.organization_address,
      conversation_address: conv.address,
      agent_id: agent.id,
      content: {
        version: "1",
        type: "text",
        kind: "text",
        text: agent.extra.welcome_message,
      },
    };

    log.info("Welcome message", (outgoing.content as TextPart).text);

    const welcome = await withinLimits([outgoing]);

    // Whole or not at all: where it can't reach them whole, the agent
    // answers instead.
    const refused = await refusal(welcome, true);

    if (refused) {
      log.info("Welcome message held back", refused.why);
    } else {
      await client
        .from("messages")
        .insert(welcome.map((message, index) => ({
          ...message,
          // Disambiguate by milliseconds index to ensure the insertion order.
          timestamp: new Date(Date.now() + index).toISOString(),
        })))
        .throwOnError();

      return;
    }
  }

  //---------------------------------------------------------------------------
  // Up to this point all checks passed. We can proceed with the response.
  //---------------------------------------------------------------------------

  // TYPING INDICATOR

  const indicateTyping = async (unread?: boolean) => {
    const ts = new Date().toISOString();

    const { error: typingIndicatorError } = await client
      .from("messages")
      .update({
        status: {
          // In team chat a read belongs to ONE member, so it is a map keyed
          // by the reader (the AI's agent id); outside it stays the scalar
          // receipt the peer's service understands.
          ...(unread && {
            read: conv.service === "local" ? { [agent.id]: ts } : ts,
          }),
          typing: ts,
        },
      })
      .eq("id", incoming.id);

    if (typingIndicatorError) {
      log.warn(
        "Failed to update incoming message typing indicator status.",
        typingIndicatorError,
      );
    }
  };

  indicateTyping(true);

  // The typing indicator will be dismissed once an agent respond,
  // or after 25 seconds. Hence, keep it alive. Some extra delay
  // is added to avoid race conditions with the response.
  const typingInterval = setInterval(indicateTyping, 30000);

  // CONTEXT

  agent.extra = withSecrets(agent.extra ?? {}, agent.decrypted_vault);

  // The posts the chat's comments are on: a comment says which only by the
  // publication it is filed in.
  const publications = [
    ...new Set(
      messages
        .filter((m) =>
          m.content.kind === "comment" && m.conversation_id !== conv.id
        )
        .map((m) => m.conversation_id),
    ),
  ];
  const posts = new Map<string, MessageRow>();
  if (publications.length) {
    const { data } = await client
      .from("messages")
      .select()
      .in("conversation_id", publications)
      .is("sender_address", null)
      .in("content->>kind", [...POST_KINDS])
      .order("timestamp")
      .throwOnError();
    for (const post of data as MessageRow[]) {
      if (!posts.has(post.conversation_id)) {
        posts.set(post.conversation_id, post);
      }
    }
  }

  const context = {
    organization,
    conversation,
    messages,
    posts,
    contact,
    agent: agent as AgentRowWithExtra,
    unavailable: [] as string[],
    last_step: false,
  };

  if (agent.extra.tools) {
    for (const tool of agent.extra.tools) {
      if ("label" in tool) {
        tool.label = sanitizeLabel(tool.label);
      }
    }
  }

  // REQUEST LOOP

  /**
   * agent.extra.tools
   *   - function
   *   - mcp
   *   - gemini: google_search, code_execution, url_context
   *   - openai: mcp, web_search_preview, file_search, image_generation, code_interpreter, computer_use_preview
   *   - anthropic: mcp*, bash, code_execution, computer, str_replace_based_edit_tool, web_search
   *
   * context.tools -> tools + expanded mcp tools
   */

  const mcpServers: Map<string, MCPServer> = new Map();

  let iteration = 0;
  const max_iterations = 10;
  // An answer of a shape that couldn't reach the contact is written again,
  // once.
  let rewritten = false;
  let shouldContinue = true;

  // Basic ReAct algorithm: stop if no tool uses are found.
  while (shouldContinue) {
    iteration++;

    let response: ResponseContext = {};

    try {
      if (iteration > max_iterations) {
        throw new Error("Max LLM iterations reached!");
      }

      // CHECK FOR PENDING PREPROCESSING

      while (org.extra.media_preprocessing?.mode === "active") {
        const pendingPreprocessing = messages.filter(
          (m) =>
            m.content.type === "file" &&
            m.status.pending && // Note: not using status.preprocessing to avoid race conditions with the media preprocessor Edge Function.
            !m.status.preprocessed &&
            +new Date(m.status.pending) >
              +new Date() - MEDIA_PREPROCESSING_TIMEOUT,
        );

        if (!pendingPreprocessing.length) {
          break;
        }

        // WAIT FOR THE PREPROCESSING TO COMPLETE

        log.info(
          `Waiting ${MEDIA_PREPROCESSING_POLLING_INTERVAL}ms for pending preprocessing to complete...`,
        );

        await new Promise((resolve) =>
          setTimeout(resolve, MEDIA_PREPROCESSING_POLLING_INTERVAL)
        );

        // Note: we could check for newer messages here too, but it would bloat the code.

        // RETRIEVE PROCESSED MESSAGES

        const { data: pending_messages } = await client
          .from("messages")
          .select()
          .in(
            "id",
            pendingPreprocessing.map((m) => m.id),
          )
          .throwOnError();

        // Update the messages with the pending processing.
        for (const pm of pending_messages) {
          const index = messages.findIndex((m) => m.id === pm.id);

          if (index > -1) {
            messages[index] = pm;
          }
        }
      }

      // CHECK WHETHER THE MESSAGE IS STILL TO BE ANSWERED

      const settled = settledBy(await readMessages({ spoken: true }));

      if (settled) {
        log.info(
          `Message ${settled.id} settled ${incoming.id} in conversation ${conv.id} while processing tool use messages and/or waiting for pending preprocessing. Skipping response.`,
        );

        // The one exit that bypasses the clearInterval below — without this,
        // the keep-alive goes on stamping `typing` until the isolate dies.
        clearInterval(typingInterval);

        return;
      }

      // MCP SERVERS INITIALIZATION
      // It is here because of multi-agents, which we are not using by the time being.

      const mcpServersToInit = (agent.extra.tools?.filter(
        (tool) =>
          tool.provider === "local" &&
          tool.type === "mcp" &&
          !mcpServers.has(tool.label) &&
          !context.unavailable.includes(tool.label),
      ) || []) as LocalMCPToolConfig[];

      // A server that cannot be reached does not silence the agent: it
      // answers with the tools it has, told which are missing, and the
      // organization's logs say why.
      const initialized = await Promise.allSettled(
        mcpServersToInit.map((tool) => initMCP(tool, context)),
      );

      for (const [index, result] of initialized.entries()) {
        if (result.status === "fulfilled") {
          mcpServers.set(result.value.label, result.value);
          continue;
        }

        const tool = mcpServersToInit[index];
        context.unavailable.push(tool.label);
        await reportUnreachable(client, context, tool, result.reason);
      }

      // CURRENT ITERATION TOOLS

      /**
       * Tools to be passed the agent are gruped in two main categories:
       * 1. Local tools
       * 2. External tools
       *
       * Local tools need to be passed to the agent with their input schema.
       * External tools do not require more than their tool config as it comes.
       *
       * We have the following tool types:
       * - `ToolInfo` to tag tool use/result messages with basic tool info (specially `label` and `name`).
       * - `ToolConfig` for agents to declare their tools (`label`, `name` might be unknown for MCP tools and others).
       * - `ToolDefinition`, which as its name suggests, defines the tool (`label` is unknown at definition, only `name`).
       * - `AgentTool`, the combination of config and definition, to be passed to the agent.
       */
      const tools: AgentTool[] = [];

      // On the last step it can only answer: a turn that ends on a tool leaves
      // whoever wrote without a word.
      context.last_step = iteration === max_iterations;
      const configs = context.last_step ? [] : agent.extra.tools || [];

      for (const toolConfig of configs) {
        if (toolConfig.provider !== "local") {
          continue;
        }

        switch (toolConfig.type) {
          case "function": {
            const unlabeledTool = Toolbox.function.find(
              (t) => t.name === toolConfig.name,
            );

            if (!unlabeledTool) {
              throw new Error(`Tool ${toolConfig.name} not found.`);
            }

            tools.push(unlabeledTool);

            break;
          }
          case "mcp": {
            const server = mcpServers.get(toolConfig.label);
            if (!server) continue; // unreachable this turn

            const unlabeledTools = server.tools;

            for (const unlabeledTool of unlabeledTools) {
              const labeledTool = {
                provider: toolConfig.provider,
                type: toolConfig.type,
                label: toolConfig.label,
                name: unlabeledTool.name,
                description: unlabeledTool.description,
                inputSchema: unlabeledTool
                  .inputSchema as z.core.JSONSchema.JSONSchema,
                outputSchema: unlabeledTool.outputSchema as
                  | z.core.JSONSchema.JSONSchema
                  | undefined,
                config: toolConfig.config,
              };

              tools.push(labeledTool);
            }

            break;
          }
          case "http":
          case "sql": {
            const unlabeledTools = Toolbox[toolConfig.type];

            for (const unlabeledTool of unlabeledTools) {
              const labeledTool = {
                ...unlabeledTool,
                label: toolConfig.label,
                config: toolConfig.config,
              };

              tools.push(labeledTool);
            }

            break;
          }
        }
      }

      // AGENT CLIENT REQUEST AND RESPONSE

      const handler = ProtocolFactory.getHandler(tools, context, client);

      const agentRequest = await handler.prepareRequest();

      const ask = async () =>
        handler.processResponse(await handler.sendRequest(agentRequest));

      // A model seldom breaks its answer twice. An empty one is no broken one:
      // the agent chose not to reply.
      response = await ask().catch((error) => {
        if (!(error instanceof UnreadableAnswer)) throw error;
        log.warn(`${error.message}. Asking once more`);
        return ask();
      });

      if (!response.messages?.length) {
        response.messages = [];
      }

      // TOOL USES AND RESULTS

      // A tool trace is one carrying `content.tool` — the same thing the
      // database reads to call the row internal.
      const toolUses = response.messages.filter(
        (m) =>
          isToolTrace(m) &&
          m.content.tool.provider === "local" &&
          m.content.type === "text",
      ) || [];

      for (const row of toolUses) {
        // `content.tool` is the tag, not `direction`: the database derives the
        // latter from the former, and a tool trace is the only content that
        // carries it.
        let content = row.content as InternalMessage;
        const toolInfo = content.tool;

        // Only needed to please the TypeScript compiler
        if (
          !toolInfo ||
          toolInfo.provider !== "local" ||
          content.type !== "text"
        ) {
          continue;
        }

        /**
         * # Tool uses and results within parallel tool use
         *
         * Chat Completions API produces a single message with several tool choices.
         * It expects tool results as single messages.
         *
         * On the other hand, Responses API and Messages API also produce a single with several tool uses.
         * But on the contrary, they expect tool results as a single message.
         *
         * Here, the adopted policy is to adhere to the WhatsApp API, this is one message per part.
         * A tool use/result is considered a part.
         */

        let parts: (Part & ToolInfo)[] = [];

        const agentTool = tools.find(
          (t) =>
            t.provider === toolInfo.provider &&
            t.type === toolInfo.type &&
            ("label" in toolInfo ? t.label === toolInfo.label : true) &&
            t.name === toolInfo.name,
        );

        try {
          if (!agentTool) {
            throw new Error(
              `Tool ${toolInfo.name} not found between available tools.`,
            );
          }

          const ajv = new Ajv2020();
          // Strip $schema since MCP SDK (via Zod) produces draft-07 schemas,
          // but Ajv is imported as the 2020-12 build and rejects unknown drafts.
          // deno-lint-ignore no-explicit-any
          const { $schema: _, ...schema } = agentTool.inputSchema as any;

          const args = JSON.parse(content.text);

          // When JSON parsing is done, the message is converted to a data part.
          content = {
            version: "1",
            internal: true,
            task: content.task,
            tool: toolInfo,
            ...(content.extra_content && {
              extra_content: content.extra_content,
            }),
            type: "data",
            kind: "data",
            data: args,
          };

          row.content = content;

          const valid = ajv.validate(schema, args);

          if (!valid) {
            throw new Error(
              `Tool input validation failed: ${JSON.stringify(ajv.errors)}`,
            );
          }

          switch (toolInfo.type) {
            case "custom":
            case "function": {
              const result = await agentTool.implementation(args);

              parts = [
                {
                  tool: {
                    ...toolInfo,
                    event: "result" as const,
                  },
                  type: "data",
                  kind: "data",
                  data: result,
                },
              ];

              break;
            }
            case "mcp": {
              const mcp = mcpServers.get(agentTool.label!);

              if (!mcp) {
                throw new Error(`MCP server ${agentTool.label} not found.`);
              }

              parts = await callTool(mcp, content, context, client);

              break;
            }
            case "http":
            case "sql": {
              const result = await agentTool.implementation(
                args,
                agentTool.config,
                context,
                client,
              );

              const part: DataPart & ToolInfo = {
                tool: {
                  ...toolInfo,
                  event: "result" as const,
                },
                type: "data",
                kind: "data",
                data: result,
              };

              parts = [part];

              if (result.file_uri) {
                const file = await getFileMetadata(client, result.file_uri);

                if (file.missing) {
                  throw new Error(`There is no file ${file.uri}`);
                }

                part.artifacts = [{ type: "file", kind: "document", file }];
              }

              break;
            }
          }
        } catch (error) {
          const errorMessage = (error as Error).message || String(error);

          log.warn("Tool error", { tool: toolInfo, error });

          parts = [
            {
              tool: {
                ...toolInfo,
                is_error: true,
                event: "result" as const,
              },
              type: "text",
              kind: "text",
              text: errorMessage,
            },
          ];
        }

        // TODO: Mutating the response object is not the most recommended way to do this
        // but it will be improved soon.
        const taskId = content.task?.id || crypto.randomUUID();

        for (const part of parts) {
          const message = part.type === "file"
            ? {
              organization_id,
              service: conv.service,
              organization_address: conv.organization_address,
              conversation_address: conv.address,
              agent_id: agent.id,
              content: {
                version: "1" as const,
                task: { id: taskId },
                ...part,
              } as OutgoingMessage,
            }
            : {
              organization_id,
              service: conv.service,
              organization_address: conv.organization_address,
              conversation_address: conv.address,
              agent_id: agent.id,
              content: {
                version: "1" as const,
                internal: true as const,
                task: { id: taskId },
                ...part,
              } as InternalMessage,
            };

          response.messages.push(message);
        }
      }

      if (!toolUses.length) {
        shouldContinue = false;

        await keepIssue(client, agent as AgentRowWithExtra);

        // The answer is in, and the model took seconds to write it: often
        // more than the peer takes to write again, or a member to answer.
        // After the peer's, this one would be a first reply to half of what
        // they said; after the organization's, a second one.
        const settled = settledBy(await readMessages({ spoken: true }));

        if (settled) {
          log.info(
            `Message ${settled.id} settled ${incoming.id} in conversation ${conv.id} while the agent was answering. Dropping its answer.`,
          );

          clearInterval(typingInterval);

          return;
        }
      }
    } catch (error) {
      shouldContinue = false;

      log.error("Error in agent client", error as Error);

      // The provider's own, whichever it is: both protocols ask it through
      // this client.
      if (error instanceof OpenAI.OpenAIError) {
        await keepIssue(client, agent as AgentRowWithExtra, error);
      }

      response.messages = [
        {
          organization_id,
          service: conv.service,
          organization_address: conv.organization_address,
          conversation_address: conv.address,
          // Agent errors are record-only: OpenBSP is a communication layer,
          // and internal rows never dispatch — errors are never spoken to
          // the end user.
          agent_id: agent.id,
          content: {
            version: "1" as const,
            // The declared record-only marker — this is the row that had no
            // other way to say it (an error carries no `tool`).
            internal: true as const,
            type: "text",
            kind: "text",
            text: error instanceof Error ? error.message : String(error),
          },
        },
      ];
    }

    // STORE CURRENT ITERATION MESSAGES

    if (response.messages?.length) {
      log.info("Agent response", response.messages.at(-1)?.content);

      let output = await withinLimits(response.messages);

      // What can't reach the contact goes back to the agent instead, as why
      // with what it said (failedTurnNote): mid-tools it writes on anyway; a
      // final answer is written again once, where another shape can go.
      const refused = await refusal(output, !shouldContinue);

      if (refused) {
        log.info("Agent answer refused", refused.why);

        const said = output
          .filter((m) => !isInternal(m))
          .map((m) => {
            const part = m.content as {
              type: string;
              kind?: string;
              text?: string;
            };
            return part.type === "text"
              ? part.text
              : `(${part.kind})${part.text ? ` ${part.text}` : ""}`;
          })
          .join("\n");

        output = [
          ...output.filter(isInternal),
          {
            organization_id,
            service: conv.service,
            organization_address: conv.organization_address,
            conversation_address: conv.address,
            agent_id: agent.id,
            content: {
              version: "1" as const,
              internal: true as const,
              type: "text",
              kind: "text",
              text: `${refused.why}\nWhat it said:\n${said}`,
            },
          },
        ];

        if (!shouldContinue && !rewritten && refused.reshape) {
          rewritten = true;
          shouldContinue = true;
        }
      }

      const output_messages = output.map((
        message,
        index,
      ) => ({
        ...message,
        ...(isInternal(message) && { status: {} }),
        // Make sure the messages have the correct addressing
        organization_id: conv.organization_id,
        conversation_id: conv.id,
        organization_address: conv.organization_address,
        conversation_address: conv.address,
        // Disambiguate by milliseconds index to ensure the insertion order.
        timestamp: new Date(Date.now() + index).toISOString(),
      }));

      try {
        // Insert and select the inserted messages
        const { data: inserted_messages } = await client
          .from("messages")
          .insert(output_messages)
          .select()
          .order("timestamp")
          .throwOnError();

        // Append generated messages to the context
        messages.push(...inserted_messages);
      } catch (storageError) {
        log.error("Failed to store agent response", storageError as Error);
        shouldContinue = false;
      }
    }
  }

  // TODO: take care of the typing interval corner cases
  clearInterval(typingInterval);

  // STORE RESPONSE

  /*
  if (response?.conversation) {
    const { error } = await client
      .from("conversations")
      .update({
        extra: response.conversation.extra,
      })
      .eq("id", incoming.conversation_id)

    if (error) {
      log.error("Failed to update conversation extra field.", error);
    }
  }
  */
}

/**
 * Takes the call for a message off the record the database keeps of it
 * (agent_calls), which repeats the ones still there. False when another call
 * of the same message took it.
 */
async function takeCall(message_id: string): Promise<boolean> {
  const { data } = await createUnsecureClient()
    .from("agent_calls")
    .delete()
    .eq("message_id", message_id)
    .select("message_id")
    .throwOnError();

  return data.length > 0;
}

Deno.serve(async (req) => {
  if (!isServiceRole(req.headers.get("Authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { record, attempt } = (await req.json()) as
    & WebhookPayload<MessageRow>
    & { attempt?: number };
  const incoming = record!;

  // Before the answer, which says the message is in hand: when it can't be
  // taken, the call fails and comes again.
  if (attempt && !(await takeCall(incoming.id))) {
    return new Response(null, { status: 202 });
  }

  if (attempt && attempt > 1) {
    log.warn("The agent got the message late: its earlier calls were lost", {
      message_id: incoming.id,
      attempt,
    });
  }

  // The caller is pg_net, which starts its next requests, every organization's
  // sends among them, once the slowest of these has its answer: it isn't kept
  // waiting for the agent's.
  const work = answer(incoming);

  if (
    inBackground(
      work.catch((error) =>
        log.error("Could not answer the message", {
          message_id: incoming.id,
          conversation_id: incoming.conversation_id,
          error: error instanceof Error ? error.stack : error,
        })
      ),
    )
  ) {
    return new Response(null, { status: 202 });
  }

  await work;
  return new Response("ok");
});
