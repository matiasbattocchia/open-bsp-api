/**
 * A person's organizations: invitations, creating one, joining one, and the
 * one an API call is about. Shared by the Claude Code plugin and the remote MCP
 * server; neither Node nor Deno.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./db_types.ts";

export type Role = "owner" | "admin" | "member";

type Tables = Database["public"]["Tables"];

/** The tables whose rows don't say their organization. */
const NO_ORGANIZATION: Record<
  {
    [T in keyof Tables]: "organization_id" extends keyof Tables[T]["Row"]
      ? never
      : T;
  }[keyof Tables],
  true
> = { organizations: true, messages_media: true, agent_calls: true };

export type ApiCall = {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
};

/**
 * The call, in the organization worked in when it names none: a table is
 * filtered to it, and a new row or an Edge Function's body says it. Naming
 * another of the person's works there. A search with no organization has the
 * database read everyone's rows to find the few the caller may see.
 */
export async function inOrganization(
  call: ApiCall,
  workingIn: () => Promise<string>,
): Promise<ApiCall> {
  const { method, path, body, headers = {} } = call;
  const [, api, name] = path.match(/^\/(rest|functions)\/v1\/([^/?]+)/) ?? [];
  const params = [...new URLSearchParams(path.split("?")[1])];

  // The query string names it: a filter, or one inside or=(…) or and=(…).
  if (
    !name ||
    params.some(([key, value]) =>
      key === "organization_id" ||
      (/^(not\.)?(or|and)$/.test(key) && value.includes("organization_id"))
    )
  ) {
    return call;
  }

  if (api === "rest") {
    // No function called by /rpc/ takes one, another schema's tables may not
    // have it, and a PUT is filtered by its key alone.
    if (
      name === "rpc" || name in NO_ORGANIZATION || method === "PUT" ||
      Object.keys(headers).some((h) => /^(accept|content)-profile$/i.test(h))
    ) {
      return call;
    }
    if (method !== "POST") {
      return { ...call, path: withParam(path, `eq.${await workingIn()}`) };
    }
  } else if (body === undefined) {
    return { ...call, path: withParam(path, await workingIn()) };
  }

  const rows: { organization_id?: string }[] = Array.isArray(body)
    ? body
    : [body ?? {}];
  if (rows.every((row) => row.organization_id)) return call;

  const organization_id = await workingIn();
  const filled = rows.map((row) => ({ organization_id, ...row }));
  return { ...call, body: Array.isArray(body) ? filled : filled[0] };
}

function withParam(path: string, value: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}organization_id=${value}`;
}

export type Invitation = {
  id: string;
  organization_id: string;
  organization_name: string | null;
  invited_by_name: string | null;
  role: Role;
};

/** The invitations waiting for this person's own answer. */
export async function listInvitations(
  supabase: SupabaseClient,
  email: string | undefined,
): Promise<Invitation[]> {
  if (!email) return [];

  const { data } = await supabase
    .from("invitations")
    .select(
      "id, organization_id, organization_name, invited_by_name, role, email",
    )
    .eq("status", "pending")
    .throwOnError();

  // Members also read their orgs' invitations to others; only the person's own.
  const own = email.toLowerCase();
  return (data ?? []).filter((i) => i.email.toLowerCase() === own);
}

/**
 * Create an organization; the database makes the person its owner. The row is
 * readable only once that membership exists, so the id is chosen here rather
 * than read back from the insert.
 */
export async function createOrg(
  supabase: SupabaseClient,
  name: string,
): Promise<string> {
  const id = crypto.randomUUID();
  await supabase.from("organizations").insert({ id, name }).throwOnError();
  return id;
}

/** Join the organization an invitation is for. */
export async function acceptInvitation(
  supabase: SupabaseClient,
  invitation: Pick<Invitation, "id" | "organization_id">,
): Promise<string> {
  await supabase
    .rpc("accept_invitation", { invitation_id: invitation.id })
    .throwOnError();
  return invitation.organization_id;
}
