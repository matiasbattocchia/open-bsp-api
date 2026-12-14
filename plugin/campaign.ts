/**
 * A WhatsApp campaign from a list: the CLI's `campaign` command and the
 * plugin's `campaign` tool. The list goes from a file to the API without
 * passing through the model: a CSV with an address column and one per
 * template variable, or JSON. Each row becomes a recipient with its own
 * `components`, as the API takes them (see the API reference: campaigns,
 * recipients).
 */

import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Org } from "./org.ts";

/** How many recipients go in one insert: the API's batch. */
const BATCH = 1000;

/** The rows a list's problems are shown for, before the rest are counted. */
const SHOWN = 5;

export type CampaignOrder = {
  /**
   * The list: a CSV or JSON file's path, or a text read elsewhere (stdin)
   * with what to call it.
   */
  list?: string | { text: string; source: string };
  /** A campaign to add to, and start or resume, instead of a new one. */
  campaign?: string;
  /** The WhatsApp account it sends from: its number, name or id. */
  account?: string;
  template?: string;
  language?: string;
  name?: string;
  /** Values for every recipient, by column: a media header's link. */
  values?: Record<string, string>;
  /** Set it running: now, or at `at`. */
  start?: boolean;
  /** When it sends, an ISO 8601 time. */
  at?: string;
  /** At most so many messages a day; with `dailyBatchRamp`, the first day's. */
  dailyBatchSize?: number;
  /** A percent: each day may send this much more than the day before did. */
  dailyBatchRamp?: number;
  /** A percent: it pauses when this share of those it reached stop its marketing. */
  stopRateThreshold?: number;
};

export type CampaignResult = {
  id: string;
  name: string;
  status: string;
  account: string;
  template: string;
  language: string;
  startAt: string | null;
  dailyBatchSize: number | null;
  dailyBatchRamp: number | null;
  stopRateThreshold: number;
  /** Recipients added by this call. */
  added: number;
  /** The list's rows already in the campaign, or repeated in the list. */
  skipped: number;
  /** Recipients in the campaign now. */
  total: number;
  /** The list's columns no template variable takes. */
  ignored: string[];
};

// ── The template ────────────────────────────────────────────────────────

type Component = {
  type: string;
  format?: string;
  text?: string;
  buttons?: { type: string; text?: string; url?: string }[];
};

type Template = {
  name: string;
  language: string;
  status: string;
  components: Component[];
};

/** Where a column's value goes in a recipient's components. */
type Slot =
  | { part: "header"; media?: "image" | "video" | "document"; name?: string }
  | { part: "body"; name?: string; position?: number }
  | { part: "button"; index: number };

/** A column a template's list takes, and what it fills. */
export type Column = { column: string; slots: Slot[]; about: string };

const NAMED = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const NUMBERED = /\{\{(\d+)\}\}/g;

function variables(text: string, pattern: RegExp): string[] {
  return [...new Set([...text.matchAll(pattern)].map((m) => m[1]))];
}

/**
 * The columns a template's list takes: a body's variables by name
 * (`first_name`) or by number (`1`, `2`), `header` for a numbered header
 * variable or a media header's link, and `buttonN` for the URL of the Nth
 * button (counting from 1) when it ends in a variable.
 */
