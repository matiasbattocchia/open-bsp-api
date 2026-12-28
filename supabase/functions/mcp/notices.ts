// The notices the inbox and the status start with (_shared/notices.ts). When
// a person's inbox told each is kept on their membership, as its place is.
import { dueNotices, type Notice, readNotices } from "../_shared/notices.ts";
import { APP_URL } from "../_shared/urls.ts";
import type { HumanAgentExtra } from "../_shared/types/extra_types.ts";
import type { Caller, Membership } from "./caller.ts";

/** Every notice that stands; without an organization, the invitations. */
export async function standingNotices(
  caller: Caller,
  org?: { id: string; name: string },
  agentId?: string,
): Promise<Notice[]> {
  return await readNotices({
    supabase: caller.supabase,
    org,
    agentId,
    appUrl: APP_URL,
    ...(caller.kind === "person" && {
      email: caller.email,
      join: ({ id }) => `set_organization joins it (join: ${id}).`,
      reconnect: "the connect tool",
    }),
  });
}

/**
 * Those the inbox tells now (dueNotices), and what to remember of them, when
 * it changed: merged in, so one forgotten goes as null.
 */
export function tellNotices(
  { noticesTold }: Membership,
  notices: Notice[],
): { due: Notice[]; remembered?: NonNullable<HumanAgentExtra["mcp"]> } {
  const { due, told } = dueNotices(notices, noticesTold);
  if (!told) return { due };

  const forgotten = Object.keys(noticesTold).filter((id) => !(id in told));
  return {
    due,
    remembered: {
      notices: {
        ...told,
        ...Object.fromEntries(forgotten.map((id) => [id, null])),
      },
    },
  };
}
