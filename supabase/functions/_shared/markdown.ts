import * as log from "./logger.ts";

// Conversions between common Markdown (what the DB, UI, and agents speak)
// and the wire flavors: WhatsApp formatting, Slack mrkdwn and Telegram's
// entities. The first two share the same emphasis conventions (*bold*,
// _italic_, ~strike~, backtick code), so the Slack converters delegate to the
// WhatsApp ones and add what differs: HTML-entity escaping and <url|text>
// links. Entities say of a text beside it, so nothing in it is a mark; its
// bridge reads our Markdown as it is, so they are converted inbound only.
//
// A marker only counts as formatting when it would actually render: it must
// hug non-space text on the inside, be bounded by non-alphanumerics on the
// outside, and open/close on the same line — WhatsApp's own rendering
// rules, and close enough to CommonMark's for the intersection we convert.
// Anything else is literal text (filenames like a_b.pdf, arithmetic like
// 2*3 or 2 * 3) and must survive untouched: these conversions are lossy and
// destructive if they misfire, because the converted text is what gets
// stored/sent.
//
// WhatsApp `_italic_` is intentionally NOT converted: word-bounded
// `_italic_` already renders as italic in common Markdown, and intraword
// underscores (snake_case) are literal on both sides.

const BOLD_SENTINEL = "\u0002";

/** Applies fn outside code spans: code blocks (```...```) and inline
 * (`...`) pass through untouched. */
