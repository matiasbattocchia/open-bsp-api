import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  createUnsecureClient,
  isServiceRole,
  mediaTypeOf,
  type MessageRow,
  type Part,
  type WebhookPayload,
} from "../_shared/supabase.ts";
import {
  type ApiError,
  type GenerateContentResponse,
  GoogleGenAI,
} from "@google/genai";
import {
  downloadFromStorage,
  isExternalUri,
  uploadToStorage,
} from "../_shared/media.ts";
import { encodeBase64 } from "jsr:@std/encoding/base64";
import * as log from "../_shared/logger.ts";
import { inBackground } from "../_shared/background.ts";
import { stringify } from "jsr:@std/csv/stringify";
import { Json } from "../_shared/db_types.ts";

type ModalityTokenCount = { modality: string; tokenCount: number };

function calculateCost(
  usage: GenerateContentResponse["usageMetadata"],
  pricing: Record<string, number>,
  quantity: number,
): number {
  if (!usage) return 0;

  const cached = usage.cachedContentTokenCount ?? 0;
  // Google bills thinking as output; the candidates count leaves it out.
  const completion = (usage.candidatesTokenCount ?? 0) +
    (usage.thoughtsTokenCount ?? 0);

  let inputCost = 0;
  const promptDetails = usage.promptTokensDetails as
    | ModalityTokenCount[]
    | undefined;
  const cacheDetails = usage.cacheTokensDetails as
    | ModalityTokenCount[]
    | undefined;

  if (promptDetails?.length) {
    for (const { modality, tokenCount } of promptDetails) {
      const key = modality === "TEXT"
        ? "input"
        : `${modality.toLowerCase()}_input`;
      inputCost += tokenCount * (pricing[key] ?? pricing.input ?? 0);
    }
    // Subtract cached tokens at full rate, add back at per-modality cache rate
    if (cacheDetails?.length) {
      for (const { modality, tokenCount } of cacheDetails) {
        const inputKey = modality === "TEXT"
          ? "input"
          : `${modality.toLowerCase()}_input`;
        const cacheKey = modality === "TEXT"
          ? "cache_read"
          : `${modality.toLowerCase()}_cache_read`;
        inputCost -= tokenCount * (pricing[inputKey] ?? pricing.input ?? 0);
        inputCost += tokenCount *
          (pricing[cacheKey] ?? pricing.cache_read ?? pricing.input ?? 0);
      }
    } else if (cached > 0) {
      inputCost -= cached * (pricing.input ?? 0);
      inputCost += cached * (pricing.cache_read ?? pricing.input ?? 0);
    }
  } else {
    // Fallback: no modality breakdown
    const prompt = usage.promptTokenCount ?? 0;
    inputCost = (prompt - cached) * (pricing.input ?? 0) +
      cached * (pricing.cache_read ?? pricing.input ?? 0);
  }

  return (inputCost + completion * (pricing.output ?? 0)) / quantity;
}

/**
 * Documentation for automatic file annotation handling:
 *
 * The file parts have these fields available for the LLM:
 *
 * - `description`: about 500 characters (0.5KB)
 * - `transcription`: about 2000 characters (2KB)
 *
 * Transcription is the human readable text content of the document.
 *
 * - For CSV is the same as the file content.
 * - For HTML is the text content of the HTML tags.
 *
 * 1. Text-based documents
 *
 *    A. Large (> 1KB)
 *
 *       Only the "head" (first 1KB) of the content is included in the `transcription` for the LLM.
 *       The full file is always available for direct reading if needed.
 *
 *     B. Small (≤ 1KB)
 *
 *        The entire content is included in the `transcription` so the LLM has it at hand.
 *        The full file is also available for direct reading.
 *
 * 2. Enriched documents (PDF)
 *
 *    The same size criteria apply: if small, include the whole content; if large, only the head.
 *    If the document is large, an auxiliary file for the LLM is also generated.
 *
 * Notes:
 *
 * - WhatsApp Cloud API file size limits
 *     Audio: 16MB, Image: 5MB, Video: 16MB, Document: 100MB, Sticker: 100KB static/500KB animated
 * - Gemini limits
 *     PDFs up to 1000 pages
 * - Edge Functions limits
 *     Maximum Duration (Wall clock limit): Free plan: 150s, Paid plans: 400s
 */
