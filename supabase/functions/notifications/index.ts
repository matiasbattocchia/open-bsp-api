import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  type AgentIssue,
  type AgentRow,
  createUnsecureClient,
  type Database,
  isServiceRole,
  type WebhookPayload,
} from "../_shared/supabase.ts";
import * as log from "../_shared/logger.ts";
import { type Email, sendEmails } from "../_shared/email.ts";
import { APP_URL } from "../_shared/urls.ts";
import { describeIssue } from "../_shared/account_issue.ts";
import { describeQuota } from "../_shared/quota.ts";
import { agentEmail } from "./agent_email.ts";
import { campaignEmail, type CampaignRow } from "./campaign_email.ts";
import { invoiceEmail, type InvoiceNoticeRow } from "./invoice_email.ts";

/**
 * Emails, sent through Resend from database triggers (public.edge_function):
 *
 *   public.invitations INSERT (pending)            → the invitee
 *   public.invitations UPDATE pending → accepted   → the inviter
 *   billing.alerts     INSERT (near / capped)      → every member
 *   billing.invoices_notices INSERT, an unpaid invoice
 *                                                  → the owners
 *   public.organizations_addresses UPDATE, a new issue
 *                                                  → whoever can reconnect it
 *   public.agents      UPDATE, an AI agent its provider fails
 *                                                  → the admins and owners
 *   public.campaigns  UPDATE, paused by the cron  → who made it, or the
 *                                                    admins and owners
 *
 * English only: nothing on the server knows a reader's language, and mail
 * clients translate.
 */

type InvitationRow = Database["public"]["Tables"]["invitations"]["Row"];
type AlertRow = Database["billing"]["Tables"]["alerts"]["Row"];
type AddressRow =
  Database["public"]["Tables"]["organizations_addresses"]["Row"];

