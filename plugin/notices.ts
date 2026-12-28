/**
 * The notices the inbox and the status start with
 * (supabase/functions/_shared/notices.ts), for the signed-in user. What the
 * inbox told, and when, is kept on this computer, per organization.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfig, NOTICES_FILE, STATE_DIR } from "./config.ts";
import {
  dueNotices,
  type Notice,
  type NoticeReader,
  readNotices,
  type Told,
} from "../supabase/functions/_shared/notices.ts";
import type { Org } from "./org.ts";

export { describeNotices } from "../supabase/functions/_shared/notices.ts";

/** How the reader acts on a notice, in the tools or the commands they have. */
export type NoticeWords = Pick<NoticeReader, "join" | "reconnect">;

/** Every notice that stands; without an organization, the invitations. */
export async function standingNotices(
  supabase: SupabaseClient,
  org: Org | null,
  words: NoticeWords = {},
): Promise<Notice[]> {
  // The saved sign-in's; none with an API key.
  const { data: { session } } = await supabase.auth.getSession();
  return await readNotices({
    supabase,
    org: org ? { id: org.orgId, name: org.orgName } : undefined,
    agentId: org?.agentId,
    email: session?.user.email,
    appUrl: loadConfig().appUrl,
    ...words,
  });
}

function readTold(): Record<string, Told> {
  try {
    return JSON.parse(readFileSync(NOTICES_FILE, "utf8"));
  } catch {
    return {};
  }
}

/** Those the inbox tells now (dueNotices), remembered as told. */
export function tellNotices(org: Org, notices: Notice[]): Notice[] {
  const all = readTold();
  const { due, told } = dueNotices(notices, all[org.orgId] ?? {});
  if (told) {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      NOTICES_FILE,
      JSON.stringify({ ...all, [org.orgId]: told }, null, 2) + "\n",
      { mode: 0o600 },
    );
  }
  return due;
}
