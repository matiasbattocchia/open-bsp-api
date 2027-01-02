import type { Json } from "../db_types.ts";
import type {
  ButtonMessage,
  Contact,
  InteractiveMessage,
  Location,
  Order,
  UnsupportedMessage,
  WhatsAppReferral,
} from "./whatsapp_webhook_message_types.ts";
import type { Template } from "./whatsapp_template_types.ts";
import type { OutgoingInteractiveObject } from "./whatsapp_endpoint_types.ts";
import type { InstagramReferral } from "./instagram_webhook_payload_types.ts";

//===================================
// Agent Protocol Types
//===================================

// Lifecycle state of a task. Retained for historical rows; current handlers set
// only task.id.
export type TaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "canceled"
  | "failed"
  | "unknown";

// The same message can be a task request and a task response.
// A user message is a task request. The message produced by an agent is a task response.
// Then, for example, another agent might react to that message, creating a new task request.
// The message is now a task response and a task request.
export type TaskInfo = {
  task?: {
    id: string;
    status?: TaskState;
    session_id?: string;
  };
};

export type ToolInfo = {
  tool?:
    & ToolEventInfo
    & (LocalToolInfo | GoogleToolInfo | OpenAIToolInfo | AnthropicToolInfo);
  /**
   * What the model's provider attached to a tool use, to be sent back with it
   * (Gemini's thought signature).
   */
  extra_content?: Json;
};

export type ToolEventInfo =
  | { use_id: string; event: "use" }
  | { use_id: string; event: "result"; is_error?: boolean };

type LocalSimpleToolInfo = {
  provider: "local";
  type: "function" | "custom";
  name: string;
};

type LocalSpecialToolInfo = {
  provider: "local";
  type: "mcp" | "sql" | "http";
  label: string;
  name: string;
};

export type LocalToolInfo = LocalSimpleToolInfo | LocalSpecialToolInfo;

type GoogleToolInfo = {
  provider: "google";
  type: "google_search" | "code_execution" | "url_context";
};

type OpenAIToolInfo = {
  provider: "openai";
  type:
    | "mcp"
    | "web_search_preview"
    | "file_search"
    | "image_generation"
    | "code_interpreter"
    | "computer_use_preview";
};

type AnthropicToolInfo = {
  provider: "anthropic";
  type:
    | "mcp"
    | "bash"
    | "code_execution"
    | "computer"
    | "str_replace_based_edit_tool"
    | "web_search";
};

/**
 * A mention — who the text calls out. Dual-keyed the way authorship is:
 * `address` in contact space (a WhatsApp participant's digits, a Slack user
 * id), `agent_id` in member space; either or both may be set. `name` is the
 * display text as it appears in `text` ("@Ana" ⇒ name "Ana"), which is also
 * how dispatchers find the token to re-encode natively (Slack `<@U…>`,
 * WhatsApp `@digits` + MentionedJID). Soft references like `re_message_id`:
 * tolerant of absence, never a FK.
 */
export type Mention = {
  address?: string;
  agent_id?: string;
  name?: string;
};

// Text based

export type TextPart = {
  type: "text";
  kind: "text" | "reaction" | "caption" | "transcription" | "description";
  text: string;
  artifacts?: Part[];
};

// File based

export const MediaTypes = [
  "audio",
  "image",
  "video",
  "document",
  "sticker",
  "file", // Instagram native attachment type (e.g. pdf)
  "media", // Instagram generic media attachment
  // Instagram story attachments carry a real, downloadable CDN url, so they are
  // modeled as files (downloaded/persisted) while keeping their native kind.
  // Shared posts/reels (ig_post/ig_reel/reel) are NOT here: their url is a web
  // permalink, not media, so they are modeled as a `share` data part instead.
  "story",
  "ig_story",
  "story_mention",
  "story_reply", // the story a user replied to, on rows filed before story replies named the story's row
  // One of the account's posts (PostFilePart): an image or a video, as each of
  // the kinds above, published as a feed post, a reel or a story (`story`).
  "post",
  "reel",
  "comment", // a comment that is a picture (CommentPart's file form)
] as const;

/**
 * The media type of a file, by its kind, for what reads it as one (the media
 * preprocessor's prompts): a sticker is an image, a comment's file too, and the
 * kinds that are an image or a video — the account's posts, Instagram's
 * stories — are what their mime type says.
 */
export function mediaTypeOf(
  file: { kind: string; file: { mime_type: string } },
): string {
  if (file.kind === "sticker" || file.kind === "comment") return "image";
  if (
    ["post", "reel", "story", "ig_story", "story_mention", "story_reply"]
      .includes(file.kind)
  ) {
    const mime = file.file.mime_type;
    return mime.startsWith("video/") ? "video" : "image";
  }
  return file.kind;
}

