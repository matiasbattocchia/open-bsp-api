/**
 * The organization's copy of its WhatsApp templates (public.whatsapp_templates):
 * what a template message is checked against and rendered from when it is
 * inserted (see public.render_whatsapp_template). Meta is the source; this
 * module replaces a WABA's copy with what Meta lists.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, TemplateData } from "./supabase.ts";
import * as log from "./logger.ts";

const API_VERSION = "v24.0";

/** Meta refused a request: its status and what it answered. */
export class MetaError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

/** Every template of a WABA, every page of Meta's listing. */
export async function fetchAllTemplates(
  waba_id: string,
  access_token: string,
): Promise<TemplateData[]> {
  const templates: TemplateData[] = [];
  // Meta's default fields, and the quality it rates each with.
  let url: string | undefined =
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/message_templates?limit=100&fields=id,name,status,category,language,components,sub_category,parameter_format,quality_score`;

  while (url) {
    const response: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${access_token}` },
    });

    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new MetaError(
        `Meta answered ${response.status} listing the templates of WABA ${waba_id}: ${
          body?.error?.message ?? "no message"
        }`,
        response.status,
        body,
      );
    }

    const page: { data: TemplateData[]; paging?: { next?: string } } =
      await response.json();
    templates.push(...page.data);
    url = page.paging?.next;
  }

  return templates;
}

/**
 * Replaces an organization's copy of a WABA's templates with `templates`, all
 * of them as Meta lists them. `client` writes past RLS: members only read the
 * copy.
 */
export async function saveTemplates(
  client: SupabaseClient<Database>,
  organization_id: string,
  waba_id: string,
  listed: TemplateData[],
): Promise<void> {
  // Meta can list one name and language twice; the copy holds one: the
  // approved one, else the first listed.
  const unique = new Map<string, TemplateData>();
  for (const template of listed) {
    const key = `${template.name} ${template.language}`;
    const kept = unique.get(key);
    if (
      !kept || (kept.status !== "APPROVED" && template.status === "APPROVED")
    ) {
      unique.set(key, template);
    }
  }
  const templates = [...unique.values()];

  if (templates.length) {
    await client
      .from("whatsapp_templates")
      .upsert(
        templates.map((template) => ({
          organization_id,
          waba_id,
          name: template.name,
          language: template.language,
          id: template.id,
          status: template.status,
          category: template.category ?? null,
          components: template.components ?? [],
          // As Meta rates it now; the quality webhook tells a change between.
          quality_score: template.quality_score?.score ?? null,
          updated_at: new Date().toISOString(),
        })),
        { onConflict: "organization_id,waba_id,name,language" },
      )
      .throwOnError();
  }

  // What Meta no longer lists was deleted. Each translation has its own id.
  let gone = client
    .from("whatsapp_templates")
    .delete()
    .eq("organization_id", organization_id)
    .eq("waba_id", waba_id);

  if (templates.length) {
    gone = gone.not("id", "in", `(${templates.map((t) => t.id).join(",")})`);
  }

  await gone.throwOnError();
}

/** Replaces an organization's copy of a WABA's templates with Meta's. */
export async function syncTemplates(
  client: SupabaseClient<Database>,
  organization_id: string,
  waba_id: string,
  access_token: string,
): Promise<void> {
  await saveTemplates(
    client,
    organization_id,
    waba_id,
    await fetchAllTemplates(waba_id, access_token),
  );
}

/**
 * Syncs every organization connected through a WABA: what Meta's template
 * webhooks name. One failing does not stop the others.
 */
export async function syncWabaTemplates(
  client: SupabaseClient<Database>,
  waba_id: string,
): Promise<void> {
  const { data: accounts } = await client
    .from("organizations_addresses")
    .select("organization_id, access_token:decrypted_vault->>access_token")
    .eq("service", "whatsapp")
    .eq("status", "connected")
    .eq("extra->>waba_id", waba_id)
    .throwOnError();

  const seen = new Set<string>();

  for (const { organization_id, access_token } of accounts ?? []) {
    if (seen.has(organization_id) || !access_token) continue;
    seen.add(organization_id);

    await syncTemplates(client, organization_id, waba_id, access_token).catch(
      (error) =>
        log.warn("Could not sync the WhatsApp templates", {
          organization_id,
          waba_id,
          error: error instanceof Error ? error.message : error,
        }),
    );
  }
}
