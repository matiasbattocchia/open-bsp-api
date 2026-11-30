import type { Part, Parts, ReferralInfo } from "../../_shared/supabase.ts";
import { inspect } from "node:util";

/**
 * Recursively serializes Parts (including artifacts) as XML.
 * This provides a text representation of structured data and files
 * that can be sent to LLM APIs that don't natively support complex structures.
 *
 * Note: We assume artifacts are only present in file parts, not in text or data parts.
 * A bundle (`parts`) is its parts in order, each with its own artifacts.
 */
export function serializePartAsXML(
  part: (Part | Parts) & Partial<ReferralInfo>,
): string {
  const lines: string[] = [];

  if (part.referral) {
    lines.push(`<referral>`);
    if (part.referral.headline) {
      lines.push(`<headline>${part.referral.headline}</headline>`);
    }
    if (part.referral.body) {
      lines.push(`<body>${part.referral.body}</body>`);
    }
    if (part.referral.welcome_message?.text) {
      lines.push(
        `<welcome_message>${part.referral.welcome_message.text}</welcome_message>`,
      );
    }
    lines.push(`</referral>`);
  }

  switch (part.type) {
    case "text": {
      if (part.kind === "text") {
        if (lines.length) {
          lines.push(part.text);
          break;
        }
        return part.text;
      }

      lines.push(`<${part.kind}>`, part.text, `</${part.kind}>`);

      break;
    }

    case "data": {
      if (part.text) {
        lines.push(`<${part.kind}>`, part.text, `</${part.kind}>`);
      } else {
        lines.push(
          `<${part.kind}>`,
          inspect(part.data, {
            compact: false,
            depth: Infinity,
            colors: false,
          }),
          `</${part.kind}>`,
        );
      }

      break;
    }

    case "file": {
      lines.push(`<${part.kind}>`);

      lines.push(`<uri>`, part.file.uri, `</uri>`);

      if (part.file.name) {
        lines.push(`<filename>`, part.file.name, `</filename>`);
      }

      if (part.kind === "document") {
        lines.push(`<mime_type>`, part.file.mime_type, `</mime_type>`);
      }

      if (part.text) {
        lines.push(`<caption>`, part.text, `</caption>`);
      }

      // A post's link, and whether the file is only its cover.
      if (part.data?.url) {
        lines.push(`<post_url>`, part.data.url, `</post_url>`);
      }
      if (part.data?.cover) lines.push(`<cover/>`);

      lines.push(`</${part.kind}>`);

      break;
    }

    case "parts": {
      for (const inner of part.parts) {
        lines.push(serializePartAsXML(inner));
      }

      break;
    }
  }

  if (part.artifacts?.length) {
    lines.push(`<artifacts>`);
    for (const artifact of part.artifacts) {
      lines.push(serializePartAsXML(artifact));
    }
    lines.push(`</artifacts>`);
  }

  return lines.join("\n");
}
