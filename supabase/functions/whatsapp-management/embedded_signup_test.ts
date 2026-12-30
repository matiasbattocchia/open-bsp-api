// What is recorded of a signup that ended without connecting; and what
// disconnecting a WhatsApp number asks Meta, and what it leaves.
//
// The second runs on a real database, Meta being answers of the test's. With
// the local stack up (`npx supabase start`):
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net whatsapp-management
//
// Without them those tests are skipped.
import { deepStrictEqual, rejects } from "node:assert/strict";
import {
  createUnsecureClient,
  type WhatsAppOrganizationAddressExtra,
} from "../_shared/supabase.ts";
import { deleteSignup, recordSignupPopupEvent } from "./embedded_signup.ts";

const WABA = "a-waba-of-the-tests";

/** What is logged of how a signup's popup ended. */
async function recorded(event: string, data?: unknown) {
  const rows: { level: string; message: string }[] = [];
  const client = {
    from: () => ({
      insert: (row: { level: string; message: string }) => {
        rows.push(row);
        return { throwOnError: () => Promise.resolve() };
      },
    }),
  };

  await recordSignupPopupEvent(
    client as unknown as Parameters<typeof recordSignupPopupEvent>[0],
    { organization_id: "an-organization", event, data },
  );
  return rows.map(({ level, message }) => [level, message]);
}

Deno.test("a signup that ended without connecting says how", async () => {
  deepStrictEqual(
    await recorded("CANCEL", { current_step: "ASSET_CREATION" }),
    [
      ["warning", "Signup abandoned at step ASSET_CREATION"],
    ],
  );
  deepStrictEqual(await recorded("CANCEL", { error_message: "Not this one" }), [
    ["error", "Meta signup error: Not this one"],
  ]);
  deepStrictEqual(await recorded("CLOSED", { waba_id: WABA }), [
    ["error", "Meta finished the signup without giving its code"],
  ]);
  deepStrictEqual(await recorded("CLOSED"), [
    ["warning", "Signup window closed without a result"],
  ]);
  deepStrictEqual(await recorded("SOMETHING_NEW"), [
    ["warning", "Unhandled signup event SOMETHING_NEW"],
  ]);
});

/** Disconnects a connected number, Meta answering its deregistration with this
 * status, and says what Meta was asked and how the account was left. */
async function disconnect(
  flow_type: WhatsAppOrganizationAddressExtra["flow_type"],
  deregister = 200,
) {
  const client = createUnsecureClient();
  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Tests" })
    .select()
    .single()
    .throwOnError();
  const address = String(Date.now()) + Math.floor(Math.random() * 1000);

  await client
    .from("organizations_addresses")
    .insert({
      organization_id,
      service: "whatsapp",
      address,
      status: "connected",
      extra: { flow_type, waba_id: WABA + address },
      vault: { access_token: "a-token-of-the-tests" },
    })
    .throwOnError();

  const asked: string[] = [];
  const { fetch } = globalThis;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "graph.facebook.com") return fetch(input, init);
    const what = url.pathname.split("/").at(-1)!;
    asked.push(`${init?.method} ${what}`);
    const status = what === "deregister" ? deregister : 200;
    return Promise.resolve(
      Response.json(
        status === 200 ? { success: true } : { error: { code: 200 } },
        { status },
      ),
    );
  };

  try {
    const done = deleteSignup(client, {
      organization_id,
      phone_number_id: address,
    });
    if (deregister >= 500) await rejects(done);
    else await done;

    const { data: { status, decrypted_vault } } = await client
      .from("organizations_addresses")
      .select("status, decrypted_vault")
      .eq("organization_id", organization_id)
      .eq("address", address)
      .single()
      .throwOnError();
    return { asked, status, token: !!decrypted_vault?.access_token };
  } finally {
    globalThis.fetch = fetch;
    await client
      .from("organizations_addresses")
      .update({ status: "disconnected" })
      .eq("organization_id", organization_id)
      .eq("address", address)
      .throwOnError();
    await client
      .from("organizations")
      .delete()
      .eq("id", organization_id)
      .throwOnError();
  }
}

function test(name: string, run: () => Promise<void>) {
  Deno.test({
    name,
    ignore: !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    sanitizeOps: false,
    sanitizeResources: false,
    fn: run,
  });
}

test("a number Meta releases is disconnected", async () => {
  deepStrictEqual(await disconnect("new_phone_number"), {
    asked: ["POST deregister"],
    status: "disconnected",
    token: false,
  });
});

test("a number Meta refuses to release is disconnected, unheard", async () => {
  deepStrictEqual(await disconnect("new_phone_number", 400), {
    asked: ["POST deregister", "DELETE subscribed_apps"],
    status: "disconnected",
    token: false,
  });
});

test("a number stays connected while Meta fails", async () => {
  deepStrictEqual(await disconnect("new_phone_number", 503), {
    asked: ["POST deregister"],
    status: "connected",
    token: true,
  });
});

test("a number of the Business app is never deregistered", async () => {
  deepStrictEqual(await disconnect("existing_phone_number"), {
    asked: ["DELETE subscribed_apps"],
    status: "disconnected",
    token: false,
  });
});
