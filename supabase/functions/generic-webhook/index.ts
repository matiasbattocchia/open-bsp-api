// Generic inbound webhook for the services with a bridge (_shared/bridge.ts):
// whatsapp-web and telegram. Where the Meta webhooks parse an external API's
// envelope, a connector adapts to OpenBSP and POSTs rows in our native shape;
// this function only resolves the organization, stamps service columns, and
// runs the same persistence the Meta webhooks do (upserts on the
// organization's external_id, edits/revokes as rows on their message's id).
//
// Each connector service is registered in config.toml as its own slug (e.g.
// whatsapp-web-webhook) pointing at THIS entrypoint; the service is derived
// from the slug. Adding a connector = a config.toml block + its name among
// BRIDGED.
//
// Contract (bearer-authenticated with the shared connector token):
//
//   POST /<slug>/<organization_id>
//                         a session's stream, contract 2 of the bridge's
//                         API.md: { session, items: [{ type, body }] }, each
//                         item a batch (shape below, and what a platform says
//                         its own way: stream_batch.ts) or a word of the session
//   POST /<slug>          JSON event batch (shape below), contract 1
//   POST /<slug>/media    multipart form: file=<blob> [, name=<filename>]
//                         [, folder=attachments|pictures], plus
//                         organization_address; responds
//                         { uri: "internal://media/..." } for use in a
//                         subsequent FilePart, or `pictures` for a profile's
//                         picture (contacts' and the account's extra): a
//                         message holds an attachment, a profile its picture,
//                         and storage-gc keeps each while its holder does.
//
// Event batch:
//
//   {
//     organization_address: string,     // the connector session's own address
//     messages?:  [{ external_id, conversation_address, sender_address?,
//                    sender_name?, conversation_name?, content, status?,
//                    timestamp, muted?, archived?, conversation_members?,
//                    conversation_admin?, conversation_announce? }],
//     statuses?:  [{ external_id, conversation_address, status,
//                    up_to?, by? }],    // delivery receipts
//     contacts?:  [{ address, extra? }],// names, avatars
//     rooms?:     [{ address, name?, view?, members?, admin?,
//                    announce? }],      // a chat's line about itself
//     edits?:     [{ original_message_id, conversation_address?,
//                    sender_address?, text, mentions?, timestamp }],
//     revokes?:   [{ original_message_id, conversation_address?,
//                    sender_address?, timestamp }],
//     typing?:    [...],                // read nothing of
//   }
//
// All that waited through an outage comes in one batch, so several of its lines
// can be about one message or one person. Lines of one kind leave the row they
// would have left one at a time. Between kinds the order is this function's,
// not the batch's: contacts, messages, then what is said of a message, its
// receipts, edits and revokes. A live message wakes the agent and the media
// preprocessor when it lands, though what is said of it came in an earlier
// batch and made its row. A batch posted again finds its messages, and wakes
// nothing.
//
// Of a room line OpenBSP keeps the conversation's name, the account's mute and
// archive of the chat when the line moves them (`view`), and who may write in a
// group (`admin`, `announce`), which its messages say too; everything else a
// line says — who joined, a call, a pin — is read nothing of. The bridge's
// CONTRACT.md lists, item by item, what a consumer does with what it posts.
//
// Names and chat state are DENORMALIZED per message (the connector's address
// book is the directory OpenBSP cannot see): sender_name folds into the
// sender's contacts_addresses.extra, conversation_name onto the conversation
// row, muted/archived into conversations.extra — each reaching rows from that
// message on, never retroactively. The connector omits muted/archived when
// false, so on live messages absence means unmuted/unarchived.
//
// Automation gating rides on the existing status.pending convention: a LIVE
// message omits `status`, and is stored with {pending: now()} (arm), which arms
// the agent/media-preprocessor triggers; HISTORY imports and echoes carry an
// explicit final status (e.g. {"read": ...}) and are therefore inert. Do not
// add a separate history flag.
//
// A message or an edit names its author, the account itself among them:
// sender_address equal to organization_address is the account's own, and is
// stored without a sender, as a message's names a contact (dropOwnSender). One
// of its own that states no status was sent all the same: it is stored as such,
// never armed, which would send it again. A revoke names who deleted the
// message, a group's admin among them, which says nothing of who wrote it.
//
// Reactions: content passes through verbatim, so connectors should emit the
// cross-service ReactionPart shape (type 'data', kind 'reaction', text =
// Unicode emoji or "" on removal, data {action, name, unicode} — see
// _shared/types/message_types.ts). Legacy TextPart kind 'reaction' payloads
// from older bridge builds are still stored as-is; readers accept both.
//
// A bot's choices come through the same way: a text's as a DataPart kind
// 'interactive', a file's or a place's beside it, on its content's
// `interactive` (open-bsp-whatsmeow v0.5.0; before, they came without the file).
import * as log from "../_shared/logger.ts";
import { timingSafeEqual } from "../_shared/crypto.ts";
import {
  type ContactAddressInsert,
  type ConversationUpdate,
  createUnsecureClient,
  type IncomingMessage,
  type IncomingStatus,
  type MessageInsert,
  type OutgoingMessage,
  type OutgoingStatus,
} from "../_shared/supabase.ts";
import { arm } from "../_shared/arm.ts";
import { MAX_STORAGE_UPLOAD_SIZE, uploadToStorage } from "../_shared/media.ts";
import { mergeRepeats } from "../_shared/merge_patch.ts";
import { isQuotaError } from "../_shared/connections.ts";
import { isDatabaseUnavailable, isRefusal } from "../_shared/db_errors.ts";
import {
  type BridgedService,
  bridgeOf,
  containerType,
  endLeftSession,
  isBridged,
  isLeft,
  isPhone,
  type SessionWord,
  takeSessionWord,
} from "../_shared/bridge.ts";
import { readIn } from "../_shared/in_list.ts";
import { addressBook } from "../whatsapp-webhook/addresses.ts";
import type { Json } from "../_shared/db_types.ts";
import type { TextEntity } from "../_shared/markdown.ts";
import type { BridgeProfile } from "../_shared/types/extra_types.ts";
import { storePictures, withStoredFiles, withStoredPicture } from "./files.ts";
import { readBatch } from "./stream_batch.ts";

