/**
 * A contact's chat, as every reader rebuilds it. A conversation never mixes:
 * a comment is filed in its post's publication, and an answer under it with
 * it. A direct conversation's chat is its own rows plus what the contact said
 * in public — their comments on the account's posts — and the account's
 * public answers under those comments, so it holds everything said with them.
 * Others' comments stay out of it, even under the contact's: Bob's reply under
 * Ana's comment is Bob's, quoting Ana's.
 *
 * Shared by the inbox (plugin, remote MCP, CLI) and agent-client. The UI
 * mirrors the same rule on its store. A REST client reads the same three
 * queries.
 *
 * Neither Node nor Deno: the plugin bundles this for Node.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

/** The conversation a chat is read from. */
export type ChatConversation = {
  id: string;
  organization_id: string;
  service: string;
  organization_address: string;
  address: string;
  type: string | null;
  extra?: { announce?: boolean; admin?: boolean } | null;
};

/** Whether a group takes only its admins' messages, and the account is none. */
export function isAdminsOnly({ extra }: Pick<ChatConversation, "extra">) {
  return Boolean(extra?.announce && !extra.admin);
}

/** The services whose comments live in publications. */
const COMMENTING = new Set(["instagram", "tiktok"]);

/** Whether a conversation's chat takes in the contact's comments. */
export function holdsComments(conv: ChatConversation): boolean {
  return COMMENTING.has(conv.service) && (!conv.type || conv.type === "direct");
}

type Row = {
  id: string;
  timestamp: string;
  conversation_id: string;
  external_id: string | null;
};

// deno-lint-ignore no-explicit-any
type Query = any;

/**
 * A chat's rows, newest first: `scope` narrows each of the three queries
 * alike (a time range, say), and `limit` caps each and the result. `columns`
 * must include id, timestamp, conversation_id and external_id.
 */
export async function readChat<T extends Row>(
  supabase: SupabaseClient,
  conv: ChatConversation,
  columns: string,
  { scope = (q: Query) => q, limit }: {
    scope?: (query: Query) => Query;
    limit: number;
  },
): Promise<T[]> {
  const newest = (q: Query) =>
    scope(q).order("timestamp", { ascending: false }).limit(limit);

  // The organization is named for the index by chat and time, which starts with
  // it: without it a chat of tens of thousands of messages is read whole.
  const { data: own } = await newest(
    supabase
      .from("messages")
      .select(columns)
      .eq("organization_id", conv.organization_id)
      .eq("conversation_id", conv.id),
  ).throwOnError();

  if (!holdsComments(conv)) return own as T[];

  // What the contact said in public, filed in the posts' publications.
  const theirComments = () =>
    supabase
      .from("messages")
      .select(columns)
      .eq("organization_id", conv.organization_id)
      .eq("sender_address", conv.address)
      .eq("content->>kind", "comment")
      .eq("service", conv.service)
      .eq("organization_address", conv.organization_address)
      .neq("conversation_id", conv.id);

  const [{ data: comments }, { data: recent }] = await Promise.all([
    newest(theirComments()).throwOnError(),
    // The account's answers sit under any of their recent comments, the ones
    // outside `scope` too: an answer just now under yesterday's comment.
    theirComments()
      .order("timestamp", { ascending: false })
      .limit(limit)
      .throwOnError(),
  ]);

  const said = comments as T[];
  const under = recent as unknown as T[];
  const ids = under.flatMap((c) => c.external_id ? [c.external_id] : []);

  // The account's public answers under them.
  const answers = ids.length
    ? ((await newest(
      supabase
        .from("messages")
        .select(columns)
        .eq("organization_id", conv.organization_id)
        .in("conversation_id", [
          ...new Set(under.map((c) => c.conversation_id)),
        ])
        .is("sender_address", null)
        .eq("content->>kind", "comment")
        .in("content->>re_message_id", ids),
    ).throwOnError()).data as T[])
    : [];

  const byId = new Map<string, T>();
  for (const row of [...(own as T[]), ...said, ...answers]) {
    byId.set(row.id, row);
  }

  return [...byId.values()]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, limit);
}

/**
 * The direct conversation a contact's comment belongs to, in their chat: on
 * the same account, addressed by the comment's author. Undefined when the
 * webhook made none (it makes one for every commenter).
 */
export async function chatOfComment(
  supabase: SupabaseClient,
  comment: {
    organization_id: string;
    service: string;
    organization_address: string;
    sender_address: string | null;
  },
): Promise<string | undefined> {
  if (!comment.sender_address) return undefined;

  const { data } = await supabase
    .from("conversations")
    .select("id")
    .eq("organization_id", comment.organization_id)
    .eq("organization_address", comment.organization_address)
    .eq("service", comment.service)
    .eq("address", comment.sender_address)
    .maybeSingle()
    .throwOnError();

  return data?.id;
}
