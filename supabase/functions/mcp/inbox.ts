// The inbox and replies through the remote server: the plugin's reading
// (_shared/inbox.ts), in UTC — the server doesn't know the reader's zone. A
// person's inbox picks up where it left off, kept on their membership; an API
// key keeps no place, so it passes `since` itself.
import {
  createLookup,
  createPost,
  FIRST_LOOK_BACK_MS,
  isConversationId,
  noConversation,
  postFileFromUrl,
  readConversation,
  type Reader,
  readInbox,
  replyContent,
  resolveAccounts,
} from "../_shared/inbox.ts";
import { type MetricsAsked, readMetrics } from "../_shared/metrics.ts";
import { describeNotices } from "../_shared/notices.ts";
import type { MessageInsert, PostOptions } from "../_shared/supabase.ts";
import { type Caller, remember, workspace } from "./caller.ts";
import { standingNotices, tellNotices } from "./notices.ts";

/** The conversation, if the caller may see it. */
async function conversation(caller: Caller, orgId: string, id: string) {
  const { data: conv } = isConversationId(id)
    ? await caller.supabase
      .from("conversations")
      .select(
        "id, organization_id, service, organization_address, address, name, type",
      )
      .eq("organization_id", orgId)
      .eq("id", id)
      .maybeSingle()
      .throwOnError()
    : { data: null };

  if (!conv) throw new Error(noConversation(id));
  return conv;
}

export async function inbox(
  caller: Caller,
  args: { conversation_id?: string; since?: string },
): Promise<string> {
  const { orgId, membership } = await workspace(caller);
  const reader: Reader = {
    orgId,
    agentId: membership?.agentId,
    // Named even once disconnected: what came before still reads by them.
    accounts: await resolveAccounts(caller.supabase, orgId, {
      connected: false,
    }),
    timeZone: "UTC",
  };

  if (args.conversation_id) {
    await conversation(caller, orgId, args.conversation_id);
    return await readConversation(
      caller.supabase,
      reader,
      args.conversation_id,
    );
  }

  if (args.since && isNaN(Date.parse(args.since))) {
    throw new Error("since must be an ISO 8601 time, e.g. 2026-11-24T09:00Z");
  }
  // As given: a cursor carries microseconds, which a Date would drop.
  const since = args.since?.trim();

  const reading = readInbox(caller.supabase, reader, {
    since: since ?? membership?.inboxCursor ??
      new Date(Date.now() - FIRST_LOOK_BACK_MS).toISOString(),
  });

  // Whoever answers with an API key may write to customers: the notices are
  // for the people of the organization, so only its status says them.
  if (caller.kind === "key") {
    const { text, cursor } = await reading;
    return cursor
      ? `${text}\n\nNext check: pass since ${cursor} to get only what came after.`
      : text;
  }

  const { agentId, orgName } = membership!;
  const [{ text, cursor }, standing] = await Promise.all([
    reading,
    standingNotices(caller, { id: orgId, name: orgName }, agentId),
  ]);
  const { due, remembered } = tellNotices(membership!, standing);

  // The place moves on, unless they asked for a time of their own.
  const place = !since && cursor ? { inbox_cursor: cursor } : undefined;
  if (place || remembered) {
    await remember(caller, membership!, { ...place, ...remembered });
  }
  return [...describeNotices(due), text].join("\n");
}

export async function reply(
  caller: Caller,
  args: { conversation_id: string; text: string; reply_to?: string },
): Promise<string> {
  const { orgId, membership } = await workspace(caller);
  if (!args.text) throw new Error("text is required");

  // The conversation says where the message goes: its service, the account
  // that holds it, and the peer. An organization's AI agent comes with a key,
  // and may be looking for the very chat it is in.
  const conv = await conversation(caller, orgId, args.conversation_id)
    .catch((error: Error) => {
      if (caller.kind === "key") {
        error.message +=
          " An AI agent doesn't need this tool to answer whoever just wrote to it: what it answers goes to them.";
      }
      throw error;
    });

  // Filed where it goes: an answer to a comment with the comment, in its
  // post's publication.
  const { content, conversation_id } = await replyContent(
    caller.supabase,
    conv,
    args.text,
    args.reply_to,
  );

  const insert = {
    organization_id: orgId,
    conversation_id,
    service: conv.service,
    organization_address: conv.organization_address,
    sender_address: null,
    // Sent as the person: Slack posts it with their own identity. A key's
    // message is the account's.
    agent_id: membership?.agentId ?? null,
    content,
  } as MessageInsert;

  // The dispatch trigger routes it to the service (same as open-bsp-ui).
  const { error } = await caller.supabase.from("messages").insert(insert);
  if (error) {
    throw new Error(
      `not sent: ${error.message}${error.hint ? ` (${error.hint})` : ""}`,
    );
  }

  if (content.kind === "comment") {
    return `Queued on ${conv.service}, in public: a comment${
      content.re_message_id ? " under theirs" : " on the post"
    }.`;
  }

  const to = conv.name ??
    (await createLookup(caller.supabase).contact(
      { ...conv, organization_id: orgId },
      conv.address,
    )).name;
  return `Queued on ${conv.service}, to ${to}.`;
}

/**
 * Creates a post on one of the organization's accounts, published when `at`
 * comes (now when omitted). The medium is a public URL the service fetches.
 */
export async function publish(
  caller: Caller,
  args: {
    account: string;
    media_url: string | string[];
    caption?: string;
    story?: boolean;
    at?: string;
    options?: PostOptions;
  },
): Promise<string> {
  const { orgId, membership } = await workspace(caller);

  const post = await createPost(caller.supabase, {
    orgId,
    agentId: membership?.agentId,
    accounts: await resolveAccounts(caller.supabase, orgId),
  }, {
    account: args.account,
    files: await Promise.all(
      [args.media_url].flat().map((url) => postFileFromUrl(url)),
    ),
    caption: args.caption,
    story: args.story,
    at: args.at,
    options: args.options,
  });

  return `Queued on ${post.service} (${post.account}), to publish at ${post.at}: publication ${post.id}. Cancel it before then by deleting the conversation (DELETE /rest/v1/conversations?id=eq.${post.id}).`;
}

/** How the organization's Instagram and TikTok accounts and posts do. */
export async function metrics(
  caller: Caller,
  args: MetricsAsked,
): Promise<string> {
  const { orgId } = await workspace(caller);

  return await readMetrics(caller.supabase, {
    orgId,
    accounts: await resolveAccounts(caller.supabase, orgId),
    timeZone: "UTC",
  }, args);
}
