import type { SupabaseClient } from "@supabase/supabase-js";
import type { FilePart, PostPart } from "./types/message_types.ts";

/** The account a post is on. */
export type PostAccount = {
  organization_id: string;
  service: "instagram" | "tiktok";
  address: string;
};

/** A post the account made elsewhere, as its service describes it. */
export type PostSeen = {
  content: FilePart | PostPart;
  /** When it was published, when the service says. */
  timestamp?: string;
};

/**
 * The publication of one of the account's posts, by the service's id for it,
 * and its conversation id. A post published from here has one already. One
 * the account made elsewhere (the Instagram or TikTok app) gets it when
 * something first names it - a comment, a story reply, a share - holding the
 * post as `describe` tells it, filed as already sent.
 *
 * Two webhooks meeting the same post at once make one: the publication's
 * external_id is unique per account, and the post row's per organization.
 */
export async function ensurePublication(
  client: SupabaseClient,
  account: PostAccount,
  postId: string,
  describe: () => Promise<PostSeen>,
): Promise<string> {
  const find = async () =>
    (await client
      .from("conversations")
      .select("id")
      .eq("organization_id", account.organization_id)
      .eq("organization_address", account.address)
      .eq("service", account.service)
      .eq("external_id", postId)
      .maybeSingle()
      .throwOnError()).data?.id as string | undefined;

  const known = await find();
  if (known) return known;

  const seen = await describe();

  const { data: created } = await client
    .from("conversations")
    .upsert({
      organization_id: account.organization_id,
      service: account.service,
      organization_address: account.address,
      // Its own id, which the database sets whatever is given.
      address: "",
      type: "publication",
      external_id: postId,
    }, {
      onConflict: "organization_id,organization_address,service,external_id",
      ignoreDuplicates: true,
    })
    .select("id")
    .maybeSingle()
    .throwOnError();

  const id = created?.id ?? await find();
  if (!id) throw new Error(`Could not make a publication for post ${postId}`);

  const timestamp = seen.timestamp ?? new Date().toISOString();

  await client
    .from("messages")
    .upsert({
      organization_id: account.organization_id,
      conversation_id: id,
      external_id: postId,
      content: { version: "1", ...seen.content },
      // Published already: nothing to dispatch.
      status: { sent: timestamp },
      timestamp,
    }, { onConflict: "organization_id,external_id", ignoreDuplicates: true })
    .throwOnError();

  return id;
}

/**
 * Makes sure a contact has a direct conversation on the account: someone who
 * only commented has no DM, and their chat (their comments, _shared/chat.ts)
 * is read from it.
 */
export async function ensureDirect(
  client: SupabaseClient,
  account: PostAccount,
  address: string,
): Promise<void> {
  await client
    .from("conversations")
    .upsert({
      organization_id: account.organization_id,
      service: account.service,
      organization_address: account.address,
      address,
      type: "direct",
    }, {
      onConflict: "organization_id,organization_address,service,address",
      ignoreDuplicates: true,
    })
    .throwOnError();
}
