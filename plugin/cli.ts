#!/usr/bin/env node
/**
 * The OpenBSP CLI: the plugin's tools as commands, for people and for agents
 * with a shell. Published to npm as @openbsp/cli (cli/package.json), bundled
 * from here by `deno task bundle:cli`.
 *
 * It signs in like the plugin (a browser sign-in, the session kept in
 * ~/.openbsp), or with OPENBSP_API_KEY, an organization's API key. Whoever
 * runs a command is the one who approves it: nothing asks first.
 */

import { parseArgs } from "node:util";
import process from "node:process";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pkg from "../cli/package.json" with { type: "json" };
import {
  clearSavedSession,
  createSupabaseClient,
  type Provider,
  PROVIDERS,
  restoreSession,
  startLogin,
} from "./auth.ts";
import { loadConfig, STATE_DIR, updateConfig } from "./config.ts";
import { ALLOWED_PATH_PREFIXES, request } from "./api.ts";
import { readInbox } from "./inbox.ts";
import {
  describeNotices,
  type NoticeWords,
  standingNotices,
} from "./notices.ts";
import type { PostOptions } from "../supabase/functions/_shared/inbox.ts";
import {
  acceptInvitation,
  createOrg,
  listInvitations,
  listOrgs,
  type Org,
  resolveAccounts,
  type Role,
} from "./org.ts";
import {
  describeSession,
  publishPost,
  sendReply,
  statusAccounts,
} from "./core.ts";
import { campaignColumns, describeCampaign, runCampaign } from "./campaign.ts";
import { API_REFERENCE } from "../supabase/functions/_shared/api_reference.ts";
import { apiKeyHash } from "../supabase/functions/_shared/crypto.ts";
import { inOrganization } from "../supabase/functions/_shared/organizations.ts";
import {
  METRICS_DAYS,
  readMetrics,
} from "../supabase/functions/_shared/metrics.ts";

const HELP =
  `openbsp ${pkg.version}: read and answer WhatsApp, Instagram, TikTok and
Slack messages, and reach the whole OpenBSP API.

Usage:
  openbsp login [--github]          Sign in in the browser (Google, or GitHub)
  openbsp logout                    Sign out on this computer
  openbsp status                    Who is signed in, the organization, its accounts

  openbsp orgs                      Your organizations and invitations
  openbsp orgs use <id|name>        Work in another organization
  openbsp orgs create <name>        Create one, and work in it
  openbsp orgs join [invitation]    Accept an invitation, and work in it

  openbsp inbox [--since <when>]    What people wrote since the last check
  openbsp inbox <conversation>      One conversation, opened
  openbsp reply <conversation> [text] [--reply-to <message>]
                                    Send a text (no text: read from stdin)
  openbsp publish <account> <media> [caption] [--story] [--at <time>]
                                    Publish a post on Instagram or TikTok:
                                    an image or a video, a file or a URL;
                                    several, comma-separated, for a carousel
  openbsp campaign <list> --template <name> [--account <account>] [--start]
                                    Send a WhatsApp template to a list: a CSV
                                    or JSON file (- reads stdin) with an
                                    address column and one per variable; a
                                    draft unless --start
  openbsp campaign --template <name> [--account <account>]
                                    The columns that template's list takes
  openbsp campaign [list] --campaign <id> [--start]
                                    Add to a campaign; start or resume it, or
                                    change its --daily-batch-size,
                                    --daily-batch-ramp and
                                    --stop-rate-threshold
  openbsp metrics [account|publication] [--days <n>]
                                    How the Instagram and TikTok accounts and
                                    their posts are doing; one account in
                                    full, or one post

  openbsp api [method] <path> [--data <json|@file|->] [-H "Name: value"]
                                    Call the API: GET (default), POST, PATCH,
                                    PUT, DELETE on /rest/v1/ or /functions/v1/,
                                    in the organization you work in unless you
                                    give another's organization_id
  openbsp docs                      The API reference

Options:
  --since <when>       A time (2026-11-28T10:00:00Z) or an age (30m, 2h, 1d);
                       reading from it leaves the last check's place alone
  --story              publish: an Instagram story instead of a post or reel;
                       it takes no caption
  --at <time>          publish, campaign: when (2026-12-01T15:00:00Z); now
                       when omitted
  --options <json>     publish: how the service publishes it, in its API's
                       words ({"collaborators": ["ana"]}; see openbsp docs)
  --template <name>    campaign: the WhatsApp template
  --language <code>    campaign: the template's language, when it has several
  --account <account>  campaign: the WhatsApp account, by its number; needed
                       when there are several
  --name <name>        campaign: its name (the template and the date when
                       omitted)
  --set <col>=<value>  campaign: a value for every recipient, such as a media
                       header's link (--set header=https://…)
  --start              campaign: set it running, now or --at a time
  --campaign <id>      campaign: add the list to this one, or --start it
  --daily-batch-size <n>
                       campaign: at most n messages a day (the portfolio's
                       own limit still applies)
  --daily-batch-ramp <percent>
                       campaign: with a daily batch, each day up to this much
                       more than the day before sent
  --stop-rate-threshold <percent>
                       campaign: pause it when this share of those it reached
                       (5 at least) stop the account's marketing (default 2)
  --days <n>           metrics: how many days back (default ${METRICS_DAYS})
  --json               status and orgs as JSON
  -h, --help           This help
  -v, --version        The version

Environment:
  OPENBSP_API_KEY  An organization's API key, instead of signing in
  SUPABASE_URL, SUPABASE_ANON_KEY   Another OpenBSP backend

State (sign-in, organization, the inbox's place): ${STATE_DIR}`;

