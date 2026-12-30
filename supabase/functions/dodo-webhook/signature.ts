import { timingSafeEqual } from "../_shared/crypto.ts";
import {
  signatureHeaders,
  signingKeys,
} from "../webhook-deliverer/signature.ts";

/** How old a delivery's signature may be. */
const SIGNATURE_AGE_MS = 5 * 60 * 1000;

/**
 * Whether a webhook's delivery was signed, lately, with this secret: Standard
 * Webhooks, as OpenBSP signs its own. More than one signature comes while the
 * secret is being rotated.
 */
export async function isSigned(
  secret: string | undefined,
  headers: Headers,
  body: string,
  now = Date.now(),
): Promise<boolean> {
  const id = headers.get("webhook-id");
  const signatures = headers.get("webhook-signature");
  const sentAt = Number(headers.get("webhook-timestamp") ?? NaN) * 1000;

  if (!secret || !id || !signatures) return false;
  if (!(Math.abs(now - sentAt) < SIGNATURE_AGE_MS)) return false;

  const keys = await signingKeys({
    signing_secret: secret,
    previous_signing_secret: null,
    signing_secret_rotated_at: null,
  });
  const expected = await signatureHeaders(keys, id, body, sentAt);

  return signatures.split(" ").some((signature) =>
    timingSafeEqual(signature, expected["webhook-signature"])
  );
}
