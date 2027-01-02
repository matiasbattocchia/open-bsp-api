/**
 * What the plugin's MCP server (server.ts) and the CLI (cli.ts) both do with
 * a signed-in user: send a reply, publish a post, say what is set up. Whether
 * a send or a post may go is the caller's: the server puts it to the user's
 * permission mode, while the CLI's user is the one who ran the command.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  type CreatedPost,
  createLookup,
  createPost,
  isConversationId,
  noConversation,
  POST_EXTENSIONS,
  type PostFile,
  postFileFromUrl,
  postMimeType,
  type PostOptions,
  publishingAccount,
  replyContent,
} from "../supabase/functions/_shared/inbox.ts";
import {
  type Account,
  type Accounts,
  describeAccount,
  listAccounts,
  type Org,
} from "./org.ts";
import type { MessageContent, OutgoingMessageInsert } from "./types.ts";

export type Reply = {
  conversationId: string;
  text: string;
  /** The message this answers: a thread on Slack, a quote elsewhere. */
  replyTo?: string;
};

/**
 * Queues a text in a conversation, as the signed-in member, and returns the
 * service it goes out on. `approve` hears who it goes to and what it says
 * before it is queued, and throws to stop it.
 */
export async function sendReply(
  supabase: SupabaseClient,
  org: Org,
  reply: Reply,
  approve?: (to: string, text: string) => Promise<void>,
): Promise<string> {
  const { conversationId, text, replyTo } = reply;

  if (!conversationId) throw new Error("conversation_id is required");
  if (!text) throw new Error("text is required");

  // The conversation says where the message goes: its service, the account
  // that holds it, and the peer.
  const { data: conv } = isConversationId(conversationId)
    ? await supabase
      .from("conversations")
      .select(
        "id, organization_id, service, organization_address, address, name, type",
      )
      .eq("organization_id", org.orgId)
      .eq("id", conversationId)
      .maybeSingle()
      .throwOnError()
    : { data: null };

  if (!conv) throw new Error(noConversation(conversationId));

  // Filed where it goes: an answer to a comment with the comment, in its
  // post's publication.
  const { content, conversation_id } = await replyContent(
    supabase,
    conv,
    text,
    replyTo,
  );

  if (approve) {
    // A name the organization gave (a contact, the address book) wins over
    // the chat's own: a group's subject, the profile name it was opened with.
    const peer = await createLookup(supabase).contact(
      { ...conv, organization_id: org.orgId },
      conv.address,
    );
    const to = content.kind === "comment"
      ? "everyone (a public comment)"
      : peer.saved
      ? peer.name
      : conv.name ?? peer.name;
    await approve(`${to} on ${conv.service}`, text);
  }

  const insert: OutgoingMessageInsert = {
    organization_id: org.orgId,
    conversation_id,
    service: conv.service,
    organization_address: conv.organization_address,
    sender_address: null,
    // Sent as the signed-in member: Slack posts it with their own identity.
    // With an API key, as the organization.
    agent_id: org.agentId ?? null,
    content: content as MessageContent,
  };

  // The dispatch trigger routes it to the service (same as open-bsp-ui).
  const { error } = await supabase.from("messages").insert(insert);

  if (error) {
    throw new Error(
      `insert failed: ${error.message}${error.hint ? ` (${error.hint})` : ""}`,
    );
  }

  return conv.service;
}

export type Post = {
  /** The account it goes out on: its @username, or its address. */
  account: string;
  /**
   * The image or video: a file on this computer, or a public URL. Several, in
   * order, for an Instagram carousel or a TikTok photo post.
   */
  media: string | string[];
  caption?: string;
  story?: boolean;
  /** When to publish it, an ISO 8601 time; now when omitted. */
  at?: string;
  /** How the service publishes it, in its API's words (POST_OPTIONS_HELP). */
  options?: PostOptions;
};

/**
 * A file on this computer, uploaded to the organization's media where the
 * dispatcher signs a link to it for the service.
 */
async function uploadPostFile(
  supabase: SupabaseClient,
  org: Org,
  path: string,
): Promise<PostFile> {
  const mime_type = postMimeType(path);
  if (!mime_type) {
    throw new Error(
      `${path}: a post takes an image or a video (${
        POST_EXTENSIONS.join(" ")
      })`,
    );
  }

  const bytes = await readFile(path);
  // Named by its SHA-256, as every attachment is: one already stored is this
  // same file, so it isn't uploaded again (409: another upload got there
  // first).
  const hash = createHash("sha256").update(bytes).digest("base64url");
  const key = `organizations/${org.orgId}/attachments/${hash}`;
  const media = supabase.storage.from("media");

  const { data: stored } = await media.exists(key);
  if (!stored) {
    const { error } = await media.upload(key, bytes, {
      contentType: mime_type,
    });
    if (error && (error as { statusCode?: string }).statusCode !== "409") {
      throw new Error(`Could not upload ${path}: ${error.message}`);
    }
  }

  return {
    uri: `internal://media/${key}`,
    mime_type,
    name: basename(path),
    size: bytes.length,
  };
}

/**
 * Creates a post on one of the organization's accounts, published when `at`
 * comes. `approve` hears where it goes and what it says before anything is
 * uploaded or created, and throws to stop it.
 */
export async function publishPost(
  supabase: SupabaseClient,
  org: Org,
  accounts: Accounts,
  post: Post,
  approve?: (on: string, what: string) => Promise<void>,
): Promise<CreatedPost> {
  const media = [post.media].flat().filter(Boolean);
  if (!post.account) throw new Error("account is required");
  if (!media.length) throw new Error("media is required");

  const account = publishingAccount(accounts, post.account);

  if (approve) {
    await approve(
      `${account.label} (${account.service})${post.at ? ` at ${post.at}` : ""}`,
      [
        post.story ? "A story:" : undefined,
        media.map((m) => basename(m)).join(", "),
        post.caption,
      ].filter(Boolean).join(" "),
    );
  }

  const files = await Promise.all(
    media.map((m) =>
      /^https?:\/\//.test(m)
        ? postFileFromUrl(m)
        : uploadPostFile(supabase, org, m)
    ),
  );

  return await createPost(
    supabase,
    { orgId: org.orgId, agentId: org.agentId, accounts },
    { ...post, account: account.address, files },
  );
}

/**
 * The accounts a status shows: the connected ones, and those their service
 * disconnected (banned, logged out), which carry the problem until someone
 * sees to it. One a member disconnected carries none.
 */
export async function statusAccounts(
  supabase: SupabaseClient,
  orgId: string,
): Promise<Account[]> {
  const all = await listAccounts(supabase, orgId, { connected: false });
  return all.filter((a) => a.status === "connected" || a.issue);
}

/** Who is signed in, the organization they work in, and its accounts. */
export function describeSession(
  user: string | null,
  org: Org | null,
  accounts: Account[],
): string[] {
  return [
    user ? `Signed in as ${user}.` : "Not signed in.",
    `Organization: ${org ? org.orgName : "none"}.`,
    accounts.length ? "Accounts:" : "No accounts connected.",
    ...accounts.map((a) => `- ${describeAccount(a)}`),
  ];
}