/**
 * Represents a file, such as an image, video, or document.
 * WhatsApp allows media messages to include an accompanying text caption.
 * For now, this caption is embedded directly within the `text` attribute of the `FilePart`.
 * A more structured approach, leveraging the `Parts` type, would involve separate
 * `FilePart` and `TextPart` components for such messages in the future.
 */
export type FilePart = {
  type: "file";
  kind: (typeof MediaTypes)[number];
  file: {
    mime_type: string;
    // A stored file, internal://media/organizations/<org>/<folder>/<file>
    // (attachments, artifacts, pictures or files), or an external http(s)
    // URL: those are never downloaded on our side; dispatchers pass them as
    // links for the service to fetch itself.
    uri: string;
    name?: string;
    size?: number; // unknown for external URLs
  };
  text?: string; // caption
  /** Its configuration: a post's (see POST_KINDS, PostData). */
  data?: PostData;
  artifacts?: Part[];
};

// Data based

export type DataPart<Kind = "data", T = Json> = {
  type: "data";
  kind: Kind;
  data: T;
  text?: string;
  artifacts?: Part[];
};

type ContactsPart = DataPart<"contacts", Contact[]>;

type LocationPart = DataPart<"location", Location>;

/**
 * A poll as its author wrote it (whatsapp-web; the Cloud API has no polls).
 * `selectable_count` is how many options one voter may pick, 0 meaning any
 * number of them.
 */
type PollPart = DataPart<"poll", {
  question: string;
  options: string[];
  selectable_count: number;
}>;

/**
 * One voter's choice on a poll, `re_message_id` the poll. It replaces that
 * voter's earlier vote; `selected` empty is the vote withdrawn. `question`
 * rides along so the row reads on its own, and `results` is the poll as it
 * stands with this vote counted: per option, in the poll's order, who picks it
 * now (addresses, as `sender_address`). Only votes the bridge saw are counted.
 */
type PollVotePart = DataPart<"poll_vote", {
  question: string;
  selected: string[];
  results?: { option: string; votes: number; voters: string[] }[];
}>;

/**
 * An order: the Cloud API's, and whatsapp-web's in the same shape, its items
 * fetched by the bridge. An item's `name` is whatsapp-web's; the Cloud API
 * leaves it to a catalog lookup.
 */
type OrderPart = DataPart<
  "order",
  & Omit<Order, "product_items">
  & { product_items: (Order["product_items"][number] & { name?: string })[] }
>;

/**
 * An invitation to join a group (whatsapp-web), sent in a chat by one of its
 * admins: `group` the group's address, `code` what accepting it takes,
 * `expires` when it stops working. Its caption is the part's text.
 */
type GroupInvitePart = DataPart<"group_invite", {
  group: string;
  name?: string;
  code: string;
  expires?: string;
}>;

/**
 * The choices a bot offers in its message (whatsapp-web, telegram), `form` the
 * shape the service sent them in, the last two Telegram's. `options` are what a
 * reply can press: a text that answers the message and names one, by title or
 * by id, goes out as the press. `links` leave the chat, or need the service's
 * own app, which `action` names. `row` is a button's row on Telegram's
 * keyboard.
 */
export type Choices = {
  form:
    | "buttons"
    | "list"
    | "native_flow"
    | "template"
    | "inline_keyboard"
    | "reply_keyboard";
  header?: string;
  footer?: string;
  button?: string; // the label that opens a list
  options?: {
    id: string;
    title: string;
    description?: string;
    section?: string;
    flow?: string;
    index?: number;
    row?: number;
  }[];
  links?: {
    title: string;
    url?: string;
    phone?: string;
    action?: string;
    row?: number;
  }[];
};

/**
 * What a contact tapped (the Cloud API), or a bot's text with its choices
 * (whatsapp-web, telegram). Choices under a file or a place are on that
 * message's `interactive`.
 */
type InteractivePart = DataPart<
  "interactive",
  InteractiveMessage["interactive"] | Choices
>;

type ButtonPart = DataPart<"button", ButtonMessage["button"]>;

/**
 * An interactive message we send (WhatsApp): reply buttons, a list, a URL
 * button or a location request. `data` is what Meta receives, the endpoint's
 * `interactive` object; the dispatcher sends it as written, the body's
 * markdown in WhatsApp's formatting and a media header's stored file
 * (internal://) uploaded. Only inside the 24h window. A tap on it comes back
 * as an InteractivePart: the same kind, the reply's shape, not this one.
 */
