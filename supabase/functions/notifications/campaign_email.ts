import type { Database } from "../_shared/supabase.ts";
import type { Email } from "../_shared/email.ts";
import { date, type IssueRow, named } from "../_shared/account_issue.ts";

export type CampaignRow = Database["public"]["Tables"]["campaigns"]["Row"];

type Log = { at: string; event: string; reason?: string };

/**
 * A campaign the cron paused (run_campaign, campaign_message_failed), with
 * why: its last log. `account` is the account it sends from, null when it is
 * gone.
 */
export function campaignEmail(
  org: string,
  campaign: CampaignRow,
  account: IssueRow | null,
): Omit<Email, "to"> {
  const logs = (campaign.logs ?? []) as Log[];
  const last = logs.at(-1);
  const reason = (last?.reason ?? "").trim();
  const from = account ? `, on ${named(account)},` : "";

  return {
    subject: `Campaign "${campaign.name}" paused`,
    lines: [
      `${org}'s campaign "${campaign.name}"${from} paused itself on ${
        date(last?.at ?? campaign.updated_at)
      }. ${reason}${/[.!?]$/.test(reason) ? "" : "."}`,
      "What was about to go is held, and nobody on its list is lost. Set it running again when you're ready, and it goes on where it stopped:",
      `openbsp campaign --campaign ${campaign.id} --start`,
    ],
  };
}
