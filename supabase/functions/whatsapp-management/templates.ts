import {
  createUnsecureClient,
  type Database,
  type TemplateData,
} from "../_shared/supabase.ts";
import {
  fetchAllTemplates,
  MetaError,
  saveTemplates,
  syncTemplates,
} from "../_shared/whatsapp_templates.ts";
import { withSampleHandles } from "./template_samples.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import { ContentfulStatusCode } from "jsr:@hono/hono/utils/http-status";

const API_VERSION = "v24.0";

/**
 * The account's WABA and token. The caller's client says whether they may use
 * the account; the token, which decrypted_vault answers to owners alone, is
 * read with the service role once they may.
 */
async function getBusinessCredentials(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
): Promise<{ waba_id: string; access_token: string }> {
  const { data } = await client
    .from("organizations_addresses")
    .select("status, issue, extra->>waba_id")
    .eq("organization_id", organization_id)
    .eq("service", "whatsapp")
    .eq("address", organization_address)
    .maybeSingle()
    .throwOnError();

  if (!data) {
    throw new HTTPException(404, {
      message: "No such WhatsApp account in this organization",
    });
  }

  // Meta answers a disconnected account's requests with errors of its own
  // (an unshared or deleted WABA does not exist for us), so they are not asked.
  if (data.status !== "connected") {
    throw new HTTPException(409, {
      message: "The WhatsApp account is disconnected",
      cause: data.issue,
    });
  }

  const { data: vault } = await createUnsecureClient()
    .from("organizations_addresses")
    .select("access_token:decrypted_vault->>access_token")
    .eq("organization_id", organization_id)
    .eq("service", "whatsapp")
    .eq("address", organization_address)
    .single()
    .throwOnError();

  if (!vault.access_token) {
    throw new HTTPException(409, {
      message: "The WhatsApp account has no access token",
    });
  }

  return { waba_id: data.waba_id, access_token: vault.access_token };
}

// The organization's copy follows each change; best-effort, since the change
// itself is done.
async function resync(
  organization_id: string,
  waba_id: string,
  access_token: string,
) {
  await syncTemplates(
    createUnsecureClient(),
    organization_id,
    waba_id,
    access_token,
  ).catch((error) =>
    log.warn("Could not sync the WhatsApp templates", {
      organization_id,
      waba_id,
      error: error instanceof Error ? error.message : error,
    })
  );
}

/** Every template of the account, which refreshes the organization's copy. */
export async function listTemplates(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
): Promise<{ data: TemplateData[]; paging?: unknown }> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const data = await fetchAllTemplates(waba_id, access_token).catch((error) => {
    throw error instanceof MetaError
      ? new HTTPException(error.status as ContentfulStatusCode, {
        message: "Could not fetch templates",
        cause: error.body,
      })
      : error;
  });

  await saveTemplates(createUnsecureClient(), organization_id, waba_id, data)
    .catch((error) =>
      log.warn("Could not save the WhatsApp templates", {
        organization_id,
        waba_id,
        error: error instanceof Error ? error.message : error,
      })
    );

  return { data };
}

export async function fetchTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
): Promise<TemplateData> {
  const { access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${template.id}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${access_token}` },
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not fetch template",
      cause: await response.json().catch(() => ({})),
    });
  }

  return await response.json();
}

export async function createTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
): Promise<{
  id: string;
  status: string;
  category: string;
}> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const { name, category, language, components, parameter_format } = template;

  const filteredTemplate = {
    name,
    category,
    allow_category_change: true,
    language,
    // Meta reads {{first_name}} as a variable only in a NAMED template.
    ...(parameter_format && { parameter_format }),
    components: await withSampleHandles(components, client, access_token),
  };

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/message_templates`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(filteredTemplate),
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not create template",
      cause: await response.json().catch(() => ({})),
    });
  }

  const created = await response.json();
  await resync(organization_id, waba_id, access_token);
  return created;
}

export async function editTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
): Promise<{
  success: boolean;
}> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const filteredTemplate = {
    category: template.category,
    components: await withSampleHandles(
      template.components,
      client,
      access_token,
    ),
  };

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${template.id}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(filteredTemplate),
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not update template",
      cause: await response.json().catch(() => ({})),
    });
  }

  const updated = await response.json();
  await resync(organization_id, waba_id, access_token);
  return updated;
}

export async function deleteTemplate(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  template: TemplateData,
): Promise<{
  success: boolean;
}> {
  const { waba_id, access_token } = await getBusinessCredentials(
    client,
    organization_id,
    organization_address,
  );

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${waba_id}/message_templates?name=${template.name}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${access_token}`,
      },
    },
  );

  if (!response.ok) {
    throw new HTTPException(response.status as ContentfulStatusCode, {
      message: "Could not delete template",
      cause: await response.json().catch(() => ({})),
    });
  }

  const deleted = await response.json();
  await resync(organization_id, waba_id, access_token);
  return deleted;
}
