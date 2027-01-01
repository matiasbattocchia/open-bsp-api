import type {
  DataPart,
  LocalMCPToolConfig,
  LocalToolInfo,
  Part,
  TextPart,
  ToolInfo,
} from "../../_shared/supabase.ts";
import {
  base64ToBlob,
  fetchMedia,
  uploadToStorage,
} from "../../_shared/media.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
// Import map is bad at resolving entry points, so we need to use the full path.
import { Client } from "npm:@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "npm:@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "npm:@modelcontextprotocol/sdk/client/sse.js";
import type {
  CallToolRequest,
  CallToolResult,
  ContentBlock,
  ListToolsResult,
  Tool,
} from "npm:@modelcontextprotocol/sdk/types.js";
import type { Json } from "../../_shared/db_types.ts";
import { contextHeaders, type RequestContext } from "../protocols/base.ts";

export type MCPServer = {
  label: string;
  client: Client;
  tools: Tool[];
};

/**
 * A server that only speaks the deprecated HTTP+SSE transport — Baserow's
 * `/mcp/<token>/sse` is one — serves no POST route at the connection URL, so
 * the Streamable HTTP handshake dies on a 404/405 before a word of MCP is
 * spoken. That is the spec's signal to retry the connection as SSE.
 *
 * 401 and 403 are excluded: there the server did route the POST and answered
 * about credentials, so a second attempt would only bury the real error.
 */
function speaksLegacySSE(error: unknown): boolean {
  return error instanceof StreamableHTTPError &&
    error.code !== undefined &&
    error.code >= 400 && error.code < 500 &&
    error.code !== 401 && error.code !== 403;
}

export async function initMCP(
  tool: LocalMCPToolConfig,
  context?: RequestContext,
): Promise<MCPServer> {
  const headers = {
    ...(context && contextHeaders(context)),
    ...tool.config.headers,
  };

  // When running locally, the Edge Runtime executes in a containerized environment isolated from the host.
  // 'localhost' refers to the container itself, not the host machine where the Supabase stack is running.
  // We replace it with the internal API gateway URL to access sibling services (like Kong).
  tool.config.url = tool.config.url.replace(
    "http://localhost:54321",
    "http://api.supabase.internal:8000",
  );

  const url = new URL(tool.config.url);

  const transportOptions = {
    ...(Object.keys(headers).length > 0 && {
      requestInit: { headers },
    }),
  };

  const newClient = () => new Client({ name: tool.label, version: "1.0" });

  let client = newClient();

  try {
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          url,
          transportOptions,
        ),
      );
    } catch (error) {
      if (!speaksLegacySSE(error)) throw error;

      // The client closes itself when initialize fails, so the fallback needs
      // a fresh one. SSE opens with GET and learns where to POST from the
      // server's `endpoint` event.
      client = newClient();

      await client.connect(new SSEClientTransport(url, transportOptions));
    }

    const toolsResult: ListToolsResult = await client.listTools();

    let tools = toolsResult.tools;

    if (
      tool.config.allowed_tools &&
      tool.config.allowed_tools.length > 0
    ) {
      tools = tools.filter((t) => tool.config.allowed_tools!.includes(t.name));
    }

    return {
      label: tool.label,
      client,
      tools,
    };
  } catch (error) {
    throw new Error(
      `MCP client ${tool.label} - ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** What a tool gives back, as the agent reads it. */
type ToolResult = TextPart | DataPart;

/** The file a resource's URI names, if it does: file:///ledger.pdf. */
function fileName(uri: string): string | undefined {
  const name = uri.split(/[?#]/)[0].split("/").at(-1)!;

  if (!/\.\w+$/.test(name)) return;

  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * A file a tool returned, given to the agent as the SQL tools give theirs: it
 * is stored, and `file_uri` is the link the agent may send it with. A file of
 * `text` comes with what it says, for the agent to read.
 */
async function storedFile(
  file: Blob,
  kind: "image" | "audio" | "document",
  { organization }: RequestContext,
  client: SupabaseClient,
  { name, text }: { name?: string; text?: string } = {},
): Promise<DataPart> {
  const uri = await uploadToStorage(
    client,
    organization.id,
    "artifacts",
    file,
    name,
  );
  const named = { mime_type: file.type, ...(name && { name }) };

  return {
    type: "data",
    kind: "data",
    data: { file_uri: uri, ...named, ...(text && { text }) },
    artifacts: [{
      type: "file",
      kind,
      file: { uri, size: file.size, ...named },
    }],
  };
}

async function fromMCP(
  part: ContentBlock,
  context: RequestContext,
  client: SupabaseClient,
): Promise<ToolResult> {
  switch (part.type) {
    case "text": {
      try {
        const data = JSON.parse(part.text);

        if (typeof data === "object" && data !== null) {
          return {
            type: "data",
            kind: "data",
            data,
          };
        }
      } catch {
        // Not JSON, fall through to text
      }

      return {
        type: "text",
        kind: "text",
        text: part.text,
      };
    }
    case "image":
    case "audio":
      return await storedFile(
        base64ToBlob(part.data, part.mimeType),
        part.type,
        context,
        client,
      );
    case "resource": {
      const { resource } = part;
      const name = fileName(resource.uri);

      if ("text" in resource) {
        const text = resource.text as string;

        return await storedFile(
          new Blob([text], { type: resource.mimeType || "text/plain" }),
          "document",
          context,
          client,
          { name, text },
        );
      }

      if ("blob" in resource) {
        return await storedFile(
          base64ToBlob(resource.blob as string, resource.mimeType),
          "document",
          context,
          client,
          { name },
        );
      }
      throw new Error("Invalid resource type");
    }
    case "resource_link":
      return await storedFile(
        await fetchMedia(part.uri),
        "document",
        context,
        client,
        { name: part.name },
      );
  }
}

/**
 * All a call returned as its one result: a provider takes a second one for the
 * same call as an error.
 */
function oneResult(results: ToolResult[]): ToolResult {
  if (results.length === 1) return results[0];

  const artifacts = results.flatMap((result) => result.artifacts ?? []);

  return {
    type: "data",
    kind: "data",
    data: {
      content: results.map((result) =>
        result.type === "text" ? result.text : result.data
      ),
    },
    ...(artifacts.length && { artifacts }),
  };
}

export async function callTool(
  mcp: MCPServer,
  part: Part & ToolInfo,
  context: RequestContext,
  client: SupabaseClient,
): Promise<ToolResult & ToolInfo> {
  if (
    !part.tool ||
    part.tool.provider !== "local" ||
    part.tool.type !== "mcp" ||
    part.type !== "data"
  ) {
    throw new Error("Invalid tool info or data");
  }

  const tool = part.tool as LocalToolInfo;

  // Check if the tool is in the list of allowed tools for this server
  // This list is already filtered by initMCP if allowed_tools is set
  // but the LLM can still request a tool that is not in the list
  const toolExists = mcp.tools.some((t) => t.name === tool.name);

  if (!toolExists) {
    throw new Error(`Tool ${tool.name} is not available or not allowed.`);
  }

  const result = (await mcp.client.callTool(
    {
      name: tool.name,
      arguments: part.data,
    } as CallToolRequest["params"],
  )) as CallToolResult;

  const given: ToolResult = result.structuredContent
    ? {
      type: "data",
      kind: "data",
      data: result.structuredContent as Json,
    }
    : oneResult(
      await Promise.all(
        result.content.map((part) => fromMCP(part, context, client)),
      ),
    );

  return {
    ...given,
    tool: {
      ...part.tool,
      event: "result",
      is_error: result.isError,
    },
  };
}