// ── Signing in ──────────────────────────────────────────────────────────

class UsageError extends Error {}

type Session = {
  supabase: SupabaseClient;
  /** Who is signed in; an API key's name with a key. */
  user: string;
  /** With an API key, its organization; else chosen on demand. */
  org?: Org;
  apiKey?: string;
};

async function signedIn(): Promise<Session> {
  const apiKey = process.env.OPENBSP_API_KEY;

  if (apiKey) {
    const { supabaseUrl, supabaseAnonKey } = loadConfig();
    // The key goes in its own header; RLS resolves the organization from it.
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { "api-key": apiKey } },
    });
    const { data: key } = await supabase
      .from("api_keys")
      .select("name, organization_id, role, organizations(name)")
      .eq("key_hash", await apiKeyHash(apiKey))
      .maybeSingle()
      .throwOnError();
    if (!key) throw new Error("OPENBSP_API_KEY is not a key OpenBSP knows");

    const orgName = (key.organizations as unknown as { name?: string } | null)
      ?.name;
    return {
      supabase,
      user: `the API key ${key.name}`,
      org: {
        orgId: key.organization_id,
        orgName: orgName ?? key.organization_id,
        role: key.role as Role,
      },
      apiKey,
    };
  }

  const supabase = createSupabaseClient();
  const user = await restoreSession(supabase);
  if (!user) {
    throw new Error(
      "not signed in: run `openbsp login`, or set OPENBSP_API_KEY",
    );
  }
  return { supabase, user };
}

/** The organization to work in: the one chosen with `orgs use`, else the first. */
async function workingOrg(session: Session): Promise<Org> {
  if (session.org) return session.org;

  const orgs = await listOrgs(session.supabase);
  if (orgs.length === 0) {
    throw new Error(
      "no organization yet: `openbsp orgs create <name>`, or `openbsp orgs join` an invitation",
    );
  }

  const { orgId } = loadConfig();
  const org = orgId ? orgs.find((o) => o.orgId === orgId) : orgs[0];
  if (!org) {
    throw new Error(
      `the organization ${orgId} is gone: \`openbsp orgs use\` another`,
    );
  }
  return session.org = org;
}

async function login(provider: Provider): Promise<void> {
  const supabase = createSupabaseClient();
  const pending = await startLogin(supabase, provider);
  process.once("SIGINT", () => pending.cancel());

  console.error(
    `Sign in with ${
      PROVIDERS[provider]
    } in your browser. If it didn't open, visit:\n\n  ${pending.url}\n`,
  );
  const user = await pending.session;
  console.log(`Signed in as ${user}.`);

  const orgs = await listOrgs(supabase);
  console.log(
    orgs.length
      ? `Organizations: ${orgs.map((o) => o.orgName).join(", ")}.`
      : "No organization yet: `openbsp orgs create <name>`, or `openbsp orgs join` an invitation.",
  );
}

async function logout(): Promise<void> {
  const supabase = createSupabaseClient();
  if (await restoreSession(supabase)) {
    await supabase.auth.signOut({ scope: "local" }).catch(() => {});
  }
  clearSavedSession();
  console.log("Signed out.");
}

// ── Organizations ───────────────────────────────────────────────────────