Deno.serve(async (req) => {
  if (!isServiceRole(req.headers.get("Authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }

  const payload = (await req.json()) as WebhookPayload<
    | InvitationRow
    | AlertRow
    | InvoiceNoticeRow
    | AddressRow
    | AgentRow
    | CampaignRow
  >;
  const source = `${payload.schema}.${payload.table}`;

  try {
    const client = createUnsecureClient();

    if (source === "public.invitations") {
      const invitation = payload.record as InvitationRow;
      const before = payload.old_record as InvitationRow | null;

      if (payload.type === "INSERT" && invitation.status === "pending") {
        await invitationReceived(invitation);
      } else if (
        payload.type === "UPDATE" && before?.status === "pending" &&
        invitation.status === "accepted"
      ) {
        await invitationAccepted(invitation);
      }
    } else if (source === "billing.alerts" && payload.type === "INSERT") {
      await quotaAlert(client, payload.record as AlertRow);
    } else if (
      source === "billing.invoices_notices" && payload.type === "INSERT"
    ) {
      await invoiceNotice(client, payload.record as InvoiceNoticeRow);
    } else if (
      source === "public.organizations_addresses" && payload.type === "UPDATE"
    ) {
      await addressIssue(client, payload.record as AddressRow);
    } else if (source === "public.agents" && payload.type === "UPDATE") {
      await agentIssue(client, payload.record as AgentRow);
    } else if (source === "public.campaigns" && payload.type === "UPDATE") {
      await campaignPaused(client, payload.record as CampaignRow);
    }

    return new Response();
  } catch (error) {
    log.error("Notification failed", {
      source,
      type: payload.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Response("Internal error", { status: 500 });
  }
});

function asRole(role: string) {
  return role === "member" ? "a member" : `an ${role}`;
}

async function invitationReceived(invitation: InvitationRow) {
  const organization = invitation.organization_name || "an organization";
  const inviter = invitation.invited_by_name
    ? invitation.invited_by_email
      ? `${invitation.invited_by_name} (${invitation.invited_by_email})`
      : invitation.invited_by_name
    : null;

  await sendEmails([{
    to: invitation.email,
    subject: inviter
      ? `${invitation.invited_by_name} invited you to ${organization} on OpenBSP`
      : `You're invited to ${organization} on OpenBSP`,
    lines: [
      `${
        inviter ? `${inviter} invited you` : "You have been invited"
      } to join ${organization} on OpenBSP as ${asRole(invitation.role)}.`,
      `Sign in with ${invitation.email} to accept or decline the invitation.`,
    ],
    action: { label: "Open OpenBSP", url: APP_URL },
  }], `invitation-received/${invitation.id}`);
}

async function invitationAccepted(invitation: InvitationRow) {
  if (!invitation.invited_by_email) return;

  const organization = invitation.organization_name || "your organization";

  await sendEmails([{
    to: invitation.invited_by_email,
    subject: `${invitation.email} joined ${organization}`,
    lines: [
      `${invitation.email} accepted your invitation and joined ${organization} on OpenBSP as ${
        asRole(invitation.role)
      }.`,
    ],
    action: { label: "See members", url: `${APP_URL}/settings/members` },
  }], `invitation-accepted/${invitation.id}`);
}

async function quotaAlert(client: SupabaseClient<Database>, alert: AlertRow) {
  const [
    { data: organization },
    { data: product },
    { data: members },
    { data: subscription },
  ] = await Promise.all([
    client.from("organizations").select("name").eq(
      "id",
      alert.organization_id,
    ).single().throwOnError(),
    client.schema("billing").from("products").select("name, kind, unit")
      .eq("id", alert.product_id).single().throwOnError(),
    client.from("agents").select("user_id").eq(
      "organization_id",
      alert.organization_id,
    ).not("user_id", "is", null).is("deleted_at", null).throwOnError(),
    client.schema("billing").from("subscriptions").select("cycle_end").eq(
      "organization_id",
      alert.organization_id,
    ).maybeSingle().throwOnError(),
  ]);

  const emails = new Set<string>();

  for (const { user_id } of members ?? []) {
    const { data } = await client.auth.admin.getUserById(user_id!);
    if (data.user?.email) emails.add(data.user.email);
  }

  const content = describeQuota(
    organization.name,
    product,
    alert,
    subscription?.cycle_end ?? null,
    APP_URL,
  );

  await sendEmails(
    [...emails].map((to): Email => ({ to, ...content })),
    `quota/${alert.organization_id}/${alert.product_id}/${alert.period}/${alert.level}/${alert.created_at}`,
  );
}

/** An invoice left for the owners to pay (billing.invoices_notices). */
async function invoiceNotice(
  client: SupabaseClient<Database>,
  notice: InvoiceNoticeRow,
) {
  const billing = client.schema("billing");

  const { data: invoice } = await billing.from("invoices")
    .select("organization_id, number, currency, ended_plan_id")
    .eq("id", notice.invoice_id).single().throwOnError();

  const { organization_id } = invoice;

  const [
    { data: organization },
    { data: subscription },
    { data: unpaid },
    { data: owners },
  ] = await Promise.all([
    client.from("organizations").select("name").eq("id", organization_id)
      .single().throwOnError(),
    billing.from("subscriptions").select("plan_id, plans(price)")
      .eq("organization_id", organization_id).maybeSingle().throwOnError(),
    billing.from("invoices").select("id, subtotal, payments(amount, status)")
      .eq("organization_id", organization_id).eq("status", "issued")
      .throwOnError(),
    client.from("agents").select("user_id")
      .eq("organization_id", organization_id).eq("role", "owner")
      .not("user_id", "is", null).is("deleted_at", null).throwOnError(),
  ]);

  const owed = unpaid.map(({ id, subtotal, payments }) => ({
    id,
    due: payments
      .filter(({ status }) => status === "succeeded")
      .reduce((due, { amount }) => due - amount, subtotal),
    refused: payments.some(({ status }) => status === "failed"),
  }));
  const own = owed.find(({ id }) => id === notice.invoice_id);

  // Paid or reissued since.
  if (!own) return;

  const paid_plan_id = (subscription?.plans?.price ?? 0) > 0
    ? subscription!.plan_id
    : null;

  const content = invoiceEmail(
    organization.name,
    notice,
    { ...invoice, ...own },
    {
      plan_id: notice.kind === "moved" ? invoice.ended_plan_id : paid_plan_id,
      owed: owed.reduce((sum, { due }) => sum + due, 0),
    },
  );

  const emails = new Set<string>();

  for (const { user_id } of owners) {
    const { data } = await client.auth.admin.getUserById(user_id!);
    if (data.user?.email) emails.add(data.user.email);
  }

  await sendEmails(
    [...emails].map((to): Email => ({ to, ...content })),
    `invoice/${notice.invoice_id}/${notice.kind}/${notice.due_on}`,
  );
}

/**
 * An account the service disconnected (see organizations_addresses.issue), to
 * whoever can reconnect it: the member a personal account belongs to, or the
 * organization's admins and owners for its own.
 */
async function addressIssue(
  client: SupabaseClient<Database>,
  row: AddressRow,
) {
  if (!row.issue) return;

  const agents = client.from("agents").select("user_id").eq(
    "organization_id",
    row.organization_id,
  ).not("user_id", "is", null).is("deleted_at", null);

  const [{ data: organization }, { data: members }] = await Promise.all([
    client.from("organizations").select("name").eq("id", row.organization_id)
      .single().throwOnError(),
    row.agent_id
      ? agents.eq("id", row.agent_id).throwOnError()
      : agents.in("role", ["admin", "owner"]).throwOnError(),
  ]);

  const emails = new Set<string>();

  for (const { user_id } of members ?? []) {
    const { data } = await client.auth.admin.getUserById(user_id!);
    if (data.user?.email) emails.add(data.user.email);
  }

  const { subject, lead, lines, action } = describeIssue(
    organization.name,
    row,
    APP_URL,
  );
  const content = { subject, lines: [...lead, ...lines], action };

  await sendEmails(
    [...emails].map((to): Email => ({ to, ...content })),
    `address-issue/${row.organization_id}/${row.service}/${row.address}/${row.updated_at}`,
  );
}

/**
 * An AI agent its provider fails (see agents.issue), to the organization's
 * admins and owners, who can change it.
 */
async function agentIssue(client: SupabaseClient<Database>, agent: AgentRow) {
  const issue = agent.issue as AgentIssue | null;
  if (!issue) return;

  const [{ data: organization }, { data: members }] = await Promise.all([
    client.from("organizations").select("name").eq("id", agent.organization_id)
      .single().throwOnError(),
    client.from("agents").select("user_id").eq(
      "organization_id",
      agent.organization_id,
    ).in("role", ["admin", "owner"]).not("user_id", "is", null)
      .is("deleted_at", null).throwOnError(),
  ]);

  const emails = new Set<string>();

  for (const { user_id } of members ?? []) {
    const { data } = await client.auth.admin.getUserById(user_id!);
    if (data.user?.email) emails.add(data.user.email);
  }

  const content = agentEmail(organization.name, { ...agent, issue }, APP_URL);

  await sendEmails(
    [...emails].map((to): Email => ({ to, ...content })),
    `agent-issue/${agent.id}/${agent.updated_at}`,
  );
}

/**
 * A campaign the cron paused, saying why (notify_campaign_paused), to the
 * member who made it, or the organization's admins and owners when an AI
 * agent did, or its maker left.
 */
async function campaignPaused(
  client: SupabaseClient<Database>,
  campaign: CampaignRow,
) {
  const members = () =>
    client.from("agents").select("user_id").eq(
      "organization_id",
      campaign.organization_id,
    ).not("user_id", "is", null).is("deleted_at", null);

  const [{ data: organization }, { data: account }, { data: maker }] =
    await Promise.all([
      client.from("organizations").select("name").eq(
        "id",
        campaign.organization_id,
      ).single().throwOnError(),
      client.from("organizations_addresses").select("*")
        .eq("organization_id", campaign.organization_id)
        .eq("service", campaign.service)
        .eq("address", campaign.organization_address)
        .maybeSingle().throwOnError(),
      campaign.agent_id
        ? members().eq("id", campaign.agent_id).throwOnError()
        : Promise.resolve({ data: [] }),
    ]);

  const { data: recipients } = maker?.length
    ? { data: maker }
    : await members().in("role", ["admin", "owner"]).throwOnError();

  const emails = new Set<string>();

  for (const { user_id } of recipients ?? []) {
    const { data } = await client.auth.admin.getUserById(user_id!);
    if (data.user?.email) emails.add(data.user.email);
  }

  const content = campaignEmail(organization.name, campaign, account);

  await sendEmails(
    [...emails].map((to): Email => ({ to, ...content })),
    `campaign-paused/${campaign.id}/${campaign.updated_at}`,
  );
}