export type OutgoingInteractivePart = DataPart<
  "interactive",
  OutgoingInteractiveObject
>;

/**
 * A WhatsApp template. `data` is what Meta receives; the rest is the template
 * as the contact sees it, filled in at insert from the account's copy of its
 * templates (public.whatsapp_templates): the body in `text`, beside the
 * header (a text, or the kind of media), footer and buttons. A carousel's
 * `cards` go under them, in order, each with its own.
 */
type TemplatePart = DataPart<"template", Template> & TemplateShown & {
  footer?: string;
  cards?: (TemplateShown & { text?: string })[];
};

type TemplateShown = {
  header?: string | {
    type: "image" | "video" | "document" | "location" | "product";
  };
  buttons?: {
    type: string; // quick_reply, url, phone_number...
    title: string;
    url?: string; // a link's, whole
  }[];
};

/**
 * A medium that arrived without its bytes: the Cloud API sends this when it
 * cannot hand the media over, and every service writes it for media it did
 * not store — a history import, a failed download, an oversized file, a full
 * storage quota (see withoutMedia), the reason in `status.errors`. A FilePart,
 * by contrast, always holds stored bytes or an external URL.
 *
 * `data` stays empty, as the Cloud API leaves it. Whatever IS known about the
 * medium goes in `file` — the field a reader already consults for a FilePart,
 * minus the `uri` that is the entire thing missing here.
 */
type MediaPlaceholderPart =
  & DataPart<"media_placeholder", Record<PropertyKey, never>>
  & { file?: Omit<FilePart["file"], "uri"> };

/**
 * A message whose content can't be shown. `type` is the service's own word
 * for what arrived, open-ended: the Cloud API's (`edit`, `poll`, `button`);
 * `region`, TikTok holding back messages from the EEA, Switzerland and the
 * UK; `other`, a message type we don't read; and on whatsapp-web the kind the
 * bridge could not read (`placeholder`, `undecryptable`, `pollUpdate`, …).
 * An unread change to an earlier message names it in `re_message_id`. The row
 * says one arrived, and its `text` says why there is nothing to show.
 */
type UnsupportedPart = DataPart<
  "unsupported",
  {
    type:
      | UnsupportedMessage["unsupported"]["type"]
      | "region"
      | "other"
      | (string & Record<never, never>);
  }
>;

// Synthetic content for messaging_referral events (no message attached).
type ReferralPart = DataPart<"referral", InstagramReferral>;

// Reactions, all services (2026-07-26 convention, data-only). One row per
// reaction event; re_message_id points at the reacted message's external id.
//
// No `text`: rendering is the UI's job (data.unicode, falling back to
// `:name:` for e.g. Slack custom emoji). `name`/`unicode` are optional only
// because Meta removal events don't say which emoji is being removed
// (unambiguous there: one reaction per user per message). Legacy rows exist
// as TextPart kind 'reaction' — read-side only.
export type ReactionPart = DataPart<"reaction", {
  action: "added" | "removed";
  /** Service-native emoji id, e.g. Slack "thumbsup", Discord custom-emoji
   * id; for Meta the Unicode emoji itself. */
  name?: string;
  /** Unicode rendering, e.g. "👍" — absent only for emoji with no Unicode
   * form (custom workspace emoji) and Meta removals. */
  unicode?: string;
}>;

// Shared Instagram post/reel (attachment types ig_post, ig_reel, reel) or
// TikTok post. Unlike real media, the url is a public permalink (an HTML page,
// not a downloadable CDN file), so these are modeled as data — a link card —
// and skipped by media download. `data.type` keeps the original attachment
// type so consumers can label it (post vs reel); `url` is the permalink and
// `title` the shared item's caption when provided. A TikTok post carries its
// `item_id`, which is what sending one takes — and TikTok only sends the
// account's own posts.
export type SharePart = DataPart<"share", {
  type: "ig_post" | "ig_reel" | "reel" | "tiktok_post";
  url: string;
  title?: string;
  item_id?: string;
}>;

/**
 * A comment on one of the account's posts, filed in the post's publication
 * (the conversation of type `publication` whose post it is on). `external_id`
 * is the service's comment id, and a reply in the comment's thread names its
 * parent in `re_message_id`, as any reply does. A contact's chat shows their
 * comments and the account's answers under them (_shared/chat.ts).
 *
 * One that is a picture (TikTok) is a file part of kind `comment` instead, any
 * words it has in `text`: a post's cover is a file of kind `post` the same way.
 * Only received: no service takes a file in a comment.
 *
 * Outgoing, it is the account speaking in public: under the comment its
 * `re_message_id` names (TikTok, up to 1,200 characters), or on the post
 * itself without one. On Instagram a comment also opens a window for one DM to
 * its author, within 7 days of it: a plain text in their direct conversation,
 * which the dispatcher addresses to their latest comment when their window is
 * closed.
 * TikTok has no such window, and refuses a text naming a comment.
 */