function outsideCode(text: string, fn: (part: string) => string): string {
  return text
    .split(/(`{3}[\s\S]*?`{3})/)
    .map((part) => {
      if (part.startsWith("```")) return part;
      return part
        .split(/(`[^`\n]+`)/)
        .map((subPart) => (subPart.startsWith("`") ? subPart : fn(subPart)))
        .join("");
    })
    .join("");
}

/** Replaces single-char emphasis markers with the given open/close pair,
 * enforcing the rendering rules above. */
function convertMarker(
  text: string,
  marker: "*" | "~",
  open: string,
  close: string,
): string {
  // Outside a character class * must be escaped; ~ must NOT be (strict
  // unicode mode rejects unnecessary escapes). Neither needs escaping
  // inside a class.
  const m = marker === "*" ? "\\*" : "~";
  // (boundary) marker (non-space ... non-space, same line, no marker) marker (boundary)
  const re = new RegExp(
    `(^|[^\\p{L}\\p{N}${marker}])${m}([^\\s${marker}](?:[^${marker}\\n]*?[^\\s${marker}])?)${m}(?=$|[^\\p{L}\\p{N}${marker}])`,
    "gmu",
  );

  // The leading boundary is consumed by the match, which would make the
  // scanner skip an immediately following marker ("*a* *b*"); run until
  // fixpoint (bounded — each pass strictly consumes markers).
  let previous;
  do {
    previous = text;
    text = text.replace(re, (_, pre, inner) => `${pre}${open}${inner}${close}`);
  } while (text !== previous);

  return text;
}

/** Common Markdown → WhatsApp flavor (outbound). */
export function markdownToWhatsApp(text: string): string {
  try {
    return outsideCode(text, (part) => {
      let processed = part;

      // Headers: # Title -> *Title* (via the sentinel so the italic pass
      // below doesn't re-match the stars)
      processed = processed.replace(
        /^#+\s+(.*)$/gm,
        `${BOLD_SENTINEL}$1${BOLD_SENTINEL}`,
      );

      // Bold: **text** / __text__ -> *text*, via a sentinel so the italic
      // pass below doesn't re-match the stars.
      processed = processed.replace(
        /\*\*(?![\s*])(.+?)(?<![\s*])\*\*/g,
        `${BOLD_SENTINEL}$1${BOLD_SENTINEL}`,
      );
      processed = processed.replace(
        /__(?![\s_])(.+?)(?<![\s_])__/g,
        `${BOLD_SENTINEL}$1${BOLD_SENTINEL}`,
      );

      // Italic: *text* -> _text_ (markdown _text_ is already valid in WA)
      processed = convertMarker(processed, "*", "_", "_");

      // Strikethrough: ~~text~~ -> ~text~
      processed = processed.replace(
        /~~(?![\s~])(.+?)(?<![\s~])~~/g,
        "~$1~",
      );

      // deno-lint-ignore no-control-regex
      return processed.replace(/\u0002/g, "*");
    });
  } catch (error) {
    log.error("Error converting Markdown to WhatsApp", error);
    return text;
  }
}

/** WhatsApp flavor → common Markdown (inbound). */
export function whatsappToMarkdown(text: string): string {
  try {
    return outsideCode(text, (part) => {
      let processed = part;

      // Bold: *text* -> **text**
      processed = convertMarker(processed, "*", "**", "**");

      // Strikethrough: ~text~ -> ~~text~~
      processed = convertMarker(processed, "~", "~~", "~~");

      return processed;
    });
  } catch (error) {
    log.error("Error converting WhatsApp to Markdown", error);
    return text;
  }
}

/** What a stretch of a text is, beside the text: Telegram's formatting. Offsets
 * count UTF-16 units, a JavaScript string's own index. */
export type TextEntity = {
  type: string;
  offset: number;
  length: number;
  url?: string; // a link's
  language?: string; // a code block's
};

type Span = Omit<TextEntity, "offset" | "length"> & {
  start: number;
  end: number;
};

const ENTITY_MARKS: Record<string, string> = {
  bold: "**",
  italic: "_",
  strike: "~~",
  code: "`",
};

/** A span without the blanks at its edges, which stay outside its marks. */
function trimmed(text: string, span: Span): Span {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return { ...span, start, end };
}

/** The spans in one order, the outer first: each as long as they start together,
 * and code inside whatever spans the same. */
const outerFirst = (a: Span, b: Span) =>
  a.start - b.start || b.end - a.end ||
  Number(a.type === "code") - Number(b.type === "code");

/** The spans of one kind that touch, as one: side by side, their marks would be
 * read together. */
function joined(spans: Span[]): Span[] {
  const whole: Span[] = [];

  for (const span of spans.toSorted(outerFirst)) {
    const before = whole.find((one) =>
      one.type === span.type && one.url === span.url && span.start <= one.end
    );
    if (before) before.end = Math.max(before.end, span.end);
    else whole.push({ ...span });
  }
  return whole;
}

/** The spans one inside another. One that starts inside another and ends after
 * it is cut at its end, and code keeps nothing inside. */
function nested(text: string, spans: Span[]): Span[] {
  const queue = spans.toSorted(outerFirst);
  const placed: Span[] = [];
  const open: Span[] = [];

  while (queue.length) {
    const span = queue.shift()!;
    while (open.length && open.at(-1)!.end <= span.start) open.pop();
    const outer = open.at(-1);

    if (outer && outer.end < span.end) {
      const parts = [
        { ...span, end: outer.end },
        { ...span, start: outer.end },
      ].map((part) => trimmed(text, part));
      queue.push(...parts.filter((part) => part.end > part.start));
      queue.sort(outerFirst);
    } else if (outer?.type !== "code") {
      open.push(span);
      placed.push(span);
    }
  }
  return placed;
}

/** The marks a span is written between, none when they would not render, or
 * would be read as something else. */
function marksOf(text: string, span: Span): [string, string] | undefined {
  const inside = text.slice(span.start, span.end);

  if (span.type === "link") {
    if (!span.url || inside === span.url) return;
    const url = span.url.replace(
      /[\s()]/g,
      (char) => ({ "(": "%28", ")": "%29" })[char] ?? encodeURIComponent(char),
    );
    return /[[\]]/.test(inside) ? ["", ` (${url})`] : ["[", `](${url})`];
  }

  const mark = ENTITY_MARKS[span.type];
  if (inside.includes(mark) && mark !== "_") return;
  if (span.type === "code") return [mark, mark];

  // What is around: a mark between a letter and a sign belongs to neither.
  const before = text.slice(Math.max(0, span.start - 2), span.start);
  const after = text.slice(span.end, span.end + 2);
  const opens = !/^[\p{P}\p{S}]/u.test(inside) ||
    !/[\p{L}\p{N}]$/u.test(before);
  const closes = !/[\p{P}\p{S}]$/u.test(inside) ||
    !/^[\p{L}\p{N}]/u.test(after);
  const isWord = !/[\p{L}\p{N}_]$/u.test(before) &&
    !/^[\p{L}\p{N}_]/u.test(after);

  return opens && closes && (mark !== "_" || isWord) ? [mark, mark] : undefined;
}

/** A stretch of one line with its spans' marks. */
function markedLine(text: string, from: number, to: number, spans: Span[]) {
  const marks = new Map<number, { closes: string; opens: string }>();
  const at = (index: number) => {
    const found = marks.get(index) ?? { closes: "", opens: "" };
    marks.set(index, found);
    return found;
  };

  const inLine = spans
    .map((span) =>
      trimmed(text, {
        ...span,
        start: Math.max(span.start, from),
        end: Math.min(span.end, to),
      })
    )
    .filter((span) => span.end > span.start);

  for (const span of nested(text, inLine)) {
    const [open, close] = marksOf(text, span) ?? ["", ""];
    at(span.start).opens += open;
    at(span.end).closes = close + at(span.end).closes;
  }

  let line = "";
  let done = from;
  for (const index of [...marks.keys()].sort((a, b) => a - b)) {
    const { closes, opens } = marks.get(index)!;
    line += text.slice(done, index) + closes + opens;
    done = index;
  }
  return line + text.slice(done, to);
}

/**
 * A text and its entities → common Markdown (inbound, Telegram). Marks open and
 * close on a line, and the blocks (a quote, a code block) take lines of their
 * own. What Markdown has no mark for (an underline, a spoiler) stays as its
 * words.
 */
export function entitiesToMarkdown(
  text: string,
  entities: TextEntity[],
): string {
  try {
    const spans = entities
      .map(({ offset, length, ...entity }): Span => ({
        ...entity,
        start: Math.max(0, offset),
        end: Math.min(text.length, offset + length),
      }))
      .filter((span) => span.end > span.start);

    const inline = joined(
      spans.filter(({ type }) => type === "link" || type in ENTITY_MARKS),
    );
    const quotes = spans.filter((span) => span.type === "quote");
    const blocks = spans.filter((span) =>
      span.type === "pre" && !text.slice(span.start, span.end).includes("```")
    );

    const edges = new Set(
      [...quotes, ...blocks].flatMap(({ start, end }) => [start, end]),
    );
    const lines: string[] = [];
    // A block's edge ends a line; the newline there, if any, is that same end.
    let start = 0;
    let ended = -1;

    const endLine = (end: number) => {
      const quoted = quotes.some((q) => q.start <= start && start < q.end);
      lines.push(
        (quoted ? "> " : "") + markedLine(text, start, end, inline),
      );
    };

    const blockAt = (index: number) =>
      blocks.find((block) => block.start === index);

    for (let index = 0; index <= text.length; index++) {
      if (edges.has(index) && index > start) {
        endLine(index);
        start = ended = index;
      }

      for (let block = blockAt(index); block; block = blockAt(index)) {
        const { language = "" } = block;
        const code = text.slice(block.start, block.end)
          .replace(/^\n+|\n+$/g, "");
        lines.push(
          "```" + (/^[\w+#.-]+$/.test(language) ? language : ""),
          code,
          "```",
        );
        index = start = ended = block.end;
      }

      if (text[index] === "\n" || index === text.length) {
        if (ended !== index) endLine(index);
        start = index + 1;
      }
    }

    return lines.join("\n");
  } catch (error) {
    log.error("Error converting entities to Markdown", error);
    return text;
  }
}

/** Common Markdown → Slack mrkdwn (outbound). */
export function markdownToSlack(text: string): string {
  try {
    // Escape mrkdwn's control characters first, before the link pass
    // introduces its own < >. A line-leading "> " survives as a quote —
    // mrkdwn uses the same blockquote syntax.
    let processed = text
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      // Line-leading "> " is mrkdwn's own blockquote syntax and must
      // survive the escaping: park it behind a sentinel, restore after.
      .replace(/^>(?= )/gm, "")
      .replaceAll(">", "&gt;")
      .replace(//g, ">");

    // Special mentions back to their wire form (after the escape pass, like
    // the link conversion below, so the freshly written < > survive). User
    // mentions are the dispatcher's job: it re-encodes @Name from
    // content.mentions.
    processed = processed.replace(
      /(^|\s)@(here|channel|everyone)\b/g,
      "$1<!$2>",
    );

    // Emphasis/headers are the WhatsApp conversions verbatim.
    processed = markdownToWhatsApp(processed);

    // Links: [text](url) -> <url|text>, outside code spans. `&` inside the
    // url was escaped above, which is what mrkdwn expects.
    return outsideCode(
      processed,
      (part) => part.replace(/\[([^\]\n]+)\]\((https?:[^\s)]+)\)/g, "<$2|$1>"),
    );
  } catch (error) {
    log.error("Error converting Markdown to Slack", error);
    return text;
  }
}

/** Slack mrkdwn → common Markdown (inbound). */
export function slackToMarkdown(text: string): string {
  try {
    const processed = outsideCode(text, (part) => {
      let p = part;

      // Links: <url|label> -> [label](url); bare <url> -> url
      p = p.replace(/<(https?:\/\/[^>|]+)\|([^>]+)>/g, "[$2]($1)");
      p = p.replace(/<(https?:\/\/[^>|]+)>/g, "$1");

      // Channel references: <#C123|name> -> #name. Special mentions
      // (<!here>) become their plain form; user mentions (<@U123>) are the
      // slack-webhook's job — it has the directory to name them and records
      // content.mentions — so any that reach here pass verbatim.
      p = p.replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1");
      p = p.replace(/<!(here|channel|everyone)>/g, "@$1");

      // Emphasis: same wire flavor as WhatsApp.
      p = convertMarker(p, "*", "**", "**");
      p = convertMarker(p, "~", "~~", "~~");

      return p;
    });

    // Slack entity-escapes the whole payload, code spans included, so the
    // unescape runs on everything — and last, so freshly produced entities
    // above can't be double-decoded.
    return processed
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  } catch (error) {
    log.error("Error converting Slack to Markdown", error);
    return text;
  }
}
