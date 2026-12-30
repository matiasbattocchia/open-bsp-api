import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { isSigned } from "./signature.ts";

// Standard Webhooks' own example.
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const TIMESTAMP = 1614265330;
const BODY = '{"test": 2432232314}';
const SIGNATURE = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

function headers(changes: Record<string, string> = {}) {
  return new Headers({
    "webhook-id": ID,
    "webhook-timestamp": String(TIMESTAMP),
    "webhook-signature": SIGNATURE,
    ...changes,
  });
}

const NOW = TIMESTAMP * 1000;

Deno.test("a delivery signed with the secret is taken", async () => {
  assertEquals(await isSigned(SECRET, headers(), BODY, NOW), true);

  // While the secret is rotated, one signature for each.
  const both = headers({ "webhook-signature": `v1,AAAA ${SIGNATURE}` });
  assertEquals(await isSigned(SECRET, both, BODY, NOW), true);
});

Deno.test("anything else is refused", async () => {
  const refused: [string | undefined, Headers, string, number][] = [
    [undefined, headers(), BODY, NOW],
    [SECRET, new Headers(), BODY, NOW],
    [SECRET, headers({ "webhook-signature": "v1,AAAA" }), BODY, NOW],
    [SECRET, headers({ "webhook-id": "msg_other" }), BODY, NOW],
    [SECRET, headers(), '{"test": 1}', NOW],
    // An old one sent again.
    [SECRET, headers(), BODY, NOW + 6 * 60 * 1000],
  ];

  for (const [secret, sent, body, now] of refused) {
    assertEquals(await isSigned(secret, sent, body, now), false);
  }
});