export type CommentPart =
  & DataPart<"comment", Record<string, never>>
  & { text: string };

/**
 * The account's posts: the first row of a publication (a conversation of type
 * `publication`), its medium and its one caption, in `text`; `data` is its
 * configuration, not its content (PostData).
 *
 * One medium is a file part whose kind is what it is published as: a feed
 * post (`post`: on Instagram a JPEG image or a video, which Instagram makes a
 * reel; on TikTok a video or a photo), a `reel` (Instagram, a video) or a
 * `story` (Instagram, either; it shows no caption). Several media are a
 * CarouselPostPart. Scheduling is the row's `timestamp`, as for any message.
 *
 * A post the account made elsewhere (the Instagram or TikTok app) gets its row
 * when something first names it — a comment, a story reply, a share — with its
 * cover as the file (`data.cover`: a frame of a video's, not the medium), or
 * as a PostPart when there is no cover.
 *
 * The platform's id for the post is the row's `external_id`, and its
 * publication's: a story reply or a shared post names it in `re_message_id`.
 * `data.url` is the post's permalink.
 *
 * `story` also names Instagram's story attachments: a contact's, in a DM. The
 * account's own row of that kind is its story post.
 */
export const POST_KINDS = ["post", "reel", "story"] as const;
export type PostKind = (typeof POST_KINDS)[number];

/**
 * A post of several media, published from here: an Instagram carousel (images
 * and videos, each image's own `text` its alt text) or a TikTok photo post
 * (images only), its one caption in `text`. A bundle, so its files are
 * stored, found (is_media_visible) and described as a bundle's are.
 */
export type CarouselPostPart = {
  type: "parts";
  kind: "post";
  data?: PostData;
  parts: FilePart[];
  text?: string;
  artifacts?: Part[];
};

/**
 * A post known by nothing but its id (and maybe its caption and link): one
 * made elsewhere, whose cover the service didn't give.
 */
export type PostPart = DataPart<"post", PostData> & { text?: string };

/** A post's configuration: its link once published, how it publishes. */
export type PostData = {
  url?: string;
  /** The file is the post's cover, not its medium. */
  cover?: boolean;
  options?: PostOptions;
};

/**
 * How the service publishes a post, in its API's own words: OpenBSP offers
 * what the API takes, nothing more (editing the medium — a frame, a trim, the
 * sound — is the client's). The publication's service decides which apply; one
 * it doesn't take is refused (POST_OPTIONS). Values go out as given, and the
 * service judges them.
 *
 * Instagram (POST /{ig-user-id}/media): `collaborators` (up to 3 usernames; not
 * on stories), `user_tags` (usernames, at x/y on an image), `alt_text`
 * (images), `share_to_feed` (reels), `is_ai_generated`, a reel's cover —
 * `thumb_offset` (a frame, in ms) or `cover_url` (an image) — and
 * `comment_enabled: false`, set right after publishing.
 *
 * TikTok (/business/video/publish/, /business/photo/publish/):
 * `disable_comment`, `disable_duet`, `disable_stitch` (within what the account
 * allows), `is_brand_organic` ("Promotional content"), `is_branded_content`
 * ("Paid partnership"), `is_ai_generated`, the cover — `thumbnail_offset` (ms)
 * or `custom_thumbnail_url` — and a photo post's `title` and
 * `photo_cover_index` (which of its images is the cover).
 */
export type PostOptions = {
  collaborators?: string[];
  user_tags?: { username: string; x?: number; y?: number }[];
  alt_text?: string;
  share_to_feed?: boolean;
  is_ai_generated?: boolean;
  thumb_offset?: number;
  cover_url?: string;
  comment_enabled?: boolean;
  disable_comment?: boolean;
  disable_duet?: boolean;
  disable_stitch?: boolean;
  is_brand_organic?: boolean;
  is_branded_content?: boolean;
  thumbnail_offset?: number;
  custom_thumbnail_url?: string;
  title?: string;
  photo_cover_index?: number;
};

