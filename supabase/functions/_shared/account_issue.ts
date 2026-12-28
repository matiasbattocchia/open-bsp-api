/**
 * An account the service broke, in words: what happened, what it stopped and
 * what to do. The email about it says this, and so do the notices of the
 * plugin, the CLI and the remote MCP server (notices.ts); neither Node nor
 * Deno.
 */

/**
 * An OrganizationAddressIssue as a reader takes it. Its own file imports what
 * the plugin's import map lacks.
 */
export type Issue = {
  reason: string;
  until?: string;
  detail?: string;
  url?: string;
};

/** The columns of an organizations_addresses row that this reads. */
export type IssueRow = {
  service: string;
  address: string;
  agent_id: string | null;
  extra: unknown;
  issue: unknown;
};

/** The services as a reader knows them. */
export const SERVICE_NAME: Record<string, string> = {
  whatsapp: "WhatsApp",
  "whatsapp-web": "WhatsApp Web",
  instagram: "Instagram",
  tiktok: "TikTok",
  slack: "Slack",
  telegram: "Telegram",
};

/** Where to ask OpenBSP about a decision on an account. */
const COMMUNITY = "https://chat.whatsapp.com/Ch6AwZizSDt5quzHodcYh5";

/** Where Meta reviews what it decided on a WhatsApp Business account. */
const APPEAL =
  "If you think it's a mistake, request a review from Meta in Business Support Home (business.facebook.com/business-support-home), also linked from WhatsApp Manager.";

/** How the account reads in the app: its number, or its @username. */
function label(row: IssueRow) {
  const extra = (row.extra ?? {}) as {
    phone_number?: string;
    username?: string;
  };
  if (row.service === "instagram" || row.service === "tiktok") {
    return extra.username ? `@${extra.username}` : row.address;
  }
  // A Telegram address is a user id, and no number.
  if (row.service === "telegram" && !extra.phone_number) return row.address;
  // Older WhatsApp rows keep the number formatted, "+1 555 616 1619".
  return `+${(extra.phone_number || row.address).replace(/^\+/, "")}`;
}

/**
 * The account as a sentence names it: the service and its number or
 * @username, a Slack workspace, or a member's own Slack account.
 */
export function named(row: IssueRow) {
  const service = SERVICE_NAME[row.service] ?? row.service;
  if (row.service === "slack") {
    if (row.agent_id) return `your ${service} account`;
    const extra = (row.extra ?? {}) as { team_name?: string };
    return `${service} workspace ${extra.team_name || row.address}`;
  }
  return `${service} ${label(row)}`;
}

const capitalized = (text: string) => text[0].toUpperCase() + text.slice(1);

/** What a restriction stops, by Meta's name for it. */
const RESTRICTION: Record<string, string> = {
  RESTRICTED_BIZ_INITIATED_MESSAGING:
    "it can't start conversations, only reply to customers who write first",
  RESTRICTED_CUSTOMER_INITIATED_MESSAGING: "it can't reply to customers",
  RESTRICTED_ADD_PHONE_NUMBER_ACTION: "no numbers can be added to it",
};

/** Why Meta took a coexistence number away, when it says. */
const REMOVED: Record<string, string> = {
  ACCOUNT_DISCONNECTED:
    "The number was disconnected from OpenBSP in the WhatsApp Business app.",
  CHANGE_NUMBER: "The number was changed in the WhatsApp Business app.",
  PRIMARY_INACTIVITY:
    "The WhatsApp Business app went too long without being opened on the phone.",
  USER_RE_REGISTERED: "The number was registered on WhatsApp again.",
};

export function date(iso: string) {
  return new Date(iso).toLocaleString("en-US", {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  });
}