export function templateColumns(template: Template): Column[] {
  const columns = new Map<string, Column>();
  const add = (column: string, slot: Slot, about: string) => {
    const known = columns.get(column);
    if (known) known.slots.push(slot);
    else columns.set(column, { column, slots: [slot], about });
  };

  for (const component of template.components) {
    const kind = component.type.toUpperCase();

    if (kind === "HEADER") {
      const format = (component.format ?? "TEXT").toUpperCase();
      if (format === "TEXT") {
        const text = component.text ?? "";
        for (const name of variables(text, NAMED)) {
          add(name, { part: "header", name }, `{{${name}}} in the header`);
        }
        if (variables(text, NUMBERED).length) {
          add("header", { part: "header" }, "the header's {{1}}");
        }
      } else if (["IMAGE", "VIDEO", "DOCUMENT"].includes(format)) {
        const media = format.toLowerCase() as "image" | "video" | "document";
        add(
          "header",
          { part: "header", media },
          `the header's ${media}: a link`,
        );
      } else {
        throw new Error(
          `The template ${template.name} has a ${format.toLowerCase()} header, which a list can't fill: send it with the API`,
        );
      }
    }

    if (kind === "BODY") {
      const text = component.text ?? "";
      for (const name of variables(text, NAMED)) {
        add(name, { part: "body", name }, `{{${name}}}`);
      }
      for (const number of variables(text, NUMBERED)) {
        add(
          number,
          { part: "body", position: Number(number) },
          `{{${number}}}`,
        );
      }
    }

    if (kind === "BUTTONS") {
      (component.buttons ?? []).forEach((button, index) => {
        if (
          button.type.toUpperCase() === "URL" && /\{\{/.test(button.url ?? "")
        ) {
          add(
            `button${index + 1}`,
            { part: "button", index },
            `the end of “${button.text ?? "button"}”'s link (${button.url})`,
          );
        }
      });
    }
  }

  return [...columns.values()];
}

/** A recipient's components from its values, by column. */
function components(
  columns: Column[],
  values: Map<string, string>,
): unknown[] {
  let header: unknown;
  const body: { position: number; parameter: unknown }[] = [];
  const buttons: unknown[] = [];

  for (const { column, slots } of columns) {
    const value = values.get(column)!;
    for (const slot of slots) {
      if (slot.part === "header") {
        header = {
          type: "header",
          parameters: [
            slot.media
              ? {
                type: slot.media,
                [slot.media]: slot.media === "document"
                  ? { link: value, filename: linkName(value) }
                  : { link: value },
              }
              : {
                type: "text",
                ...(slot.name && { parameter_name: slot.name }),
                text: value,
              },
          ],
        };
      } else if (slot.part === "body") {
        body.push({
          position: slot.position ?? 0,
          parameter: {
            type: "text",
            ...(slot.name && { parameter_name: slot.name }),
            text: value,
          },
        });
      } else {
        buttons.push({
          type: "button",
          sub_type: "url",
          index: String(slot.index),
          parameters: [{ type: "text", text: value }],
        });
      }
    }
  }

  return [
    ...(header ? [header] : []),
    ...(body.length
      ? [{
        type: "body",
        parameters: body
          .sort((a, b) => a.position - b.position)
          .map((p) => p.parameter),
      }]
      : []),
    ...buttons,
  ];
}

/** A document's name, from the end of its link. */
function linkName(link: string): string {
  try {
    return decodeURIComponent(basename(new URL(link).pathname)) || "document";
  } catch {
    return "document";
  }
}

// ── The list ────────────────────────────────────────────────────────────

/** A row's values by column, and where it is in the list (row 4, item 3). */
type Row = { at: string; values: Map<string, string> };

/** A CSV's rows, split on its delimiter (a comma, a semicolon or a tab). */
function parseCsv(text: string): string[][] {
  text = text.replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const delimiter = [",", ";", "\t"]
    .map((d) => [d, first.split(d).length] as const)
    .sort((a, b) => b[1] - a[1])[0][0];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/**
 * The list's rows by column, lowercased, and the recipients given as the
 * API takes them (JSON items with `components`).
 */
function readRows(
  text: string,
  source: string,
): { rows: Row[]; given: Recipient[] } {
  const json = /^\s*[[{]/.test(text);

  if (!json) {
    const [head, ...lines] = parseCsv(text);
    if (!head) throw new Error(`${source} is empty`);
    const names = head.map((h) => h.trim().toLowerCase());
    return {
      rows: lines
        .map((cells, i) => ({
          at: `row ${i + 2}`,
          values: new Map(names.map((n, j) => [n, cells[j]?.trim() ?? ""])),
        }))
        .filter((r) => [...r.values.values()].some(Boolean)),
      given: [],
    };
  }

  let items: unknown;
  try {
    items = JSON.parse(text);
  } catch (error) {
    throw new Error(`${source} is not JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(items)) {
    throw new Error(`${source}: a JSON list takes an array of recipients`);
  }

  const rows: Row[] = [];
  const given: Recipient[] = [];
  items.forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${source}: item ${i + 1} is not an object`);
    }
    const object = item as Record<string, unknown>;
    if (Array.isArray(object.components)) {
      given.push({
        address: String(object.address ?? "").trim(),
        components: object.components,
      });
      return;
    }
    rows.push({
      at: `item ${i + 1}`,
      values: new Map(
        Object.entries(object).map(([k, v]) => [
          k.trim().toLowerCase(),
          v == null ? "" : String(v).trim(),
        ]),
      ),
    });
  });

  return { rows, given };
}

type Recipient = { address: string; components: unknown[] };

const ADDRESS = ["address", "phone"];

/**
 * The list as recipients, each row's values checked against the template's
 * columns; throws naming the rows that don't fit, before anything is made.
 */
function recipientsOf(
  text: string,
  source: string,
  columns: Column[],
  values: Record<string, string>,
): { recipients: Recipient[]; ignored: string[] } {
  const { rows, given } = readRows(text, source);
  const shared = new Map(
    Object.entries(values).map(([k, v]) => [k.trim().toLowerCase(), v.trim()]),
  );
  const wanted = new Map(columns.map((c) => [c.column.toLowerCase(), c]));

  for (const column of shared.keys()) {
    if (!wanted.has(column)) {
      throw new Error(
        `The template takes no ${column}: ${describeColumns(columns)}`,
      );
    }
  }

  const seen = new Set(rows.flatMap((r) => [...r.values.keys()]));
  if (rows.length && !ADDRESS.some((a) => seen.has(a))) {
    throw new Error(`${source} needs an address column (the phone number)`);
  }

  const problems: string[] = [];
  const recipients: Recipient[] = given.map((r, i) => {
    if (!r.address) problems.push(`item ${i + 1}: no address`);
    return r;
  });

  for (const { at, values: row } of rows) {
    const address = ADDRESS.map((a) => row.get(a)).find(Boolean);
    const filled = new Map<string, string>();
    const missing: string[] = [];

    for (const [key, column] of wanted) {
      const value = row.get(key) || shared.get(key) || "";
      if (!value) missing.push(column.column);
      else if (
        column.slots.some((s) => s.part === "header" && s.media) &&
        !/^https?:\/\//.test(value)
      ) {
        problems.push(`${at}: ${column.column} is not a link (${value})`);
      }
      filled.set(column.column, value);
    }

    if (!address) problems.push(`${at}: no address`);
    if (missing.length) {
      problems.push(`${at}: no value for ${missing.join(", ")}`);
    }
    if (address && !missing.length) {
      recipients.push({ address, components: components(columns, filled) });
    }
  }

  // A value no row has is one for everyone: a media header's link.
  const nowhere = [...wanted]
    .filter(([key]) => !shared.has(key) && !rows.some((r) => r.values.get(key)))
    .map(([, c]) => c.column);
  if (rows.length && nowhere.length) {
    throw new Error(
      `${source} has no ${nowhere.join(", ")} (${describeColumns(columns)}). ${
        nowhere.map((c) =>
          `For one ${c} for everyone: --set ${c}=… (the CLI), values {"${c}": "…"} (the tool).`
        )
          .join(" ")
      }`,
    );
  }

  if (problems.length) {
    const more = problems.length - SHOWN;
    throw new Error(
      [
        `${source} doesn't fit the template (${describeColumns(columns)}):`,
        ...problems.slice(0, SHOWN),
        ...(more > 0 ? [`and ${more} more`] : []),
      ].join("\n"),
    );
  }
  if (!recipients.length) throw new Error(`${source} has no recipients`);

  const ignored = [...seen].filter((k) =>
    !wanted.has(k) && !ADDRESS.includes(k)
  );

  return { recipients, ignored };
}

/** The columns a list takes, for a message. */
export function describeColumns(columns: Column[]): string {
  return [
    "address",
    ...columns.map((c) => `${c.column} (${c.about})`),
  ].join(", ");
}

// ── The account and its template ────────────────────────────────────────

type Account = {
  address: string;
  label: string;
  name?: string;
  wabaId?: string;
};

/** The organization's WhatsApp accounts: the connected ones, or every one. */
async function whatsappAccounts(
  supabase: SupabaseClient,
  org: Org,
  { connected = true } = {},
): Promise<Account[]> {
  let query = supabase
    .from("organizations_addresses")
    .select("address, extra")
    .eq("organization_id", org.orgId)
    .eq("service", "whatsapp");
  if (connected) query = query.eq("status", "connected");
  const { data } = await query.throwOnError();

  return (data ?? []).map((a) => {
    const extra = (a.extra ?? {}) as Record<string, string | undefined>;
    return {
      address: a.address,
      label: extra.phone_number ?? extra.verified_name ?? a.address,
      wabaId: extra.waba_id,
      name: extra.verified_name,
    };
  });
}

/** The connected WhatsApp account named: its number, name or id. */
async function sendingAccount(
  supabase: SupabaseClient,
  org: Org,
  wanted?: string,
): Promise<Account> {
  const accounts = await whatsappAccounts(supabase, org);
  if (!accounts.length) {
    throw new Error("No WhatsApp account is connected here");
  }
  if (!wanted) {
    if (accounts.length === 1) return accounts[0];
    throw new Error(
      `Say which WhatsApp account sends it: ${
        accounts.map((a) => a.label).join(", ")
      }`,
    );
  }

  const digits = wanted.replace(/\D/g, "");
  const found = accounts.find((a) =>
    a.address === wanted.trim() ||
    (digits.length >= 6 && a.label.replace(/\D/g, "") === digits) ||
    a.label.toLowerCase() === wanted.trim().toLowerCase() ||
    a.name?.toLowerCase() === wanted.trim().toLowerCase()
  );
  if (!found) {
    throw new Error(
      `No WhatsApp account ${wanted} is connected here: ${
        accounts.map((a) => a.label).join(", ")
      }`,
    );
  }
  return found;
}

/** The account's approved template by its name, in the language given. */
async function approvedTemplate(
  supabase: SupabaseClient,
  org: Org,
  account: Account,
  name: string,
  language?: string,
): Promise<Template> {
  if (!account.wabaId) {
    throw new Error(`${account.label} has no WhatsApp Business account id`);
  }

  const { data } = await supabase
    .from("whatsapp_templates")
    .select("name, language, status, components")
    .eq("organization_id", org.orgId)
    .eq("waba_id", account.wabaId)
    .throwOnError();
  const templates = (data ?? []) as Template[];

  const named = templates.filter((t) => t.name === name);
  if (!named.length) {
    const approved = templates.filter((t) => t.status === "APPROVED");
    throw new Error(
      `${account.label} has no template ${name}${
        approved.length
          ? `: ${[...new Set(approved.map((t) => t.name))].join(", ")}`
          : ""
      }`,
    );
  }

  const template = language
    ? named.find((t) => t.language === language)
    : named.length === 1
    ? named[0]
    : undefined;
  if (!template) {
    throw new Error(
      `${name} is in ${named.map((t) => t.language).join(", ")}: say which`,
    );
  }
  if (template.status !== "APPROVED") {
    throw new Error(
      `${name} (${template.language}) is ${template.status.toLowerCase()}: Meta sends only approved templates`,
    );
  }
  return template;
}

// ── The campaign ────────────────────────────────────────────────────────

type CampaignRow = {
  id: string;
  name: string;
  status: string;
  organization_address: string;
  start_at: string | null;
  daily_batch_size: number | null;
  daily_batch_ramp: number | null;
  stop_rate_threshold: number;
  content: { data?: { name?: string; language?: { code?: string } } };
};

const CAMPAIGN =
  "id, name, status, organization_address, start_at, daily_batch_size, daily_batch_ramp, stop_rate_threshold, content";

/** A list's text and what to call it. */
async function listText(
  list: NonNullable<CampaignOrder["list"]>,
): Promise<{ text: string; source: string }> {
  if (typeof list !== "string") return list;
  const ext = extname(list).toLowerCase();
  if (ext && ![".csv", ".json", ".txt", ".tsv"].includes(ext)) {
    throw new Error(`${list}: a list is a CSV or a JSON file`);
  }
  return { text: await readFile(list, "utf8"), source: basename(list) };
}

/** What the template's list takes, without making anything. */
export async function campaignColumns(
  supabase: SupabaseClient,
  org: Org,
  order: Pick<CampaignOrder, "account" | "template" | "language">,
): Promise<{ account: string; template: string; columns: Column[] }> {
  if (!order.template) throw new Error("template is required");
  const account = await sendingAccount(supabase, org, order.account);
  const template = await approvedTemplate(
    supabase,
    org,
    account,
    order.template,
    order.language,
  );
  return {
    account: account.label,
    template: `${template.name} (${template.language})`,
    columns: templateColumns(template),
  };
}

/**
 * Makes a campaign from a list, or adds a list to one, and starts it when
 * asked. The list is checked whole first: nothing is made while a row
 * doesn't fit. Recipients go in batches, those already in the campaign
 * skipped, so running it again after a failure adds the rest. `approve`
 * hears what it sends from and to how many before anything is made, and
 * throws to stop it.
 */
export async function runCampaign(
  supabase: SupabaseClient,
  org: Org,
  order: CampaignOrder,
  approve?: (on: string, what: string) => Promise<void>,
): Promise<CampaignResult> {
  if (order.at && Number.isNaN(Date.parse(order.at))) {
    throw new Error(`at: ${order.at} is not a time (2026-12-10T15:00:00Z)`);
  }
  const { dailyBatchSize, dailyBatchRamp, stopRateThreshold } = order;
  if (
    dailyBatchSize !== undefined &&
    !(Number.isInteger(dailyBatchSize) && dailyBatchSize > 0)
  ) {
    throw new Error(
      `daily batch size: ${dailyBatchSize} is not a whole number above 0`,
    );
  }
  if (
    dailyBatchRamp !== undefined &&
    !(Number.isInteger(dailyBatchRamp) && dailyBatchRamp >= 1 &&
      dailyBatchRamp <= 100)
  ) {
    throw new Error(
      `daily batch ramp: ${dailyBatchRamp} is not a percent from 1 to 100`,
    );
  }
  if (
    stopRateThreshold !== undefined &&
    !(stopRateThreshold > 0 && stopRateThreshold <= 100)
  ) {
    throw new Error(
      `stop rate threshold: ${stopRateThreshold} is not a percent above 0 and up to 100`,
    );
  }

  let existing: CampaignRow | undefined;
  let account: Account;
  let template: Template;

  if (order.campaign) {
    if (order.account || order.template || order.language) {
      throw new Error(
        "An existing campaign keeps its account and template: give only the list",
      );
    }
    const { data } = await supabase
      .from("campaigns")
      .select(CAMPAIGN)
      .eq("organization_id", org.orgId)
      .eq("id", order.campaign)
      .maybeSingle()
      .throwOnError();
    if (!data) throw new Error(`No campaign ${order.campaign} here`);
    existing = data as CampaignRow;

    // Its account, connected or not: what it holds still goes in.
    const accounts = await whatsappAccounts(supabase, org, {
      connected: false,
    });
    const address = existing.organization_address;
    account = accounts.find((a) => a.address === address) ??
      { address, label: address };
    template = await approvedTemplate(
      supabase,
      org,
      account,
      existing.content.data?.name ?? "",
      existing.content.data?.language?.code,
    );
  } else {
    if (!order.template) throw new Error("template is required");
    account = await sendingAccount(supabase, org, order.account);
    template = await approvedTemplate(
      supabase,
      org,
      account,
      order.template,
      order.language,
    );
  }

  const columns = templateColumns(template);
  let recipients: Recipient[] = [];
  let ignored: string[] = [];
  let source = "";

  if (order.list) {
    const list = await listText(order.list);
    source = list.source;
    ({ recipients, ignored } = recipientsOf(
      list.text,
      list.source,
      columns,
      order.values ?? {},
    ));
  } else if (!existing) {
    throw new Error(
      `A list is required: a CSV or JSON file with ${describeColumns(columns)}`,
    );
  } else if (
    !order.start && dailyBatchSize === undefined &&
    dailyBatchRamp === undefined && stopRateThreshold === undefined
  ) {
    throw new Error(
      "Nothing to do: give a list to add, start it, or change its daily batch or stop rate threshold",
    );
  }

  // A ramp grows a daily batch: the one given, or the campaign's.
  if (
    dailyBatchRamp !== undefined && dailyBatchSize === undefined &&
    !existing?.daily_batch_size
  ) {
    throw new Error(
      "daily batch ramp: it grows a daily batch, and there is none: give its size too",
    );
  }
  const settings = {
    ...(dailyBatchSize !== undefined && { daily_batch_size: dailyBatchSize }),
    ...(dailyBatchRamp !== undefined && { daily_batch_ramp: dailyBatchRamp }),
    ...(stopRateThreshold !== undefined &&
      { stop_rate_threshold: stopRateThreshold }),
  };
  const size = dailyBatchSize ?? existing?.daily_batch_size ?? null;
  const ramp = dailyBatchRamp ?? existing?.daily_batch_ramp ?? null;

  if (approve) {
    await approve(
      `${account.label} (WhatsApp)`,
      [
        existing ? `the campaign ${existing.name}:` : "a new campaign:",
        recipients.length
          ? `${
            recipients.length.toLocaleString("en")
          } recipients from ${source},`
          : undefined,
        `template ${template.name} (${template.language}),`,
        size ? `${describeBatch(size, ramp)},` : undefined,
        stopRateThreshold !== undefined
          ? `pausing when ${stopRateThreshold}% of those it reached stop its marketing,`
          : undefined,
        order.start
          ? `sending ${order.at ? `at ${order.at}` : "now"}`
          : "kept a draft",
      ].filter(Boolean).join(" "),
    );
  }

  let campaign = existing;
  if (!campaign) {
    const { data, error } = await supabase
      .from("campaigns")
      .insert({
        organization_id: org.orgId,
        organization_address: account.address,
        name: order.name?.trim() ||
          `${template.name} ${new Date().toISOString().slice(0, 10)}`,
        content: {
          type: "data",
          kind: "template",
          data: { name: template.name, language: { code: template.language } },
        },
        start_at: order.at ? new Date(order.at).toISOString() : null,
        ...settings,
        agent_id: org.agentId ?? null,
      })
      .select(CAMPAIGN)
      .single();
    if (error) {
      throw new Error(apiError("Could not create the campaign", error));
    }
    campaign = data as CampaignRow;
  }

  let added = 0;
  for (let i = 0; i < recipients.length; i += BATCH) {
    const batch = recipients.slice(i, i + BATCH);
    const { data, error } = await supabase
      .from("recipients")
      .upsert(
        batch.map((r) => ({
          campaign_id: campaign!.id,
          address: r.address,
          components: r.components,
        })),
        { onConflict: "campaign_id,address", ignoreDuplicates: true },
      )
      .select("address");

    if (error) {
      // A campaign made here and left empty goes: nothing to come back to.
      if (!existing && added === 0) {
        await supabase.from("campaigns").delete().eq("id", campaign.id);
        throw new Error(apiError("Could not add the recipients", error));
      }
      throw new Error(
        `${
          apiError(
            `Could not add recipients ${i + 1}–${i + batch.length}`,
            error,
          )
        }\nThe campaign ${campaign.id} (${campaign.status}) has the ${added} added before. Fix the list and add it again to that campaign: those already in it are skipped.`,
      );
    }
    added += data?.length ?? 0;
  }

  if (existing && Object.keys(settings).length) {
    const { data, error } = await supabase
      .from("campaigns")
      .update(settings)
      .eq("id", campaign.id)
      .select(CAMPAIGN)
      .single();
    if (error) {
      throw new Error(apiError("Could not change its settings", error));
    }
    campaign = data as CampaignRow;
  }

  if (
    order.start && (campaign.status !== "running" || order.at)
  ) {
    const { data, error } = await supabase
      .from("campaigns")
      .update({
        status: "running",
        ...(order.at && { start_at: new Date(order.at).toISOString() }),
      })
      .eq("id", campaign.id)
      .select(CAMPAIGN)
      .single();
    if (error) {
      throw new Error(
        `${
          apiError("Could not start it", error)
        }\nThe campaign ${campaign.id} is a ${campaign.status} with its recipients.`,
      );
    }
    campaign = data as CampaignRow;
  } else if (order.at && !order.start) {
    const { data, error } = await supabase
      .from("campaigns")
      .update({ start_at: new Date(order.at).toISOString() })
      .eq("id", campaign.id)
      .select(CAMPAIGN)
      .single();
    if (error) throw new Error(apiError("Could not set when it sends", error));
    campaign = data as CampaignRow;
  }

  const { count } = await supabase
    .from("recipients")
    .select("address", { count: "exact", head: true })
    .eq("campaign_id", campaign.id);

  return {
    id: campaign.id,
    name: campaign.name,
    status: campaign.status,
    account: account.label,
    template: template.name,
    language: template.language,
    startAt: campaign.start_at,
    dailyBatchSize: campaign.daily_batch_size,
    dailyBatchRamp: campaign.daily_batch_ramp,
    stopRateThreshold: campaign.stop_rate_threshold,
    added,
    skipped: recipients.length - added,
    total: count ?? added,
    ignored,
  };
}

function apiError(
  what: string,
  error: { message: string; hint?: string | null },
): string {
  return `${what}: ${error.message}${error.hint ? ` (${error.hint})` : ""}`;
}

/** A campaign's daily batch, in words. */
function describeBatch(size: number, ramp: number | null) {
  const n = size.toLocaleString("en");
  return ramp
    ? `${n} the first day, then up to ${ramp}% more each day than the day before sent`
    : `at most ${n} a day`;
}

/** What a campaign run did, for a person or a model. */
export function describeCampaign(result: CampaignResult): string {
  const n = (x: number) => x.toLocaleString("en");
  const lines = [
    `Campaign ${result.name} (${result.id}): ${result.template} (${result.language}) from ${result.account}.`,
    `${n(result.added)} recipients added${
      result.skipped
        ? `, ${n(result.skipped)} skipped (already in it, or repeated)`
        : ""
    }; ${n(result.total)} in all.`,
  ];
  if (result.ignored.length) {
    lines.push(
      `Columns no variable takes, ignored: ${result.ignored.join(", ")}.`,
    );
  }
  if (result.dailyBatchSize) {
    lines.push(
      `It sends ${
        describeBatch(result.dailyBatchSize, result.dailyBatchRamp)
      }, within the portfolio's own limit.`,
    );
  }
  lines.push(
    `It pauses itself when ${result.stopRateThreshold}% of those it reached (5 at least) stop the account's marketing messages.`,
  );
  lines.push(
    result.status === "running"
      ? `Running: it sends ${
        result.startAt && Date.parse(result.startAt) > Date.now()
          ? `from ${result.startAt}`
          : "now"
      }, as the account's limits allow.`
      : result.status === "draft"
      ? "A draft: nothing goes out until it's started."
      : `It is ${result.status}.`,
  );
  return lines.join("\n");
}
