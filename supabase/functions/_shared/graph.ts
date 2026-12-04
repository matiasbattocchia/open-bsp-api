/** Meta's Graph API error envelope, as Instagram and WhatsApp answer it. */
type GraphRefusal = {
  error?: { message?: string; code?: number; error_subcode?: number };
};

/**
 * What Graph said when it refused, for an error's message: its message and
 * code, as "Error validating access token: … (code 190, subcode 460)".
 * Undefined when the answer is not Graph's error envelope.
 */
export function graphReason(body: unknown): string | undefined {
  const error = (body as GraphRefusal | null)?.error;
  if (!error?.message) return undefined;

  const { message, code, error_subcode } = error;
  // Some of Graph's messages already lead with it: "(#100) Tried accessing…".
  const codes = code === undefined || message.includes(`(#${code})`)
    ? []
    : [`code ${code}`];
  if (error_subcode !== undefined) codes.push(`subcode ${error_subcode}`);

  return codes.length ? `${message} (${codes.join(", ")})` : message;
}