/** What happened and what it stopped, by the issue's reason. */
function cause(row: IssueRow, issue: Issue): string[] {
  const reinstated = "It reconnects by itself if Meta reinstates the account.";

  switch (issue.reason) {
    case "logged_out":
      return [
        row.service === "telegram"
          ? "Telegram ended the session: it was closed from another device, or the account was deleted."
          : "WhatsApp unlinked the device: it was logged out from the phone, or the phone went too long without connecting.",
        "Messages aren't sent or received until it's reconnected.",
      ];
    case "replaced":
      return [
        "Another connection took over the WhatsApp Web session.",
        "Messages aren't sent or received until the bridge restarts; it reconnects by itself then.",
      ];
    case "outdated":
      return [
        "WhatsApp stopped accepting the bridge's client until it's updated.",
        "Messages aren't sent or received meanwhile; it reconnects by itself once the bridge is updated.",
      ];
    case "banned":
      if (row.service === "whatsapp") {
        return [
          "Meta disabled the WhatsApp Business account for violating its policies.",
          `Messages aren't sent or received. ${reinstated}`,
          APPEAL,
        ];
      }
      if (row.service === "telegram") {
        return [
          "Telegram banned the account.",
          "Messages aren't sent or received. If you think it's a mistake, the account's owner can appeal to Telegram, and connect it again if Telegram gives it back.",
        ];
      }
      return [
        `WhatsApp temporarily banned the number${
          issue.until ? ` until ${date(issue.until)}` : ""
        }.`,
        "Messages aren't sent or received meanwhile. Reconnect it once the ban lifts.",
      ];
    case "violation":
      return [
        `Meta reported a policy violation on the WhatsApp Business account${
          issue.detail
            ? `: ${issue.detail.toLowerCase().replaceAll("_", " ")}`
            : ""
        }.`,
        `Messages aren't sent or received. ${reinstated}`,
        APPEAL,
      ];
    case "restricted":
      if (row.service === "telegram") {
        return [
          "Telegram froze the account: it receives messages, and can't send any.",
          "Telegram's app says why, and lets the account's owner appeal. This goes away by itself once Telegram lifts it.",
        ];
      }
      return [
        `Meta restricted the WhatsApp Business account${
          issue.until ? ` until ${date(issue.until)}` : ""
        }: ${
          (issue.detail ?? "").split(",").filter(Boolean).map((type) =>
            RESTRICTION[type] ?? type.toLowerCase().replaceAll("_", " ")
          ).join("; ")
        }.`,
        "Everything else keeps working, and the restriction lifts by itself.",
        APPEAL,
      ];
    case "locked":
      return [
        "Meta locked the WhatsApp Business account, for violating its policies or because the two-step verification PIN doesn't match.",
        "Messages can't be sent until Meta unlocks it.",
        APPEAL,
      ];
    case "expired":
      return row.service === "instagram"
        ? [
          "Instagram's access expired or was revoked, as happens after a password change.",
          "Messages can't be sent until it's reconnected.",
        ]
        : [
          "The access the account gave OpenBSP expired or was revoked.",
          "Messages can't be sent until it's reconnected.",
        ];
    case "removed":
      return [
        row.service === "instagram"
          ? "OpenBSP was removed from the Instagram account's settings."
          : row.service === "slack"
          ? "OpenBSP was removed from the Slack workspace, or its access revoked."
          : (issue.detail && REMOVED[issue.detail]) ||
            "OpenBSP's access to the WhatsApp Business account was removed in Meta.",
        "Messages aren't sent or received until it's reconnected.",
      ];
    case "offboarded":
      return [
        "The WhatsApp Business app stopped sharing the number with OpenBSP, after a change of phone or the number being registered again.",
        "Messages aren't sent or received meanwhile. It reconnects by itself once the app is set up again.",
      ];
    case "deleted":
      return [
        "The number or its WhatsApp Business account was deleted in Meta.",
        "Messages can't be sent or received with it anymore.",
      ];
    case "payment":
      return [
        "Meta refuses its templates over the WhatsApp Business account's billing.",
        "Replies within a contact's 24-hour window still go out; templates fail until it's sorted out in Meta.",
      ];
    case "moved":
      return [
        "It was connected to another organization on OpenBSP. An account works in one organization at a time: the last one to connect it.",
        "Its conversations so far stay here. If it belongs here, connect it again.",
      ];
    default:
      return [issue.detail ?? issue.reason];
  }
}

/**
 * An account the service broke, the same for everyone who hears of it. A dead
 * token, a restriction, a lock and a refused payment leave the account
 * connected, the rest disconnect it.
 */
export function describeIssue(org: string, row: IssueRow, appUrl: string): {
  /** What is wrong with it, in a line. */
  subject: string;
  /** What OpenBSP did about it, when it disconnected the account. */
  lead: string[];
  /** What happened, what it stopped, and who to ask. */
  lines: string[];
  action: { label: string; url: string };
  /** Connecting it again is what fixes it, and is the reader's move. */
  reconnect: boolean;
} {
  const issue = row.issue as Issue;
  const account = named(row);
  // Of the bans, WhatsApp Web's alone lifts by itself.
  const reconnect = ["logged_out", "expired", "removed"].includes(
    issue.reason,
  ) || (issue.reason === "banned" && row.service === "whatsapp-web");

  const subject = {
    expired: `${capitalized(account)} needs reconnecting on ${org}`,
    restricted: `${capitalized(account)} is restricted on ${org}`,
    locked: `${capitalized(account)} is locked on ${org}`,
    payment: `${capitalized(account)} can't send templates on ${org}`,
  }[issue.reason as string] ??
    `${capitalized(account)} was disconnected from ${org}`;

  return {
    subject,
    lead: ["expired", "restricted", "locked", "payment"].includes(issue.reason)
      ? []
      // A violation is reported by Meta, and the disconnect is ours.
      : issue.reason === "violation"
      ? [
        `To protect the platform, OpenBSP disconnected ${account} from ${org}.`,
      ]
      : [`${capitalized(account)} was disconnected from ${org} on OpenBSP.`],
    lines: [
      ...cause(row, issue),
      // Meta's decisions, which OpenBSP acts on.
      ...(row.service === "whatsapp" &&
          ["violation", "banned", "restricted", "locked"].includes(
            issue.reason,
          )
        ? [`Questions for OpenBSP: ${COMMUNITY}`]
        : []),
    ],
    action: issue.reason === "payment" && issue.url
      ? { label: "Fix it in Meta", url: issue.url }
      : {
        label: reconnect ? "Reconnect" : "See account",
        // Slack accounts have no page of their own.
        url: row.service === "slack"
          ? `${appUrl}/integrations`
          : `${appUrl}/integrations/${row.service}/${
            encodeURIComponent(row.address)
          }`,
      },
    reconnect,
  };
}
