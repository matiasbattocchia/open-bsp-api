// A template's sample files on their way to Meta. Meta and the storage are
// answers of the test's.
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { TemplateData } from "../_shared/supabase.ts";
import { withSampleHandles } from "./template_samples.ts";

type Components = TemplateData["components"];

const LINK = "https://scontent.whatsapp.net/v/t61.29466-34/97_n.jpg?oh=1&oe=67";
const STORED = "internal://media/organizations/org/attachments/a1b2.png";

/** A storage that holds STORED alone. */
const storage = {
  storage: {
    from: (bucket: string) => ({
      download: (key: string) =>
        Promise.resolve(
          `internal://${bucket}${key}` === STORED
            ? { data: new Blob([new Uint8Array(5)], { type: "image/png" }) }
            : { error: new Error("Object not found") },
        ),
    }),
  },
} as unknown as SupabaseClient;

const handles = (components: Components, app_ids = ["app"]) =>
  withSampleHandles(components, storage, "token", app_ids);

const body = { type: "BODY" as const, text: "Hi {{name}}!" };
const buttons = {
  type: "BUTTONS" as const,
  buttons: [
    { type: "QUICK_REPLY" as const, text: "Yes" },
    { type: "URL" as const, text: "See", url: "https://example.com" },
  ],
};
const header = (sample: string) => ({
  type: "HEADER" as const,
  format: "IMAGE" as const,
  example: { header_handle: [sample] as [string] },
});

/** What Meta was asked while `run` ran, and what came of it. */
async function asked<T>(
  run: () => Promise<T>,
  answer: (url: string) => Response | undefined = () => undefined,
) {
  const requests: {
    url: string;
    authorization: string | null;
    bytes: number;
  }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    requests.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
      bytes: (init?.body as ArrayBuffer | undefined)?.byteLength ?? 0,
    });
    return Promise.resolve(
      answer(url) ??
        (url.startsWith(LINK)
          ? new Response(new Uint8Array(7), {
            headers: { "content-type": "image/jpeg" },
          })
          : url.includes("/uploads?")
          ? Response.json({ id: "upload:session" })
          : Response.json({ h: "4:handle" })),
    );
  };

  try {
    return { result: await run(), requests };
  } finally {
    globalThis.fetch = real;
  }
}

/** An upload as Meta is asked for it: opened, then sent. */
const upload = (query: string, bytes: number) => [
  {
    url: `https://graph.facebook.com/v24.0/app/uploads?${query}`,
    authorization: "OAuth token",
    bytes: 0,
  },
  {
    url: "https://graph.facebook.com/v24.0/upload:session",
    authorization: "OAuth token",
    bytes,
  },
];

Deno.test("a stored sample is uploaded, and the rest stays", async () => {
  const { result, requests } = await asked(() =>
    handles([header(STORED), body, buttons])
  );

  deepStrictEqual(result, [header("4:handle"), body, buttons]);
  deepStrictEqual(
    requests,
    upload("file_name=a1b2.png&file_length=5&file_type=image%2Fpng", 5),
  );
});

Deno.test("a sample that is Meta's link is uploaded again", async () => {
  const { result, requests } = await asked(() => handles([header(LINK), body]));

  deepStrictEqual(result, [header("4:handle"), body]);
  deepStrictEqual(requests, [
    { url: LINK, authorization: null, bytes: 0 },
    ...upload("file_name=97_n.jpg&file_length=7&file_type=image%2Fjpeg", 7),
  ]);
});

Deno.test("so is each card's of a carousel", async () => {
  const carousel = (...samples: string[]): Components => [body, {
    type: "CAROUSEL",
    cards: [
      ...samples.map((sample) => ({ components: [header(sample), body] })),
      { components: [body] },
    ],
  }];
  const { result } = await asked(() => handles(carousel(LINK, STORED)));

  deepStrictEqual(result, carousel("4:handle", "4:handle"));
});

Deno.test("a handle, or a link that is not Meta's, goes as it is", async () => {
  for (
    const sample of [
      "4:aW1hZ2U=",
      "https://example.com/a.jpg",
      "https://scontent.whatsapp.net.example.com/a.jpg",
      "http://scontent.whatsapp.net/a.jpg",
    ]
  ) {
    const { result, requests } = await asked(() => handles([header(sample)]));
    deepStrictEqual(result, [header(sample)]);
    strictEqual(requests.length, 0);
  }
});

Deno.test("with several apps, the upload is opened in the token's", async () => {
  const { result } = await asked(
    () => handles([header(LINK)], ["other", "app"]),
    (url) =>
      url.includes("/other/uploads")
        ? Response.json({ error: { code: 190 } }, { status: 400 })
        : undefined,
  );
  deepStrictEqual(result, [header("4:handle")]);
});

Deno.test("a sample that can't be read or uploaded refuses the template", async () => {
  await rejects(
    asked(
      () => handles([header(LINK)]),
      (url) =>
        url.includes("/uploads?")
          ? Response.json({ error: { code: 100 } }, { status: 400 })
          : undefined,
    ),
    { status: 400, message: "Could not upload the template's sample file" },
  );
  await rejects(
    asked(
      () => handles([header(LINK)]),
      (url) =>
        url === LINK ? new Response("expired", { status: 403 }) : undefined,
    ),
    { status: 502 },
  );
  await rejects(
    asked(() => handles([header(STORED.replace("a1b2", "gone"))])),
    {
      status: 400,
      message: "Could not read the template's sample file from storage",
    },
  );
});