const NOTICE_WORDS: NoticeWords = {
  join: ({ id }) => `Join it: openbsp orgs join ${id}`,
};

async function status(json: boolean): Promise<void> {
  const session = await signedIn();
  const org = await workingOrg(session).catch(() => null);
  const [accounts, notices] = await Promise.all([
    org ? statusAccounts(session.supabase, org.orgId) : [],
    standingNotices(session.supabase, org, NOTICE_WORDS),
  ]);

  if (json) {
    return print({
      notices: notices.map(({ id, text }) => ({ id, text })),
      user: session.user,
      organization: org && { id: org.orgId, name: org.orgName, role: org.role },
      accounts: accounts.map((a) => ({
        address: a.address,
        service: a.service,
        label: a.label,
        status: a.status,
        issue: a.issue,
        new_scopes: a.newScopes,
      })),
    });
  }
  console.log(
    [
      ...describeNotices(notices),
      ...describeSession(session.user, org, accounts),
    ].join("\n"),
  );
}

async function orgs(args: string[], json: boolean): Promise<void> {
  const session = await signedIn();
  if (session.org) {
    throw new Error("an API key is for one organization: sign in to choose");
  }
  const { supabase } = session;
  const [sub, ...rest] = args;

  if (!sub) {
    const list = await listOrgs(supabase);
    const invitations = await listInvitations(supabase);
    const current = list.length ? await workingOrg(session) : undefined;
    if (json) {
      return print({
        organizations: list.map((o) => ({
          id: o.orgId,
          name: o.orgName,
          role: o.role,
          current: o.orgId === current?.orgId,
        })),
        invitations,
      });
    }
    for (const o of list) {
      const mark = o.orgId === current?.orgId ? "*" : " ";
      console.log(`${mark} ${o.orgName}  ${o.role}  ${o.orgId}`);
    }
    if (!list.length) console.log("No organization yet.");
    for (const i of invitations) {
      console.log(
        `  invited to ${i.organization_name ?? i.organization_id} as ${i.role}${
          i.invited_by_name ? ` by ${i.invited_by_name}` : ""
        }: \`openbsp orgs join ${i.id}\``,
      );
    }
    return;
  }

  if (sub === "use") {
    const wanted = rest.join(" ").trim();
    if (!wanted) throw new UsageError("orgs use <id|name>");
    const list = await listOrgs(supabase);
    const org = list.find((o) => o.orgId === wanted) ??
      list.find((o) => o.orgName.toLowerCase() === wanted.toLowerCase());
    if (!org) {
      throw new Error(
        `no organization ${wanted}; yours: ${
          list.map((o) => o.orgName).join(", ") || "none"
        }`,
      );
    }
    updateConfig({ orgId: org.orgId });
    console.log(`Working in ${org.orgName}.`);
    return;
  }

  if (sub === "create") {
    const name = rest.join(" ").trim();
    if (!name) throw new UsageError("orgs create <name>");
    updateConfig({ orgId: await createOrg(supabase, name) });
    console.log(`Created ${name}, and working in it.`);
    return;
  }

  if (sub === "join") {
    const invitations = await listInvitations(supabase);
    const invitation = rest[0]
      ? invitations.find((i) => i.id === rest[0])
      : invitations.length === 1
      ? invitations[0]
      : undefined;
    if (!invitation) {
      throw new Error(
        invitations.length
          ? "say which: `openbsp orgs` lists the invitations"
          : "no invitation waiting for you",
      );
    }
    updateConfig({ orgId: await acceptInvitation(supabase, invitation) });
    console.log(
      `Joined ${
        invitation.organization_name ?? invitation.organization_id
      }, and working in it.`,
    );
    return;
  }

  throw new UsageError(`orgs ${sub}`);
}

// ── Messages ────────────────────────────────────────────────────────────

/** An age (30m, 2h, 1d) or a time, as an ISO timestamp. */
function since(value: string): string {
  const age = value.match(/^(\d+)([mhd])$/);
  if (age) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[age[2]]!;
    return new Date(Date.now() - Number(age[1]) * unit).toISOString();
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    throw new UsageError(`--since ${value}: a time, or an age like 2h`);
  }
  return new Date(time).toISOString();
}

async function inbox(args: string[], from?: string): Promise<void> {
  const session = await signedIn();
  const org = await workingOrg(session);
  const accounts = await resolveAccounts(session.supabase, org.orgId);
  console.log(
    await readInbox(session.supabase, org, accounts, args[0], {
      since: from && since(from),
      notes: [],
      words: NOTICE_WORDS,
    }),
  );
}