/** The publish options each service's API takes (see PostOptions). */
export const POST_OPTIONS: Record<string, readonly (keyof PostOptions)[]> = {
  instagram: [
    "collaborators",
    "user_tags",
    "alt_text",
    "share_to_feed",
    "is_ai_generated",
    "thumb_offset",
    "cover_url",
    "comment_enabled",
  ],
  tiktok: [
    "disable_comment",
    "disable_duet",
    "disable_stitch",
    "is_brand_organic",
    "is_branded_content",
    "is_ai_generated",
    "thumbnail_offset",
    "custom_thumbnail_url",
    "title",
    "photo_cover_index",
  ],
};

/** The options a service's API doesn't take, of those given. */
export function foreignPostOptions(
  service: string,
  options: object | undefined,
): string[] {
  const taken: readonly string[] = POST_OPTIONS[service] ?? [];
  return Object.keys(options ?? {}).filter((key) => !taken.includes(key));
}

// Multi-part messages

export type Part =
  | TextPart
  | DataPart
  | FilePart
  | SharePart
  | CommentPart
  | PostPart;

/**
 * Several parts in one message, as the service delivered them: Instagram's
 * attachments sent together, with their text as a TextPart at the head. Each
 * file part is stored on its own and carries its own artifacts (a
 * description, a transcription).
 */
export type Parts = {
  type: "parts";
  kind: "parts";
  parts: Part[];
  artifacts?: Part[];
};

/**
 * WhatsApp Messages
 * Text (caption for media types)
 * Media (File)
 * Data
 *
 * Text and/or Media (up to two parts), or Data (one part)
 *
 * Excepting Reaction, Contacts and Location, all other types differ depending on the direction (incoming or outgoing)
 */

export type IncomingMessage =
  & {
    version: "1";
    re_message_id?: string; // replied, reacted or forwarded message id
    forwarded?: boolean;
    mentions?: Mention[];
    /** The choices under a bot's file or place (whatsapp-web, telegram). */
    interactive?: Choices;
    /** The part of the message it answers that it quotes (telegram). */
    quote?: { text: string };
    /** Where it was forwarded from, when the service says (telegram). */
    forwarded_from?: { address?: string; name?: string; date?: string };
    referred_product?: {
      catalog_id: string;
      product_retailer_id: string;
    };
    referral?: WhatsAppReferral | InstagramReferral;
  }
  & TaskInfo
  & (
    | TextPart
    | FilePart
    | ContactsPart
    | LocationPart
    | PollPart
    | PollVotePart
    | OrderPart
    | GroupInvitePart
    | InteractivePart
    | ButtonPart
    | MediaPlaceholderPart
    | UnsupportedPart
    | ReferralPart
    | ReactionPart
    | SharePart
    | CommentPart
    | Parts
  );

export type InternalMessage =
  & {
    version: "1";
    re_message_id?: string; // replied, reacted or forwarded message id
    forwarded?: boolean;
    mentions?: Mention[];
    /**
     * Record-only: this row is never dispatched, to anyone. Declared here so
     * the marker travels with the content instead of living in a column
     * readers must know to consult. Writers set it themselves AND insert the
     * row unarmed (status {}, no pending) — agent-client does both on tool
     * traces and errors; the database reads the marker (dispatch and agent
     * triggers refuse it) but never stamps or strips anything.
     */
    internal?: true;
  }
  & TaskInfo
  & ToolInfo
  & Part;

export type OutgoingMessage =
  & {
    version: "1";
    re_message_id?: string; // replied, reacted or forwarded message id
    forwarded?: boolean;
    mentions?: Mention[];
    /**
     * The campaign that sent it (public.campaigns). A chat list leaves these
     * out of a chat's order: a chat keeps its place when one lands in it, and
     * a chat a campaign started shows once the contact answers.
     */
    campaign_id?: string;
  }
  & TaskInfo
  & (
    | TextPart
    | FilePart
    | ContactsPart
    | LocationPart
    | TemplatePart
    | OutgoingInteractivePart
    | ReactionPart
    | SharePart
    | CommentPart
    | PostPart
    | CarouselPostPart
  );

/**
 * A tool trace — a record-only row carrying a tool call/result.
 *
 * Written as a type guard because the content union is only narrowable by a
 * predicate: it includes the open `Json` shape, so `"tool" in content`
 * proves nothing to the compiler.
 */
export function isToolTrace<T extends { content: unknown }>(
  message: T,
): message is T & { content: InternalMessage & Required<ToolInfo> } {
  const content = message.content as InternalMessage | null | undefined;

  return Boolean(content?.tool);
}

/**
 * Any record-only row — tool traces, agent errors, internal notes.
 * `content.internal` is the one marker; a tool trace carries it too, because
 * its writer declares it.
 */
export function isInternal(message: { content: unknown }): boolean {
  const content = message.content as InternalMessage | null | undefined;

  return Boolean(content?.internal);
}
