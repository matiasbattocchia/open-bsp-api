/**
 * Standard Webhooks signatures (https://www.standardwebhooks.com): the
 * delivery's id, the time it is sent and its body, signed with HMAC-SHA256
 * under the webhook's secret (`whsec_` and the base64 of its bytes). The
 * endpoint checks them with any Standard Webhooks library.
 */

/** How long the secret before a rotation still signs beside the new one. */
export const ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000;

type Secrets = {
  signing_secret: string;
  previous_signing_secret: string | null;
  signing_secret_rotated_at: string | null;
};

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** The keys a webhook's deliveries are signed with: its secret, and the one
 * before it for a day after a rotation. */
export function signingKeys(
  secrets: Secrets,
  now = Date.now(),
): Promise<CryptoKey[]> {
  const rotatedAt = secrets.signing_secret_rotated_at
    ? Date.parse(secrets.signing_secret_rotated_at)
    : NaN;

  const all = [secrets.signing_secret];
  if (
    secrets.previous_signing_secret &&
    now - rotatedAt < ROTATION_OVERLAP_MS
  ) {
    all.push(secrets.previous_signing_secret);
  }

  return Promise.all(
    all.map((secret) =>
      crypto.subtle.importKey(
        "raw",
        fromBase64(secret.replace(/^whsec_/, "")),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      )
    ),
  );
}

/** The webhook-id, webhook-timestamp and webhook-signature headers for one
 * attempt; `body` is the exact text sent. */
export async function signatureHeaders(
  keys: CryptoKey[],
  id: string,
  body: string,
  now = Date.now(),
): Promise<Record<string, string>> {
  const timestamp = Math.floor(now / 1000).toString();
  const message = new TextEncoder().encode(`${id}.${timestamp}.${body}`);

  const signatures = await Promise.all(
    keys.map(async (key) =>
      `v1,${
        toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, message)))
      }`
    ),
  );

  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "),
  };
}
