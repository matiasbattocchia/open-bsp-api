/**
 * What the plugin's MCP server (server.ts) and the CLI (cli.ts) both do with
 * a signed-in user: send a reply, say what is set up. Whether a send may go
 * is the caller's: the server puts it to the user's permission mode, while the
 * CLI's user is the one who ran the command.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createLookup,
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