const MAX_SMALL_DOCUMENT_SIZE = 2 * 1000; // 2 KB
const INLINE_DATA_SIZE_LIMIT = 19 * 1000 * 1000; // 19MB

/** Why a file goes undescribed; `unreadable` when the model's answer was. */
type Skip = {
  level: "error" | "warn" | "info";
  message: string;
  unreadable?: true;
};

/** What the model finds in a file. */
type Answer = {
  transcription?: string;
  description?: string;
  table?: string[][];
};

/** The model's answer, or why it can't be read: empty, or not a JSON object. */
function readAnswer(text: string | undefined): Answer | Skip {
  if (!text) {
    return {
      level: "error",
      message:
        "No response text received from the preprocessing model. Skipping preprocessing.",
      unreadable: true,
    };
  }

  try {
    const answer = JSON.parse(text);
    if (answer && typeof answer === "object") return answer;
  } catch {
    // not JSON: unreadable, as below
  }

  return {
    level: "error",
    message:
      "Failed to parse the response text from the preprocessing model into a JSON object. Skipping preprocessing.",
    unreadable: true,
  };
}

type FileToAnalyze = Extract<Part, { type: "file" }>;

/**
 * Why a file cannot be analyzed, by its place, type and size; nothing if it
 * can. Only stored files are read: a link is for the service to fetch.
 */
function fileSkip(file: FileToAnalyze): Skip | undefined {
  if (isExternalUri(file.file.uri)) {
    return {
      level: "info",
      message:
        "The file is a link outside our storage. Skipping preprocessing.",
    };
  }

  const mimeType = file.file.mime_type;
  const mediaType = mediaTypeOf(file);

  const imageMimeTypes = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/heic",
    "image/heif",
  ];
  const videoMimeTypes = [
    "video/mp4",
    "video/mpeg",
    "video/mov",
    "video/avi",
    "video/x-flv",
    "video/mpg",
    "video/webm",
    "video/wmv",
    "video/3gpp",
  ];
  const allowedMimeTypes: Record<string, string[]> = {
    audio: [
      "audio/wav",
      "audio/mp3",
      "audio/aiff",
      "audio/aac",
      "audio/ogg",
      "audio/flac",
    ],
    image: imageMimeTypes,
    sticker: imageMimeTypes,
    video: videoMimeTypes,
    document: [
      "application/pdf", // PDF is the only mime type which goes through visual recognition
      // All the other mime types extract text content
      // "text/*"
      "application/json",
      "application/xml",
      "application/javascript",
      "application/sql",
      "application/rtf",
    ],
  };

  const isSupportedMimeType = mimeType.startsWith("text/") ||
    allowedMimeTypes[mediaType]?.includes(mimeType.split(";")[0]); // "audio/ogg; codecs=opus" -> "audio/ogg"

  if (!isSupportedMimeType) {
    return {
      level: "warn",
      message:
        `Unsupported mime type ${mimeType} for media type ${mediaType}. Skipping preprocessing.`,
    };
  }

  // Check if we need to use File API vs inline data. Max payload size is 20MB.
  // Use 19MB limit to leave space for prompt and other request data.
  // We multiply by 1.33 to account for the base64 encoding overhead.
  // An unknown size attempts the inline path.
  const shouldUseFileAPI = (file.file.size ?? 0) * 1.33 >
    INLINE_DATA_SIZE_LIMIT;

  if (shouldUseFileAPI) {
    return {
      level: "warn",
      message:
        "Base64 encoded data size exceeds 19MB limit. File should be uploaded using the Gemini File API but it is not implemented yet.",
    };
  }

  return undefined;
}

type Analysis = {
  client: ReturnType<typeof createUnsecureClient>;
  genai: GoogleGenAI;
  model: string;
  language: string;
  config: { extra_prompt?: string };
  org: { id: string };
  costs: { pricing: Json; quantity: number } | null;
  billable: boolean;
};

/**
 * One file analyzed by the model: its artifacts (a description, a
 * transcription, a table or a long transcription as files), or why there are
 * none. Each call is recorded in the AI credits ledger. Throws on a retryable
 * model error.
 */
