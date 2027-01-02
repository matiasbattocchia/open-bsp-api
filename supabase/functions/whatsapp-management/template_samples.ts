import type { SupabaseClient } from "@supabase/supabase-js";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import type { ContentfulStatusCode } from "jsr:@hono/hono/utils/http-status";
import { downloadFromStorage } from "../_shared/media.ts";
import type { TemplateData } from "../_shared/supabase.ts";

const API_VERSION = "v24.0";

type Components = TemplateData["components"];

/** A sample as Meta answers it: a link to its own servers. */
function isMetaLink(sample: string) {
  if (!URL.canParse(sample)) return false;
  const { protocol, hostname } = new URL(sample);
  return protocol === "https:" &&
    /(^|\.)(whatsapp\.net|fbcdn\.net)$/.test(hostname);
}

async function refuse(message: string, response: Response): Promise<never> {
  throw new HTTPException(response.status as ContentfulStatusCode, {
    message,
    cause: await response.json().catch(() => ({})),
  });
}

/**
 * The file a sample names: one in storage, which `client` says whether the
 * caller may read, or Meta's. Undefined for anything else, a handle among it.
 */
async function sampleFile(
  sample: string,
  client: SupabaseClient,
): Promise<Blob | undefined> {
  if (sample.startsWith("internal://media/")) {
    return await downloadFromStorage(client, sample).catch((cause) => {
      throw new HTTPException(400, {
        message: "Could not read the template's sample file from storage",
        cause,
      });
    });
  }

  if (!isMetaLink(sample)) return;

  const response = await fetch(sample, { redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new HTTPException(502, {
      message:
        "Could not read the template's sample file: list the templates again for a fresh link",
    });
  }
  return await response.blob();
}

/**
 * Uploads a sample to Meta and returns its handle.
 * https://developers.facebook.com/docs/graph-api/guides/upload
 */
async function uploadSample(
  file: Blob,
  file_name: string,
  access_token: string,
  app_ids: string[],
): Promise<string> {
  const query = new URLSearchParams({
    file_name,
    file_length: String(file.size),
    file_type: file.type.split(";")[0],
  });
  const headers = { Authorization: `OAuth ${access_token}` };

  // An account doesn't say which of our apps its token is from: Meta opens
  // the upload for that one alone.
  let session: Response | undefined;
  for (const app_id of app_ids) {
    await session?.body?.cancel();
    session = await fetch(
      `https://graph.facebook.com/${API_VERSION}/${app_id}/uploads?${query}`,
      { method: "POST", headers },
    );
    if (session.ok) break;
  }

  if (!session) {
    throw new HTTPException(500, {
      message: "META_APP_ID environment variable not set",
    });
  }
  if (!session.ok) {
    return refuse("Could not upload the template's sample file", session);
  }

  const { id } = await session.json();
  const uploaded = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${id}`,
    {
      method: "POST",
      headers: { ...headers, file_offset: "0" },
      body: await file.arrayBuffer(),
    },
  );
  if (!uploaded.ok) {
    return refuse("Could not upload the template's sample file", uploaded);
  }

  return (await uploaded.json()).h;
}

/**
 * A template's components as Meta takes them. It takes the sample of a
 * picture, video or document header only as the handle of an upload, so the
 * file that is given in its place is uploaded: a stored one, or the link Meta
 * answered for the sample it has. An edit replaces every component: a header
 * left out for want of a handle would be deleted from the template.
 */
export async function withSampleHandles(
  components: Components,
  client: SupabaseClient,
  access_token: string,
  app_ids = (Deno.env.get("META_APP_ID") ?? "").split("|").filter(Boolean),
): Promise<Components> {
  return await Promise.all(components.map(async (component) => {
    if (component.type === "CAROUSEL") {
      return {
        ...component,
        cards: await Promise.all(component.cards.map(async (card) => ({
          ...card,
          components: await withSampleHandles(
            card.components,
            client,
            access_token,
            app_ids,
          ),
        }))),
      };
    }

    if (component.type !== "HEADER" || component.format === "TEXT") {
      return component;
    }

    const sample = component.example?.header_handle?.[0];
    const file = sample && await sampleFile(sample, client);
    if (!file) return component;

    const handle = await uploadSample(
      file,
      new URL(sample).pathname.split("/").at(-1)!,
      access_token,
      app_ids,
    );
    return { ...component, example: { header_handle: [handle] as [string] } };
  }));
}
