/**
 * What the plugin's MCP server (server.ts) and the CLI (cli.ts) both do with
 * a signed-in user: send a reply, publish a post, say what is set up. Whether
 * a send or a post may go is the caller's: the server puts it to the user's
 * permission mode, while the CLI's user is the one who ran the command.
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  type CreatedPost,
  createLookup,
  createPost,
  type PostFile,
  postFileFromUrl,
  publishingAccount,
  replyContent,
} from "../supabase/functions/_shared/inbox.ts";
import type { Accounts, Org } from "./org.ts";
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
  const { data: conv } = await supabase
    .from("conversations")
    .select("service, organization_address, address, name")
    .eq("organization_id", org.orgId)
    .eq("id", conversationId)
    .maybeSingle()
    .throwOnError();

  if (!conv) throw new Error(`Conversation ${conversationId} not found`);

  const content = await replyContent(
    supabase,
    org.orgId,
    { id: conversationId, service: conv.service },
    text,
    replyTo,
  );

  if (approve) {
    const to = conv.name ??
      (await createLookup(supabase).contact(
        { ...conv, organization_id: org.orgId },
        conv.address,
      )).name;
    await approve(`${to} on ${conv.service}`, text);
  }

  const insert: OutgoingMessageInsert = {
    organization_id: org.orgId,
    conversation_id: conversationId,
    service: conv.service,
    organization_address: conv.organization_address,
    conversation_address: conv.address,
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
  /** The image or video: a file on this computer, or a public URL. */
  media: string;
  caption?: string;
  story?: boolean;
  /** When to publish it, an ISO 8601 time; now when omitted. */
  at?: string;
};

// The media a post takes, by extension, for a file on this computer.
const POST_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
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
  const mime_type = POST_MIME[extname(path).toLowerCase()];
  if (!mime_type) {
    throw new Error(
      `${path}: a post takes an image or a video (${
        Object.keys(POST_MIME).join(" ")
      })`,
    );
  }

  const bytes = await readFile(path);
  const key = `organizations/${org.orgId}/attachments/${randomUUID()}`;

  const { error } = await supabase.storage
    .from("media")
    .upload(key, bytes, { contentType: mime_type });
  if (error) throw new Error(`Could not upload ${path}: ${error.message}`);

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
  if (!post.account) throw new Error("account is required");
  if (!post.media) throw new Error("media is required");

  const account = publishingAccount(accounts, post.account);

  if (approve) {
    await approve(
      `${account.label} (${account.service})${post.at ? ` at ${post.at}` : ""}`,
      [
        post.story ? "A story:" : undefined,
        basename(post.media),
        post.caption,
      ].filter(Boolean).join(" "),
    );
  }

  const file = /^https?:\/\//.test(post.media)
    ? await postFileFromUrl(post.media)
    : await uploadPostFile(supabase, org, post.media);

  return await createPost(
    supabase,
    { orgId: org.orgId, agentId: org.agentId, accounts },
    { ...post, account: account.address, file },
  );
}

/** Who is signed in, the organization they work in, and its accounts. */
export function describeSession(
  user: string | null,
  org: Org | null,
  accounts: Accounts,
): string[] {
  const list = [...accounts.values()].map((a) => `${a.service} ${a.label}`);
  return [
    user ? `Signed in as ${user}.` : "Not signed in.",
    `Organization: ${org ? org.orgName : "none"}.`,
    `Accounts: ${list.join(", ") || "none connected"}.`,
  ];
}