async function reply(args: string[], replyTo?: string): Promise<void> {
  const [conversationId, ...words] = args;
  if (!conversationId) throw new UsageError("reply <conversation> [text]");

  const text = words.length ? words.join(" ") : await stdin();
  if (!text.trim()) throw new UsageError("reply: no text to send");

  const session = await signedIn();
  const service = await sendReply(
    session.supabase,
    await workingOrg(session),
    { conversationId, text, replyTo },
  );
  console.log(`Queued on ${service}.`);
}

async function publish(
  args: string[],
  story: boolean,
  at?: string,
  json?: string,
): Promise<void> {
  const [account, media, ...words] = args;
  if (!account || !media) {
    throw new UsageError("publish <account> <media> [caption]");
  }

  const session = await signedIn();
  const org = await workingOrg(session);
  const post = await publishPost(
    session.supabase,
    org,
    await resolveAccounts(session.supabase, org.orgId),
    {
      account,
      // Several, comma-separated: a carousel, or a TikTok photo post.
      media: media.split(",").map((m) => m.trim()).filter(Boolean),
      caption: words.join(" ") || undefined,
      story,
      at,
      options: json ? parseOptions(json) : undefined,
    },
  );
  console.log(
    `Queued on ${post.service} (${post.account}), to publish at ${post.at}: publication ${post.id}.`,
  );
}

type CampaignFlags = {
  campaign?: string;
  template?: string;
  account?: string;
  language?: string;
  name?: string;
  set?: string[];
  start?: boolean;
  at?: string;
  "daily-batch-size"?: string;
  "daily-batch-ramp"?: string;
  "stop-rate-threshold"?: string;
};

/** A whole-number flag, as given. */
function whole(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new UsageError(`--${flag} ${value}: a number`);
  }
  return Number(value);
}

/** A percent flag, as given: 0.5, 2. */
function percent(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+(\.\d+)?%?$/.test(value)) {
    throw new UsageError(`--${flag} ${value}: a percent`);
  }
  return Number(value.replace("%", ""));
}

async function campaign(args: string[], flags: CampaignFlags): Promise<void> {
  const [list] = args;
  if (!list && !flags.campaign && !flags.template) {
    throw new UsageError("campaign <list> --template <name>");
  }

  const values: Record<string, string> = {};
  for (const pair of flags.set ?? []) {
    const at = pair.indexOf("=");
    if (at < 1) throw new UsageError(`--set ${pair}: column=value`);
    values[pair.slice(0, at)] = pair.slice(at + 1);
  }

  const session = await signedIn();
  const org = await workingOrg(session);

  // No list and no campaign: what the template's list takes.
  if (!list && !flags.campaign) {
    const { account, template, columns } = await campaignColumns(
      session.supabase,
      org,
      flags,
    );
    console.log(`${template} on ${account} takes a list with the columns:`);
    const width = Math.max(7, ...columns.map((c) => c.column.length)) + 2;
    console.log(`  ${"address".padEnd(width)}the phone number`);
    for (const c of columns) {
      console.log(`  ${c.column.padEnd(width)}${c.about}`);
    }
    return;
  }

  const result = await runCampaign(session.supabase, org, {
    list: list === "-" ? { text: await stdin(), source: "stdin" } : list,
    campaign: flags.campaign,
    account: flags.account,
    template: flags.template,
    language: flags.language,
    name: flags.name,
    values,
    start: flags.start,
    at: flags.at,
    dailyBatchSize: whole("daily-batch-size", flags["daily-batch-size"]),
    dailyBatchRamp: whole("daily-batch-ramp", flags["daily-batch-ramp"]),
    stopRateThreshold: percent(
      "stop-rate-threshold",
      flags["stop-rate-threshold"],
    ),
  });

  console.log(describeCampaign(result));
  const where = `"/rest/v1/campaigns?id=eq.${result.id}"`;
  if (result.status === "draft") {
    console.log(
      `Start it: openbsp campaign --campaign ${result.id} --start`,
    );
  } else if (result.status === "running") {
    console.log(
      `How it goes: openbsp api ${where.slice(0, -1)}&select=status,logs"`,
    );
    console.log(
      `Pause it: openbsp api patch ${where} -d '{"status":"paused"}'`,
    );
  }
}