export type Batch = {
  /** The session, as the bridge names it (contract 2). */
  session?: string;
  organization_address: string;
  messages?: Array<{
    external_id: string;
    /** The chat: group JID, or the peer address for direct chats */
    conversation_address: string;
    /** Who authored the message: the group participant, the DM peer, or the
     * account itself, named as organization_address (see dropOwnSender). */
    sender_address?: string;
    /** What this account calls the author (address book first, pushname
     * otherwise); on its own messages, what it calls itself. */
    sender_name?: string;
    /** The author's @handle, and their number when the service shows it to the
     * account beside an address that is none (Telegram). */
    sender_username?: string;
    sender_phone?: string;
    /** The group's subject, or the peer's name for a direct chat. */
    conversation_name?: string;
    content: Json;
    status?: Record<string, Json>;
    timestamp: string;
    /** When a message of the past was last edited. */
    edited_at?: string;
    /** The chat's own mute/archive state when the message arrived; omitted
     * when false, live traffic only. */
    muted?: boolean;
    archived?: boolean;
    /** What it says of its group: how many are in it, whether the account is
     * an admin there (omitted when false), and whether only admins may write.
     * Without the first, or the last, the bridge doesn't know. */
    conversation_members?: number;
    conversation_admin?: boolean;
    conversation_announce?: boolean;
  }>;
  statuses?: Array<{
    external_id: string;
    // The chat the receipt belongs to. Required by the BEFORE INSERT
    // trigger, which runs ahead of conflict detection and resolves a
    // conversation even though the upsert only ever merges status.
    conversation_address: string;
    status: Record<string, Json>;
    /** It speaks for every earlier message of the chat too, where the service
     * says how far a chat is read (Telegram), and `by` whom: the account, on
     * another device, or the other side. */
    up_to?: boolean;
    by?: string;
  }>;
  contacts?: Array<{
    address: string;
    extra?: Record<string, Json>;
  }>;
  /** What a chat says about itself: `name` the room's name now, `view`
   * how the account's own app shows it when the line moves that; `members`,
   * `admin` and `announce` as a message says them of its group. */
  rooms?: Array<{
    address: string;
    name?: string;
    view?: { archived?: boolean; muted?: boolean };
    members?: number;
    admin?: boolean;
    announce?: boolean;
  }>;
  edits?: Array<{
    original_message_id: string;
    /** The chat and author, so an edit that comes before its message, or
     * whose message never arrives, is the row (keep_edits). Without them it
     * only lands on a message already stored. */
    conversation_address?: string;
    sender_address?: string;
    text: string;
    entities?: TextEntity[];
    /** Who the new text names; absent when it names nobody. */
    mentions?: { address?: string; name?: string }[];
    /** The message's medium, when the edit changed it (Telegram). */
    file?: { uri: string; mime_type: string; name?: string; size?: number };
    timestamp: string;
  }>;
  revokes?: Array<{
    original_message_id: string;
    /** The chat, as an edit's; none where the service says only which message
     * (Telegram's direct chats and basic groups). */
    conversation_address?: string | null;
    /** Who deleted it. */
    sender_address?: string;
    timestamp: string;
  }>;
};

