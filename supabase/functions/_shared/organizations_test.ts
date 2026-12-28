//   cd supabase/functions && deno test _shared
import { deepStrictEqual } from "node:assert/strict";
import { type ApiCall, inOrganization } from "./organizations.ts";

const ORG = "3a182d8d-d6d8-44bd-b021-029915476b8c";
const OTHER = "4b293e9e-5f4a-5b7c-9d0e-1f2a3b4c5d6e";

const called = (call: ApiCall) =>
  inOrganization(call, () => Promise.resolve(ORG));

/** The call goes as it came, and the organization isn't even looked up. */
const untouched = async (call: ApiCall) =>
  deepStrictEqual(
    await inOrganization(call, () => Promise.reject(new Error("looked up"))),
    call,
  );

Deno.test("a table is filtered to the organization worked in", async () => {
  for (const method of ["GET", "HEAD", "PATCH", "DELETE"]) {
    for (
      const [path, separator] of [
        ["/rest/v1/contacts", "?"],
        ["/rest/v1/messages?content->>text=ilike.*a b*&limit=5", "&"],
        ["/rest/v1/messages?select=id,organization_id", "&"],
        // The filter of an embedded table, not of this one.
        ["/rest/v1/conversations?messages.organization_id=eq.1", "&"],
      ]
    ) {
      deepStrictEqual(
        (await called({ method, path })).path,
        `${path}${separator}organization_id=eq.${ORG}`,
      );
    }
  }
});

Deno.test("a new row says it, unless it says another", async () => {
  const insert = async (body: unknown) =>
    (await called({ method: "POST", path: "/rest/v1/contacts", body })).body;

  deepStrictEqual(await insert({ name: "Ana" }), {
    organization_id: ORG,
    name: "Ana",
  });
  deepStrictEqual(
    await insert([{ name: "Ana" }, { name: "Eva", organization_id: OTHER }]),
    [
      { organization_id: ORG, name: "Ana" },
      { organization_id: OTHER, name: "Eva" },
    ],
  );
});

Deno.test("an Edge Function gets it in its body, or its query", async () => {
  const templates = "/functions/v1/whatsapp-management/templates";
  const connect = "/functions/v1/slack-management/connect";

  deepStrictEqual(
    await called({ method: "PUT", path: templates, body: { a: 1 } }),
    { method: "PUT", path: templates, body: { organization_id: ORG, a: 1 } },
  );
  deepStrictEqual(await called({ method: "DELETE", path: connect }), {
    method: "DELETE",
    path: `${connect}?organization_id=${ORG}`,
  });
});

Deno.test("a call that names one is left as it is", async () => {
  await untouched({
    method: "GET",
    path: `/rest/v1/messages?organization_id=eq.${OTHER}`,
  });
  await untouched({
    method: "GET",
    path: `/rest/v1/messages?or=(organization_id.eq.${OTHER},id.eq.1)`,
  });
  await untouched({
    method: "POST",
    path: "/rest/v1/contacts",
    body: { name: "Ana", organization_id: OTHER },
  });
  await untouched({
    method: "DELETE",
    path: `/functions/v1/slack-management/connect?organization_id=${OTHER}`,
  });
});

Deno.test("what takes no organization is left as it is", async () => {
  await untouched({ method: "GET", path: "/rest/v1/" });
  await untouched({ method: "GET", path: "/rest/v1/organizations?select=id" });
  await untouched({ method: "GET", path: "/rest/v1/messages_media" });
  await untouched({
    method: "POST",
    path: "/rest/v1/rpc/text_limit",
    body: { service: "whatsapp" },
  });
  await untouched({
    method: "PUT",
    path: "/rest/v1/contacts?id=eq.1",
    body: { id: "1", name: "Ana" },
  });
  await untouched({
    method: "GET",
    path: "/rest/v1/plans",
    headers: { "Accept-Profile": "billing" },
  });
});