// A publication's id; anything else names an account.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function metrics(args: string[], days?: string): Promise<void> {
  const [which] = args;
  if (days !== undefined && !/^\d+$/.test(days)) {
    throw new UsageError(`--days ${days}: a number of days`);
  }

  const session = await signedIn();
  const org = await workingOrg(session);
  console.log(
    await readMetrics(
      session.supabase,
      {
        orgId: org.orgId,
        accounts: await resolveAccounts(session.supabase, org.orgId),
      },
      {
        ...(which &&
          (UUID.test(which) ? { publication: which } : { account: which })),
        days: days === undefined ? undefined : Number(days),
      },
    ),
  );
}

/** --options: a JSON object. */
function parseOptions(json: string): PostOptions {
  let options: unknown;
  try {
    options = JSON.parse(json);
  } catch {
    throw new UsageError("publish: --options takes a JSON object");
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new UsageError("publish: --options takes a JSON object");
  }
  return options as PostOptions;
}

/** What was piped in, without its last line break. */
async function stdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

// ── API ─────────────────────────────────────────────────────────────────

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

async function api(
  args: string[],
  data: string | undefined,
  headerLines: string[],
): Promise<void> {
  const [method, path] = args[0]?.startsWith("/")
    ? ["GET", args[0]]
    : [args[0]?.toUpperCase(), args[1]];

  if (!method || !METHODS.includes(method) || !path) {
    throw new UsageError("api [method] <path>");
  }
  if (!ALLOWED_PATH_PREFIXES.some((p) => path.startsWith(p))) {
    throw new UsageError(
      `the path starts with ${ALLOWED_PATH_PREFIXES.join(" or ")}`,
    );
  }

  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const at = line.indexOf(":");
    if (at < 1) throw new UsageError(`-H ${line}: "Name: value"`);
    headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }

  const raw = data === "-"
    ? await stdin()
    : data?.startsWith("@")
    ? (await import("node:fs")).readFileSync(data.slice(1), "utf8")
    : data;
  let body: unknown;
  try {
    body = raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    throw new UsageError("--data is not JSON");
  }

  const session = await signedIn();
  // The database takes an API key in its own header; the functions, as the
  // bearer.
  if (session.apiKey) {
    if (path.startsWith("/functions/v1/")) {
      headers["Authorization"] = `Bearer ${session.apiKey}`;
    } else headers["api-key"] = session.apiKey;
  }
  const call = await inOrganization(
    { method, path, body, headers },
    async () => (await workingOrg(session)).orgId,
  );
  const res = await request(
    session.supabase,
    method,
    call.path,
    call.body,
    headers,
  );

  if (!res.ok) {
    console.error(JSON.stringify({ status: res.status, error: res.data }));
    process.exitCode = 1;
    return;
  }
  print(res.data);
}

// ── Main ────────────────────────────────────────────────────────────────

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      github: { type: "boolean" },
      since: { type: "string" },
      "reply-to": { type: "string" },
      story: { type: "boolean" },
      at: { type: "string" },
      options: { type: "string" },
      days: { type: "string" },
      campaign: { type: "string" },
      template: { type: "string" },
      account: { type: "string" },
      language: { type: "string" },
      name: { type: "string" },
      set: { type: "string", multiple: true },
      start: { type: "boolean" },
      "daily-batch-size": { type: "string" },
      "daily-batch-ramp": { type: "string" },
      "stop-rate-threshold": { type: "string" },
      data: { type: "string", short: "d" },
      header: { type: "string", short: "H", multiple: true },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, ...args] = positionals;

  if (values.version) return console.log(pkg.version);
  if (values.help || !command) return console.log(HELP);

  switch (command) {
    case "login":
      return await login(values.github ? "github" : "google");
    case "logout":
      return await logout();
    case "status":
      return await status(values.json ?? false);
    case "orgs":
      return await orgs(args, values.json ?? false);
    case "inbox":
      return await inbox(args, values.since);
    case "reply":
      return await reply(args, values["reply-to"]);
    case "publish":
      return await publish(
        args,
        values.story ?? false,
        values.at,
        values.options,
      );
    case "campaign":
      return await campaign(args, values);
    case "metrics":
      return await metrics(args, values.days);
    case "api":
      return await api(args, values.data, values.header ?? []);
    case "docs":
      return console.log(API_REFERENCE);
    default:
      throw new UsageError(`no command ${command}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    error instanceof UsageError
      ? `openbsp: ${message} (openbsp --help)`
      : `openbsp: ${message}`,
  );
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