/** What the bridge posts to a session's own path (contract 2). */
type StreamPost = {
  /** The session, `<its number>@<its organization>`. */
  session: string;
  items: Array<
    | { type: "batch"; body: Batch }
    | { type: "event"; body: SessionWord & { session: string } }
  >;
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Derives the service from the function slug (e.g. /whatsapp-web-webhook)
 * or, when invoked under the generic slug, from the subpath
 * (/generic-webhook/whatsapp-web). */
function serviceFromRequest(req: Request): string {
  const segments = new URL(req.url).pathname.split("/").filter(Boolean);
  const slug = segments[0] ?? "";
  if (slug === "generic-webhook") return segments[1] ?? "";
  return slug.replace(/-webhook$/, "");
}

/**
 * Takes the account's own address off the lines it authored: a sender is a
 * contact (messages.sender_address), and none means the account itself.
 */
function dropOwnSender(batch: Batch): void {
  for (const line of [...(batch.messages ?? []), ...(batch.edits ?? [])]) {
    if (line.sender_address === batch.organization_address) {
      delete line.sender_address;
    }
  }
}

/** One person's address, on either service: digits alone. Groups and LIDs carry
 * their server, or a sign. */
const PERSON = /^\d+$/;

/**
 * The address the account's book files each person under, by the one the service
 * gives. For a number, addressBook's. A Telegram id is filed under the number or
 * the @handle the account wrote to first, when the dispatcher recorded the id
 * there: it does when the person had no chat under their id.
 */
async function filedAddresses(
  client: Parameters<typeof addressBook>[0],
  organization_id: string,
  organization_address: string,
  service: BridgedService,
  people: string[],
): Promise<Map<string, string>> {
  const phones = people.filter((address) => isPhone(service, address));
  const ids = people.filter((address) => !isPhone(service, address));
  const filed = new Map<string, string>();

  if (phones.length) {
    const addressOf = await addressBook(
      client,
      organization_id,
      organization_address,
      service,
      phones.map((phone) => ({ phone })),
    );
    for (const phone of phones) {
      filed.set(phone, addressOf({ phone })?.address ?? phone);
    }
  }

  const rows = await readIn(ids, (part) =>
    client
      .from("contacts_addresses")
      .select("address, user_id:extra->>user_id")
      .eq("organization_id", organization_id)
      .eq("organization_address", organization_address)
      .eq("service", service)
      .in("extra->>user_id", part)
      .order("address")
      .throwOnError());

  for (const row of rows as { address: string; user_id: string }[]) {
    if (!filed.has(row.user_id)) filed.set(row.user_id, row.address);
  }
  return filed;
}

/**
 * Rewrites the batch's people to the address the account's book files each
 * under (filedAddresses): one the dispatcher recorded as a contact's address on
 * the service becomes the address the account wrote.
 */
async function fileUnderTheAddressBook(
  client: Parameters<typeof addressBook>[0],
  organization_id: string,
  organization_address: string,
  service: BridgedService,
  batch: Batch,
): Promise<void> {
  const holders: Record<string, unknown>[] = [
    ...(batch.messages ?? []),
    ...(batch.statuses ?? []),
    ...(batch.contacts ?? []),
    ...(batch.rooms ?? []),
    ...(batch.edits ?? []),
    ...(batch.revokes ?? []),
  ];
  const keys = ["conversation_address", "sender_address", "address"];

  const people = new Set<string>();
  for (const holder of holders) {
    for (const key of keys) {
      const value = holder[key];
      if (typeof value === "string" && PERSON.test(value)) people.add(value);
    }
  }
  if (people.size === 0) return;

  const filed = await filedAddresses(
    client,
    organization_id,
    organization_address,
    service,
    [...people],
  );

  for (const holder of holders) {
    for (const key of keys) {
      const value = holder[key];
      if (typeof value === "string" && PERSON.test(value)) {
        holder[key] = filed.get(value) ?? value;
      }
    }
  }
}

// What the handler throws is logged, and its answer tells the connector what to
// do with the batch:
// - 402, a quota's refusal: it doesn't retry, and can degrade instead (e.g.
//   send the message as a media_placeholder, stamping status.errors).
// - 503, the database could not take it now: it posts it again for as long as
//   it owes it. WhatsApp sends a message once, so a batch the bridge gives up
//   on is lost.
// - 500, anything else, a batch it cannot read among them: it tries again for
//   a few minutes alone, as the same batch may never go through.
// A stream (contract 2) is posted again on any of them.
// A line the database refuses for what it says is none of them: it is passed,
// and the rest of its batch stands (writeLines).
Deno.serve(async (req) => {
  try {
    return await handle(req);
  } catch (error) {
    const message = (error as Error | null)?.message ?? String(error);
    const path = new URL(req.url).pathname;

    if (isQuotaError(error)) {
      // The Storage API flattens the raise to "database error, code: P0001";
      // storage is the only product enforced on that path, so name it.
      const body = path.endsWith("/media")
        ? "Usage limit reached for storage"
        : message;
      log.info("Connector request rejected by billing cap", { message, path });
      return new Response(body, { status: 402 });
    }

    log.error("Connector webhook failed", { error: message, path });

    if (isDatabaseUnavailable(error)) {
      return new Response("Try again later", { status: 503 });
    }
    return new Response("Internal error", { status: 500 });
  }
});

/**
 * Writes lines in one statement. When the database refuses it, once more in
 * halves, down to the line it refuses, which is tried again alone, as one that
 * came while its chat was being deleted then lands. Refused again, it is logged
 * and passed. Any other error says nothing of the lines, and throws: the
 * connector posts them again.
 */
async function writeLines<Line>(
  what: string,
  lines: Line[],
  write: (lines: Line[]) => PromiseLike<{ error: unknown }>,
): Promise<void> {
  if (lines.length === 0) return;

  const refusalOf = async () => {
    const { error } = await write(lines);
    if (error && !isRefusal(error)) throw error;
    return error as { code?: string; message: string } | null;
  };

  if (!await refusalOf()) return;

  if (lines.length > 1) {
    const half = lines.length >> 1;
    await writeLines(what, lines.slice(0, half), write);
    return await writeLines(what, lines.slice(half), write);
  }

  const refusal = await refusalOf();
  if (!refusal) return;

  // Never the line itself, which is somebody's message.
  const { code, message } = refusal;
  const { external_id, address } = lines[0] as Record<string, unknown>;
  (isQuotaError(refusal) ? log.info : log.error)(
    `The database refused a ${what}, which is passed`,
    { code, error: message, external_id, address },
  );
}

async function handle(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const service = serviceFromRequest(req);

  if (!isBridged(service)) {
    return new Response(`No connector configured for service '${service}'`, {
      status: 404,
    });
  }

  const expectedToken = bridgeOf(service).token;
  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.replace(/^Bearer\s+/i, "") ?? "";

  if (!expectedToken || !timingSafeEqual(token, expectedToken)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const client = createUnsecureClient();
  const last = new URL(req.url).pathname.split("/").at(-1)!;

  if (UUID.test(last)) {
    const { session, items } = (await req.json()) as StreamPost;
    if (!session?.endsWith(`@${last}`)) {
      return new Response("The session is not of the path's organization", {
        status: 400,
      });
    }

    await takeStream(client, service, last, items);
    return new Response();
  }

  const isMedia = last === "media";

  const resolveOrganization = async (
    organization_address: string | null,
  ): Promise<string | null> => {
    if (!organization_address) return null;

    // Several organizations may have had the number: the one that has it
    // connected, else the one that had it last. One that deleted it has it no
    // more.
    const { data } = await client
      .from("organizations_addresses")
      .select("organization_id, status")
      .eq("service", service)
      .eq("address", organization_address)
      .is("deleted_at", null)
      .order("updated_at", { ascending: false })
      .throwOnError();

    return (data.find((row) => row.status === "connected") ?? data[0])
      ?.organization_id ?? null;
  };

  if (isMedia) {
    const form = await req.formData();
    const file = form.get("file");
    const name = form.get("name");
    const organization_address = form.get("organization_address");
    const folder = form.get("folder") ?? "attachments";

    if (!(file instanceof Blob) || typeof organization_address !== "string") {
      return new Response("file and organization_address are required", {
        status: 400,
      });
    }

    if (folder !== "attachments" && folder !== "pictures") {
      return new Response("folder is attachments or pictures", {
        status: 400,
      });
    }

    const organization_id = await resolveOrganization(organization_address);
    if (!organization_id) {
      return new Response("Unknown organization address", { status: 404 });
    }

    if (file.size > MAX_STORAGE_UPLOAD_SIZE) {
      return new Response("File exceeds storage upload limit", {
        status: 413,
      });
    }

    const uri = await uploadToStorage(
      client,
      organization_id,
      folder,
      file,
      typeof name === "string" ? name : undefined,
    );

    return Response.json({ uri });
  }

  const batch = (await req.json()) as Batch;

  const organization_id = await resolveOrganization(
    batch.organization_address ?? null,
  );
  if (!organization_id) {
    log.warn("Connector webhook for unknown organization address", {
      service,
      organization_address: batch.organization_address,
    });
    return new Response("Unknown organization address", { status: 404 });
  }

  await storeBatch(client, service, organization_id, batch);
  return new Response();
}

/**
 * Takes a session's items in their order. All of them, or the post fails and
 * they come again: what the database refuses, and what OpenBSP reads nothing
 * of, is logged and passed, as the bridge would post it for ever.
 */
async function takeStream(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
  organization_id: string,
  items: StreamPost["items"],
): Promise<void> {
  for (const item of items) {
    if (item.type === "event") {
      await writeLines(
        "word",
        [item.body],
        ([word]) =>
          hearWord(client, service, { ...word, organization_id }).then(
            () => ({ error: null }),
            (error) => ({ error }),
          ),
      );
    } else if (item.type === "batch") {
      const { organization_address } = item.body;
      const account = await readAccount(
        client,
        service,
        organization_id,
        organization_address,
      );

      if (account && !isLeft(account)) {
        await storeBatch(
          client,
          service,
          organization_id,
          await readBatch(client, organization_id, item.body),
        );
      } else {
        // Disconnected by a member, deleted, or refused by the plan's
        // connections as it was paired.
        log.info("Batch of an account that was left", {
          service,
          organization_id,
          organization_address,
        });
        // Its session can be linked still, and up: it would say no word.
        if (account) {
          await endLeftSession(
            client,
            service,
            organization_address,
            organization_id,
            Date.parse(account.paired_at ?? "") || 0,
          );
        }
      }
    } else {
      const { type } = item as { type: string }; // one a newer bridge added
      log.warn("Stream item not read", { service, type });
    }
  }
}

async function readAccount(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
  organization_id: string,
  address: string,
) {
  const { data } = await client
    .from("organizations_addresses")
    .select(
      "status, deleted_at, reason:issue->>reason, paired_at:extra->>paired_at, extra",
    )
    .eq("organization_id", organization_id)
    .eq("service", service)
    .eq("address", address)
    .maybeSingle()
    .throwOnError();
  return data;
}

/** A word of the stream: the account's own picture is stored before it is said. */
async function hearWord(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
  word: SessionWord & { session: string },
): Promise<void> {
  const { organization_id, address, session, extra } = word;
  const profile = extra?.profile as BridgeProfile | undefined;

  if (profile) {
    const account = await readAccount(
      client,
      service,
      organization_id,
      address,
    );
    word.extra = {
      ...extra,
      profile: await withStoredPicture(
        client,
        { service, organization_id, session },
        profile,
        (account?.extra as { profile?: BridgeProfile } | null)?.profile,
      ),
    };
  }

  await takeSessionWord(client, service, word);
}

/** Writes a batch to the organization's account. */
async function storeBatch(
  client: ReturnType<typeof createUnsecureClient>,
  service: BridgedService,
  organization_id: string,
  batch: Batch,
): Promise<void> {
  const { organization_address } = batch;
  const holder = { service, organization_id, session: batch.session ?? "" };

  // Before the address book, which can file the account's own number under
  // another.
  dropOwnSender(batch);

  // A number the service files its user under, where the account wrote
  // another (a Brazilian mobile with the 9 an older WhatsApp user goes
  // without): the connector names it in a send's answer, the dispatcher
  // records it on the contact, and what comes from it is filed under the
  // written number, one contact and one conversation (addressBook). So is a
  // Telegram id, where the account wrote a number or a @handle. Before
  // anything is stored, so a sender's name lands on that contact too.
  await fileUnderTheAddressBook(
    client,
    organization_id,
    organization_address,
    service,
    batch,
  );

  // Sender names ride the messages themselves; they go in the same upsert as
  // the contacts feed, feed entries last so an explicit contact wins over a
  // per-message name within the batch.
  const contacts: ContactAddressInsert[] = [
    ...(batch.messages ?? []).flatMap((message) => {
      const { sender_address, sender_name, sender_username, sender_phone } =
        message;
      const extra = {
        ...(sender_name && { name: sender_name }),
        ...(sender_username && { username: sender_username }),
        ...(sender_phone && { phone_number: sender_phone }),
      };
      return sender_address && Object.keys(extra).length
        ? [{ address: sender_address, extra }]
        : [];
    }),
    ...(batch.contacts ?? []),
  ].map(({ address, extra }) => ({
    organization_id,
    organization_address,
    service,
    address,
    // A line with none says nothing of it, and {} merges as nothing; left out,
    // it would be written as null over what the row holds.
    extra: extra ?? {},
  }));

  await storePictures(client, holder, contacts);

  // Conflict target defaults to the PK (organization_id,
  // organization_address, service, address); extra is folded in by the
  // merge_update trigger.
  await writeLines(
    "contact",
    mergeRepeats(contacts, (row) => row.address, ["extra"]),
    (rows) => client.from("contacts_addresses").upsert(rows),
  );

  // Delivery receipts ride as outgoing rows with empty content, exactly like
  // the Meta webhooks: the row exists (the dispatcher inserted it), so the
  // upsert only merges status. See whatsapp-webhook for the rationale on
  // upserting statuses and messages in two separate statements.
  // One batch can carry several receipts for the same message: each reader of
  // a group's, or all that came while the bridge was away.
  const [readMarks, receipts] = [true, false].map((upTo) =>
    (batch.statuses ?? []).filter((status) => !!status.up_to === upTo)
  );
  const statuses = mergeRepeats(
    receipts.map((status): MessageInsert => ({
      organization_id,
      service,
      organization_address,
      external_id: status.external_id,
      conversation_address: status.conversation_address,
      content: {} as OutgoingMessage, // this will get merged (it won't overwrite)
      // as a contact's extra: one without says nothing
      status: (status.status ?? {}) as OutgoingStatus,
    })),
    (row) => row.external_id,
    ["status"],
  );

  const messages: MessageInsert[] = (batch.messages ?? []).map(
    (message) => {
      const base = {
        organization_id,
        service,
        organization_address,
        external_id: message.external_id,
        conversation_address: message.conversation_address,
        timestamp: message.timestamp,
      };

      // A contact's live messages state no status here, and are armed as they
      // are stored (arm); history and echoes state theirs, and stay inert. The
      // account's own always states one: without it, the column's default would
      // send it again.
      return message.sender_address
        ? {
          ...base,
          sender_address: message.sender_address,
          content: message.content as unknown as IncomingMessage,
          ...(message.status && {
            status: message.status as IncomingStatus,
          }),
        }
        : {
          ...base,
          content: message.content as unknown as OutgoingMessage,
          status: (message.status ??
            { sent: message.timestamp }) as OutgoingStatus,
        };
    },
  );

  // Conversations are normally minted by before_insert_on_messages, which
  // defaults `type` to direct — right for every 1:1 chat and wrong for anything
  // else. Only the connector can tell the difference, and it tells it by the
  // address (containerType). So pre-create those rows before the messages land.
  //
  // ignoreDuplicates: an existing conversation is left exactly as it is — this
  // classifies new ones, it does not retype old ones.
  const containers = new Map<string, "group" | "broadcast">();

  for (const { conversation_address } of messages) {
    if (!conversation_address) continue;

    const type = containerType(service, conversation_address);

    if (type) containers.set(conversation_address, type);
  }

  await writeLines(
    "conversation",
    [...containers].map(([address, type]) => ({
      organization_id,
      service,
      organization_address,
      address,
      type,
    })),
    (rows) =>
      client
        .from("conversations")
        .upsert(rows, {
          onConflict: "organization_id,service,organization_address,address",
          ignoreDuplicates: true,
        }),
  );

  // A message named twice (one that did not decrypt, then its content) lands
  // twice, as an edit lands after its message: ON CONFLICT cannot touch a row
  // twice in one statement. Merging the two here would not do: what stands of
  // a message is for its triggers to say, as a stored file does over its
  // placeholder (keep_stored_media).
  const upsertBatch = async (what: string, rows: MessageInsert[]) => {
    const turns: MessageInsert[][] = [];
    const named = new Map<string, number>();

    for (const row of rows) {
      const turn = named.get(row.external_id!) ?? 0;

      named.set(row.external_id!, turn + 1);
      (turns[turn] ??= []).push(row);
    }

    for (const turn of turns) {
      await writeLines(what, turn, (rows) =>
        client
          .from("messages")
          .upsert(rows, { onConflict: "organization_id,external_id" }));
    }
  };

  // A message comes with its file stored, or with why it could not be, which is
  // a status.
  for await (const rows of withStoredFiles(client, holder, messages)) {
    await upsertBatch("message", rows.map(arm));
  }
  await upsertBatch("status", statuses);

  // How far a chat is read, said of the newest message read: the unread ones
  // up to it are, too. The other side reads the account's; the account, on
  // another device, everybody else's, kept under its address: of those nothing
  // is owed (Receipt). It lands on what is stored, and is no row of its own.
  for (const { external_id, conversation_address, status, by } of readMarks) {
    const isOwn = by === organization_address;

    const { data: newest } = await client
      .from("messages")
      .select("timestamp")
      .eq("organization_id", organization_id)
      .eq("external_id", external_id)
      .maybeSingle()
      .throwOnError();

    for (const [kind, said] of Object.entries(status)) {
      const at = typeof said === "string"
        ? said
        : Object.values(said as Record<string, string>)[0];

      await writeLines("receipt", [{ external_id }], () => {
        const read = client
          .from("messages")
          .update({
            status: {
              [kind]: isOwn ? { [organization_address]: at } : said,
            } as IncomingStatus,
          })
          .eq("organization_id", organization_id)
          .eq("organization_address", organization_address)
          .eq("service", service)
          .eq("conversation_address", conversation_address)
          .lte("timestamp", newest?.timestamp ?? at)
          .not("external_id", "is", null)
          .is(`status->>${kind}`, null);

        return isOwn
          ? read.not("sender_address", "is", null)
          : read.is("sender_address", null);
      });
    }
  }

  // Per-message conversation facts, applied after the upserts so rows the
  // batch itself minted exist: the denormalized name, and the chat's own
  // mute/archive state into extra (merge_update folds it in). State comes
  // from LIVE messages only — history and echoes don't carry it — and
  // absence on a live message means false (the connector omits false), so
  // an unmute reaches from the next message on. Who may write in a group is as
  // of now on any message that says it; that the account is no admin is said by
  // omission, on one that gives the group's size. Last message per chat wins.
  type ConversationFacts = {
    name?: string;
    extra: Record<string, boolean>;
  };
  const conversationFacts = new Map<string, ConversationFacts>();

  for (const message of batch.messages ?? []) {
    const facts: ConversationFacts =
      conversationFacts.get(message.conversation_address) ?? { extra: {} };

    if (message.conversation_name) facts.name = message.conversation_name;

    if (!message.status) {
      facts.extra.muted = message.muted ?? false;
      facts.extra.archived = message.archived ?? false;
    }

    if (message.conversation_members) {
      facts.extra.admin = message.conversation_admin ?? false;
    }
    if (message.conversation_announce !== undefined) {
      facts.extra.announce = message.conversation_announce;
    }

    conversationFacts.set(message.conversation_address, facts);
  }

  const patchConversation = async (
    address: string,
    patch: ConversationUpdate,
  ) => {
    if (Object.keys(patch).length === 0) return;

    await writeLines("conversation", [{ address }], () =>
      client
        .from("conversations")
        .update(patch)
        .eq("organization_id", organization_id)
        .eq("service", service)
        .eq("address", address));
  };

  for (const [address, facts] of conversationFacts) {
    const patch: ConversationUpdate = {};

    if (facts.name) patch.name = facts.name;
    if (Object.keys(facts.extra).length > 0) patch.extra = facts.extra;

    await patchConversation(address, patch);
  }

  // A room's name, the account's own mute and archive of it, and who may write
  // in it land on the conversation. Runs after the per-message facts so the
  // feed — the authoritative word — wins within a batch; a line for a chat
  // with no conversation yet matches no rows, which is fine.
  for (const room of batch.rooms ?? []) {
    const patch: ConversationUpdate = {};

    if (room.name) patch.name = room.name;

    const extra: Record<string, boolean> = {};

    if (room.view?.muted !== undefined) extra.muted = room.view.muted;
    if (room.view?.archived !== undefined) extra.archived = room.view.archived;
    if (room.members) extra.admin = room.admin ?? false;
    if (room.announce !== undefined) extra.announce = room.announce;
    if (Object.keys(extra).length > 0) patch.extra = extra;

    await patchConversation(room.address, patch);
  }

  // Edits and revokes are rows keyed by their message's external id, after
  // the upserts so a message delivered in the same batch is there to land on.
  // On its message an edit or a delete merges in; before it, it is the row
  // until the message arrives (keep_edits). One at a time: two can name the
  // same message.
  const land = async (
    change: {
      original_message_id: string;
      conversation_address?: string | null;
      sender_address?: string;
      timestamp: string;
    },
    patch: Pick<MessageInsert, "content" | "status">,
  ) => {
    const external_id = change.original_message_id;

    if (!change.conversation_address) {
      await writeLines("change", [{ external_id }], () =>
        client
          .from("messages")
          .update(patch)
          .eq("organization_id", organization_id)
          .eq("external_id", external_id));
      return;
    }

    const row = {
      organization_id,
      service,
      organization_address,
      external_id,
      conversation_address: change.conversation_address,
      sender_address: change.sender_address ?? null,
      ...patch,
      timestamp: change.timestamp,
    } as MessageInsert;

    for await (const rows of withStoredFiles(client, holder, [row])) {
      await upsertBatch("change", rows);
    }
  };

  for (const edit of batch.edits ?? []) {
    // The edit's mentions replace the message's: without any, it names nobody.
    // One with a medium replaces that too, whose kind its type says.
    const { file } = edit;
    const kind = file && /^(image|video|audio)\//.exec(file.mime_type)?.[1];
    await land(edit, {
      content: {
        version: "1",
        ...(file
          ? { type: "file", kind: kind ?? "document", file }
          : { type: "text", kind: "text" }),
        text: edit.text,
        ...(edit.mentions?.length && { mentions: edit.mentions }),
      } as unknown as IncomingMessage,
      status: { edited: edit.timestamp } as IncomingStatus,
    });
  }

  for (const revoke of batch.revokes ?? []) {
    // Whoever deleted a message need not have written it, and a row without a
    // sender would take theirs (preserve_message_addressing).
    await land({ ...revoke, sender_address: undefined }, {
      content: {} as IncomingMessage,
      status: { deleted: revoke.timestamp } as IncomingStatus,
    });
  }
}
