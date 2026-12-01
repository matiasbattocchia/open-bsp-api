/**
 * Fetch tool
 *
 * {
 *   "provider": "local",
 *   "type": "fetch",
 *   "client_label": "my_client",
 *   "headers": {
 *     "Authorization": "Bearer 1234567890",
 *     "X-Organization-Address": "$context.conversation.organization_address"
 *   }
 * }
 *
 * This tool inherits from the base Fetch tool. It makes tools based on HTTP requests.
 *
 * {
 *   "client_label": "my_client",
 *   "name": "create_user",
 *   "description": "Create a user",
 *   "input": {
 *     "type": "object",
 *     "properties": {
 *       "organization_id": { "type": "string" },
 *       "user_name": { "type": "string" }
 *     },
 *     "required": ["organization_id", "user_name"]
 *   },
 *   "request": {
 *     "url": "https://api.example.com/organizations/$input.organization_id/users",
 *     "method": "POST",
 *     "headers": {
 *       "Authorization": "Bearer 1234567890",
 *       "X-Contact-Address": "$context.conversation.contact_address"
 *     },
 *     "body": {
 *       "name": "$input.user_name"
 *     }
 *   }
 * }
 */

import * as z from "zod";
import ky from "ky";
import { contextHeaders, type RequestContext } from "../protocols/base.ts";
import type { LocalHTTPToolConfig } from "../../_shared/supabase.ts";
import type { ToolDefinition } from "./base.ts";

export const RequestToolInputSchema = z.object({
  url: z.string().describe("The request URL"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  headers: z.record(z.string(), z.string()).optional(),
  body: z
    .looseObject({})
    .optional()
    .describe("JSON payload. If present, the correct header will be set."),
});

export const RequestToolOutputSchema = z.union([
  z.object({
    status: z.number(),
    isError: z.literal(true),
    message: z.string(),
  }),
  z.object({
    status: z.number(),
    isError: z.literal(false),
    body: z.looseObject({}),
  }),
]);

/**
 * Whether the configured URL admits the URL: "https://host/path/*" admits that
 * origin at that path or below it, any other value that URL alone. Both are
 * parsed, so another host that spells the same start
 * ("https://host.attacker.com", "https://host@attacker.com"), a sibling path
 * ("https://host/path-admin") or a climb out of it ("https://host/path/../x")
 * does not pass.
 */
function admits(pattern: string, url: URL): boolean {
  try {
    if (!pattern.endsWith("/*")) return url.href === new URL(pattern).href;

    const base = new URL(pattern.slice(0, -1));
    return url.origin === base.origin &&
      (url.pathname.startsWith(base.pathname) ||
        url.pathname === base.pathname.slice(0, -1));
  } catch {
    return false;
  }
}

export async function requestToolImplementation(
  input: z.infer<typeof RequestToolInputSchema>,
  config: LocalHTTPToolConfig["config"],
  context: RequestContext,
): Promise<z.infer<typeof RequestToolOutputSchema>> {
  // TODO: $context.conversation.contact_address value-like replacement

  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return {
      status: 400,
      isError: true,
      message: `Invalid URL ${input.url}`,
    };
  }

  // Security check: URL restriction. The request goes to the URL checked.
  if (config.url && !admits(config.url, url)) {
    return {
      status: 403,
      isError: true,
      message: config.url.endsWith("/*")
        ? `URL not allowed. Must be under ${config.url.slice(0, -1)}`
        : `URL not allowed. Must match ${config.url}`,
    };
  }

  // Security check: Method restriction
  if (config.methods && config.methods.length > 0) {
    if (!config.methods.includes(input.method)) {
      return {
        status: 403,
        isError: true,
        message: `Method ${input.method} not allowed. Allowed: ${
          config.methods.join(", ")
        }`,
      };
    }
  }

  const response = await ky(url, {
    method: input.method,
    headers: {
      ...contextHeaders(context),
      ...input.headers,
      ...config.headers,
    },
    json: input.body,
  });

  if (!response.ok) {
    return {
      status: response.status,
      isError: true,
      message: await response.text(),
    };
  }

  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { text };
  }

  return {
    status: response.status,
    isError: false,
    body,
  };
}

export const RequestTool: ToolDefinition<
  typeof RequestToolInputSchema,
  typeof RequestToolOutputSchema,
  LocalHTTPToolConfig["config"]
> = {
  provider: "local",
  type: "http",
  name: "request",
  description: "HTTP client. Works with JSON payloads only.",
  inputSchema: z.toJSONSchema(RequestToolInputSchema),
  outputSchema: z.toJSONSchema(RequestToolOutputSchema),
  implementation: requestToolImplementation,
};

export const HTTPTools = [RequestTool];
