// A comment on one of the account's posts, as it is stored: its words, its
// picture, or neither (a sticker, of which TikTok says nothing).
//
// It runs the webhook on a real database, as instagram-webhook's tests do, with
// a TikTok made up here, and is skipped without one:
//
//   cd supabase/functions
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<its key> \
//     deno test --allow-env --allow-net tiktok-webhook
import { deepStrictEqual, match } from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createUnsecureClient } from "../_shared/supabase.ts";

const SECRET = "a-secret";
const PICTURE = "https://files.test/picture.jpg";
const GONE = "https://files.test/gone.jpg";
const PUBLISHED = 1_700_000_000;

let webhook: ((request: Request) => Promise<Response>) | undefined;

/** The function's handler, which it gives to Deno.serve as it loads. */
async function handler() {
  if (!webhook) {
    const serve = Deno.serve;
    Deno.serve = ((given: typeof webhook) => {
      webhook = given;
    }) as unknown as typeof Deno.serve;
    await import("./index.ts");
    Deno.serve = serve;
  }
  return webhook!;
}

/** The post and the comment as stored, once TikTok says there is one. */
async function stored(comment: { text: string; image_url?: string }) {
  const client = createUnsecureClient();
  const address = `account-${crypto.randomUUID()}`;
  const video_id = `7${Math.floor(Math.random() * 1e15)}`;
  const comment_id = `8${Math.floor(Math.random() * 1e15)}`;
  const { fetch } = globalThis;
  const receive = await handler();

  const { data: { id: organization_id } } = await client
    .from("organizations")
    .insert({ name: "Comments" })
    .select("id")
    .single()
    .throwOnError();

  // Nothing leaves this machine: TikTok and the files are these.
  const own = new URL(Deno.env.get("SUPABASE_URL")!).host;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.host === own) return await fetch(input, init);
    if (url.href === PICTURE) {
      return new Response("picture", {
        headers: { "Content-Type": "image/jpeg" },
      });
    }

    const data = url.pathname.endsWith("/business/comment/list/")
      ? { comments: [{ comment_id, video_id, owner: false, ...comment }] }
      : url.pathname.endsWith("/business/video/list/")
      ? { videos: [{ item_id: video_id, create_time: String(PUBLISHED) }] }
      : undefined;
    return data
      ? Response.json({ code: 0, message: "OK", data })
      : new Response(null, { status: 404 });
  };

  try {
    await client
      .from("organizations_addresses")
      .insert({
        organization_id,
        service: "tiktok",
        address,
        extra: { token_expires_at: new Date(Date.now() + 36e5).toISOString() },
        vault: { access_token: "none", refresh_token: "none" },
      })
      .throwOnError();

    const seconds = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      event: "comment.update",
      user_openid: address,
      create_time: seconds,
      content: JSON.stringify({
        comment_id,
        video_id,
        parent_comment_id: "0",
        comment_type: "comment",
        comment_action: "insert",
        timestamp: seconds * 1000,
        unique_identifier: "ana",
        text: comment.text,
      }),
    });
    const signature = createHmac("sha256", SECRET)
      .update(`${seconds}.${body}`)
      .digest("hex");

    const response = await receive(
      new Request("http://localhost/tiktok-webhook", {
        method: "POST",
        headers: { "TikTok-Signature": `t=${seconds},s=${signature}` },
        body,
      }),
    );
    await response.body?.cancel();
    deepStrictEqual(response.status, 200);

    const { data: rows } = await client
      .from("messages")
      .select("sender_address, content, timestamp")
      .eq("organization_id", organization_id)
      .order("timestamp")
      .throwOnError();

    deepStrictEqual(rows.map((row) => row.sender_address), [null, "ana"]);
    return {
      post: rows[0],
      // deno-lint-ignore no-explicit-any
      comment: rows[1].content as any,
    };
  } finally {
    globalThis.fetch = fetch;
    // An organization with a connected account is not deleted.
    await client
      .from("organizations_addresses")
      .update({ status: "disconnected" })
      .eq("organization_id", organization_id)
      .throwOnError();
    await client
      .from("organizations")
      .delete()
      .eq("id", organization_id)
      .throwOnError();
  }
}

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name,
    ignore: Deno.permissions.querySync({ name: "env" }).state !== "granted" ||
      !Deno.env.get("SUPABASE_URL") ||
      !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    // the client keeps its connections open
    sanitizeResources: false,
    sanitizeOps: false,
    fn: () => {
      Deno.env.set("TIKTOK_APP_ID", "an-app");
      Deno.env.set("TIKTOK_APP_SECRET", SECRET);
      return fn();
    },
  });
}

test("a comment keeps its words, under its post as published", async () => {
  const { post, comment } = await stored({ text: "Nice!" });
  deepStrictEqual(comment, {
    version: "1",
    type: "data",
    kind: "comment",
    data: {},
    text: "Nice!",
  });
  deepStrictEqual(Date.parse(post.timestamp), PUBLISHED * 1000);
});

test("a comment that is a picture is a file, with any words it has", async () => {
  for (const text of ["", "Look"]) {
    const { comment: { file, ...comment } } = await stored({
      text,
      image_url: PICTURE,
    });
    deepStrictEqual(comment, {
      version: "1",
      type: "file",
      kind: "comment",
      ...(text && { text }),
    });
    match(file.uri, /^internal:\/\/media\/organizations\/.+\/attachments\//);
    deepStrictEqual([file.mime_type, file.size], ["image/jpeg", 7]);
  }
});

test("a sticker, or a picture that can't be had, is an empty comment", async () => {
  for (const image_url of [undefined, GONE]) {
    const { comment } = await stored({ text: "", image_url });
    deepStrictEqual([comment.type, comment.kind, comment.text], [
      "data",
      "comment",
      "",
    ]);
  }
});