async function analyzeFile(
  { client, genai, model, language, config, org, costs, billable }: Analysis,
  part: FileToAnalyze,
): Promise<Part[] | Skip> {
  const mimeType = part.file.mime_type;
  const mediaType = mediaTypeOf(part);

  const file = await downloadFromStorage(client, part.file.uri);
  const base64File = encodeBase64(await file.arrayBuffer());

  let prompt = "";

  switch (mediaType) {
    case "audio":
      prompt =
        `Analyze this audio file. Provide a transcription of the audio content in its original language and a brief description in ${language} of what it contains (voice, music, noises, etc.). If it's voice, include emotion recognition in the description.`;
      break;
    case "video":
      prompt =
        `Analyze this video file. Provide a transcription of any audio content in its original language and a brief description in ${language} of what the video shows.`;
      break;
    case "image":
      prompt =
        `Analyze this image. If it contains text, extract it as transcription in its original language using markdown format if possible. Provide a brief description in ${language} of the image content, or if it's a document, specify the document type (invoice, receipt, etc.) and include relevant information (dates, amounts, etc.).`;
      break;
    case "document":
      if (mimeType === "text/csv") {
        prompt =
          `Analyze this CSV document. Do not transcribe! Do not extract the data as a table either! Provide a brief description in ${language} of the data (column names, row samples, etc.).`;
      } else if (mimeType === "application/pdf") {
        prompt =
          `Analyze this PDF document. Extract the text content as transcription in its original language using markdown format if possible. If the content includes a table, do not transcribe the table. Instead, provide the table as an array of arrays; the first row should contain the column names (if the header is multi-row, flatten it and pick sensible column names). Do not treat key-value data as a table (avoid single-row tables). Provide a brief description in ${language} of the document, specify the document type (invoice, receipt, etc.) and include relevant information (dates, amounts, etc.).`;
      } else {
        prompt =
          `Analyze this text document. Do not transcribe! If the content includes a table, provide the table as an array of arrays; the first row should contain the column names (if the header is multi-row, flatten it and pick sensible column names). Do not treat key-value data as a table (avoid single-row tables). Provide a brief description in ${language} of the document, specify the document type (invoice, receipt, etc.) and include relevant information (dates, amounts, etc.).`;
      }
      break;
    default:
      prompt =
        `Analyze this file and provide a transcription of any text content in its original language and a brief description in ${language} of what it contains.`;
  }

  if (config?.extra_prompt) {
    prompt += `\n\n${config.extra_prompt}`;
  }

  const responseSchema = {
    type: "object",
    properties: {
      transcription: {
        type: "string",
      },
      description: {
        type: "string",
      },
      table: {
        type: "array",
        items: {
          type: "array",
          items: {
            type: "string",
          },
        },
      },
    },
  };

  const contents: Array<
    | {
      text: string;
    }
    | {
      inlineData: { mimeType: string; data: string };
    }
  > = [
    {
      inlineData: {
        mimeType: mimeType,
        data: base64File,
      },
    },
  ];

  if (mediaType === "image") {
    // Documentation recommends to put the prompt at the end for images
    contents.push({ text: prompt });
  } else {
    contents.unshift({ text: prompt });
  }

  const ask = async (): Promise<Answer | Skip> => {
    let response: GenerateContentResponse;

    try {
      response = await genai.models.generateContent({
        model,
        contents: contents,
        config: {
          responseMimeType: "application/json",
          responseSchema: responseSchema,
        },
      });
    } catch (error) {
      // https://ai.google.dev/gemini-api/docs/troubleshooting
      const status = (error as ApiError).status;
      const text = String(error);

      // The key out of funds, its quota used up (429 is otherwise rate
      // limiting, retried below) or its prepaid credits gone (402): no retry
      // helps. The organization's own key is theirs to top up, a warning; ours
      // is an error.
      const outOfFunds = status === 402 ||
        (status === 429 &&
          (text.includes("quota") || text.includes("RESOURCE_EXHAUSTED")));

      if (outOfFunds) {
        return {
          level: billable ? "error" : "warn",
          message: `Gemini API ${
            status === 402 ? "credits depleted" : "quota exhausted"
          } for ${model} on ${
            billable ? "the platform key" : `organization ${org.id}'s own key`
          }. Skipping preprocessing.`,
        };
      }

      // 500, 503: transient server errors worth retrying
      if ([429, 500, 503].includes(status)) {
        log.error("Retryable Gemini API error in preprocessing", error);
        throw error;
      }

      return {
        level: "error",
        message:
          `Gemini API error in preprocessing. Skipping preprocessing. ${error}`,
      };
    }

    // Record AI usage in the ledger
    if (response.usageMetadata) {
      let cost = 0;

      if (costs) {
        cost = calculateCost(
          response.usageMetadata,
          costs.pricing as Record<string, number>,
          costs.quantity,
        );
      }

      await client
        .schema("billing")
        .from("ledger")
        .insert({
          organization_id: org.id,
          product_id: "ai_credits",
          type: "consumption",
          quantity: -cost,
          provider: "google",
          model,
          billable,
          metadata: response.usageMetadata as Json,
        })
        .throwOnError();
    }

    return readAnswer(response.text);
  };

  let result = await ask();

  // An empty or malformed answer is chance: the same question again usually
  // gets a good one.
  if ("unreadable" in result) result = await ask();

  if ("level" in result) return result;

  const artifacts: Part[] = [];

  if (result.description) {
    artifacts.push({
      type: "text",
      kind: "description",
      text: result.description,
    });
  }

  // PDF transcription exceeding 2KB
  if (
    mimeType === "application/pdf" &&
    result.transcription &&
    result.transcription.length > MAX_SMALL_DOCUMENT_SIZE
  ) {
    // Store enriched documents (PDF) transcription as llm.txt
    const name = [part.file.name, "llm.txt"].join(".");

    const file = new Blob([result.transcription], {
      type: "text/markdown",
    });

    const uri = await uploadToStorage(client, org.id, "artifacts", file);

    artifacts.push({
      type: "file",
      kind: "document",
      file: { mime_type: file.type, uri, name, size: file.size },
    });

    result.transcription = undefined;
  }

  if (
    result.transcription &&
    // Do not store the transcription for text documents safeguard
    (mediaType !== "document" || mimeType === "application/pdf")
  ) {
    artifacts.push({
      type: "text",
      kind: "transcription",
      text: result.transcription,
    });
  }

  // Do not create a CSV from a CSV safeguard
  if (result.table?.length && mimeType !== "text/csv") {
    const csv = stringify(result.table);

    const name = [part.file.name, "csv"].join(".");

    const file = new Blob([csv], {
      type: "text/csv",
    });

    const uri = await uploadToStorage(client, org.id, "artifacts", file);

    artifacts.push({
      type: "file",
      kind: "document",
      file: { mime_type: file.type, uri, name, size: file.size },
    });
  }

  return artifacts;
}

/** Describes a message's files on its row. */
async function preprocess(incoming: MessageRow): Promise<void> {
  const client = createUnsecureClient();

  const logAndUpdate = async (
    logLevel: "error" | "warn" | "info",
    logMessage: string,
  ) => {
    log[logLevel](logMessage);

    await client
      .from("messages")
      .update({ status: { preprocessed: new Date().toISOString() } })
      .eq("id", incoming.id)
      .throwOnError();
  };

  const { data: conv } = await client
    .from("conversations")
    .select(`*, organizations (*, decrypted_vault)`)
    .eq("id", incoming.conversation_id)
    .single()
    .throwOnError();

  const org = conv.organizations;

  if (!conv.extra) {
    conv.extra = {};
  }

  if (!org.extra) {
    org.extra = {};
  }

  const config = org.extra.media_preprocessing || {};

  if (config.mode !== "active") {
    return logAndUpdate(
      "info",
      "Media preprocessing mode is not active. Skipping preprocessing.",
    );
  }

  const model = config.model || "gemini-3.8-flash";

  const language = config.language || "English";

  // The organization's own key, kept in its vault.
  const ownKey = org.decrypted_vault?.media_preprocessing?.api_key;

  const apiKey = ownKey || Deno.env.get("GOOGLE_API_KEY");

  if (!apiKey) {
    return logAndUpdate(
      "warn",
      "GOOGLE_API_KEY not set. Skipping preprocessing.",
    );
  }

  const genai = new GoogleGenAI({
    apiKey,
  });

  const { content } = incoming;

  // The files to analyze: the message's own, or each one in its bundle.
  const files: FileToAnalyze[] = content.type === "file"
    ? [content as FileToAnalyze]
    : content.type === "parts"
    ? (content.parts as { type: string }[]).filter((
      part,
    ): part is FileToAnalyze => part.type === "file")
    : [];

  if (!files.length) {
    return logAndUpdate(
      "error",
      "Incoming message has no file. Skipping preprocessing.",
    );
  }

  const supported = files.filter((file) => {
    const skip = fileSkip(file);
    if (skip && content.type === "parts") log[skip.level](skip.message);
    return !skip;
  });

  if (!supported.length) {
    const skip = fileSkip(files[0])!;
    return content.type === "file"
      ? logAndUpdate(skip.level, skip.message)
      : logAndUpdate(
        "info",
        "No file in the bundle can be preprocessed. Skipping preprocessing.",
      );
  }

  // Check AI credits balance before touching storage (only when using our API key)
  const billable = !ownKey;

  // Fetch cost pricing before the LLM call
  const { data: row } = await client
    .schema("billing")
    .from("costs")
    .select("pricing, quantity")
    .eq("provider", "google")
    .eq("product", model)
    .lte("effective_at", new Date().toISOString())
    .order("effective_at", { ascending: false })
    .limit(1)
    .maybeSingle()
    .throwOnError();
  // A row with no price withdraws the model from its date on.
  const costs = row?.pricing ? row : null;

  if (billable) {
    if (!costs) {
      return logAndUpdate(
        "warn",
        `No pricing found for google/${model}`,
      );
    }

    const { error } = await client
      .schema("billing")
      .rpc("check_limit", {
        _organization_id: org.id,
        _product_id: "ai_credits",
        _amount: 0,
      });

    if (error) {
      return logAndUpdate(
        "warn",
        `AI credits check failed: ${error.message}`,
      );
    }
  }

  await client
    .from("messages")
    .update({ status: { preprocessing: new Date().toISOString() } })
    .eq("id", incoming.id)
    .throwOnError();

  const analysis: Analysis = {
    client,
    genai,
    model,
    language,
    config,
    org,
    costs,
    billable,
  };

  if (content.type === "file") {
    const result = await analyzeFile(analysis, supported[0]);

    if (!Array.isArray(result)) {
      return logAndUpdate(result.level, result.message);
    }

    // Content and status merge, so the patch carries only what preprocessing
    // adds: the row may have moved on since this snapshot (a dispatcher's
    // `pending: null`, a delivery status), and restating it would undo that.
    await client
      .from("messages")
      .update({
        content: { artifacts: result } as Partial<typeof content>,
        status: { preprocessed: new Date().toISOString() },
      })
      .eq("id", incoming.id)
      .throwOnError();

    return;
  }

  // A bundle: each file analyzed on its own, in parallel, its artifacts on
  // its part. The parts are written back whole (content merges by key).
  const results = new Map(
    await Promise.all(
      supported.map(async (file) =>
        [file, await analyzeFile(analysis, file)] as const
      ),
    ),
  );

  const parts = content.type === "parts"
    ? content.parts.map((part) => {
      const result = results.get(part as FileToAnalyze);
      if (!result) return part;
      if (!Array.isArray(result)) {
        log[result.level](result.message);
        return part;
      }
      return result.length
        ? { ...part, artifacts: [...(part.artifacts ?? []), ...result] }
        : part;
    })
    : [];

  await client
    .from("messages")
    .update({
      content: { parts } as Partial<typeof content>,
      status: { preprocessed: new Date().toISOString() },
    })
    .eq("id", incoming.id)
    .throwOnError();
}

Deno.serve(async (req) => {
  if (!isServiceRole(req.headers.get("Authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }

  const incoming = ((await req.json()) as WebhookPayload<MessageRow>).record!;

  // Answered at once, as agent-client is: pg_net's next requests wait for the
  // slowest of these.
  const work = preprocess(incoming);

  if (
    inBackground(
      work.catch((error) =>
        log.error("Could not preprocess the message", {
          message_id: incoming.id,
          error: error instanceof Error ? error.stack : error,
        })
      ),
    )
  ) {
    return new Response(null, { status: 202 });
  }

  await work;
  return new Response();
});
