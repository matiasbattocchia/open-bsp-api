// The files of a stream's items. An item names each one where the bridge has it,
// `media/<id>`, and the bridge lets it go once the item is taken. So they are
// fetched and stored here first, and the rows name what is stored.
//
// A file that will never be had (too large, gone, over the storage plan) is left
// out, and the rest of its line stands. One that cannot be had now throws, and
// comes again with its item. What was stored by then is not fetched again: each
// try goes further than the last.
import type { SupabaseClient } from "@supabase/supabase-js";
import { isQuotaError } from "../_shared/connections.ts";
import { isRefusal } from "../_shared/db_errors.ts";
import { readIn } from "../_shared/in_list.ts";
import {
  logUnstored,
  MAX_STORAGE_UPLOAD_SIZE,
  type StorageFolder,
  uploadToStorage,
  withoutMedia,
} from "../_shared/media.ts";
import type {
  ContactAddressInsert,
  MessageInsert,
} from "../_shared/types/database_types.ts";
import type { BridgeProfile } from "../_shared/types/extra_types.ts";
import { askBridge, type BridgedService } from "../_shared/bridge.ts";

const onBridge = (uri: string | undefined) => !!uri?.startsWith("media/");

const isStored = (uri: string | undefined) => !!uri?.startsWith("internal://");

/** Whether a file can be had with its type, which is what whoever sent it wrote.
 * The bridge serves it as a header, which cannot be read with a control
 * character in it, and Storage keeps no type of thousands. */
const isType = (type: string) => type.length <= 255 && !/\p{Cc}/u.test(type);

/** Whose files they are, and the session that has them on the bridge. */
type Holder = {
  service: BridgedService;
  organization_id: string;
  session: string;
};

const megabytes = (bytes: number) => (bytes / (1000 * 1000)).toFixed(0);

/** Fetches a file off the bridge and stores it. Answers where, or why it never
 * will be. */
async function store(
  client: SupabaseClient,
  { service, organization_id, session }: Holder,
  folder: StorageFolder,
  uri: string,
  name?: string,
): Promise<{ uri: string } | { refused: string }> {
  const response = await askBridge(
    service,
    "GET",
    `/sessions/${
      encodeURIComponent(session)
    }/${uri}?max_bytes=${MAX_STORAGE_UPLOAD_SIZE}`,
  );

  if (!response.ok) {
    const { code = "" } = await response.json().catch(() => ({}));

    if (response.status === 413) {
      const limit = megabytes(MAX_STORAGE_UPLOAD_SIZE);
      return { refused: `File too large (limit: ${limit} MB)` };
    }
    // The bridge's own word that there is no such file. Any other 404 is of
    // what stands before it, and says nothing of the file.
    if (response.status === 404 && /^(gone|unknown_\w+)$/.test(code)) {
      return { refused: "The bridge no longer has the file" };
    }
    throw new Error(`Bridge responded ${response.status} ${code} for a file`);
  }

  const file = await response.blob();

  try {
    return {
      uri: await uploadToStorage(client, organization_id, folder, file, name),
    };
  } catch (error) {
    // Storage's own limit can be lower than ours.
    const tooLarge = (error as { statusCode?: string }).statusCode === "413";
    if (!tooLarge && !isRefusal(error)) throw error;

    logUnstored("A file was not stored", error, { organization_id, folder });
    return {
      // Storage says the plan's cap as a code, and the organization reads this.
      refused: isQuotaError(error)
        ? "Usage limit reached for storage"
        : (error as Error).message,
    };
  }
}

/** Where the files are that the messages' own rows already hold, by message: a
 * post that comes again finds there what the last one stored. Not an edited
 * message's: the row can hold the file it had before. */
async function heldFiles(
  client: SupabaseClient,
  organization_id: string,
  messages: MessageInsert[],
): Promise<Map<string, string>> {
  const rows = await readIn(
    // They go in a URL. The bridge's are up to 90 characters long, but whoever
    // writes a message names its last part: the file of one that would not fit
    // is fetched again.
    messages
      .filter(({ status }) => !(status && "edited" in status))
      .map((message) => message.external_id!)
      .filter((external_id) => encodeURIComponent(external_id).length <= 120),
    (external_ids) =>
      client
        .from("messages")
        .select("external_id, uri:content->file->>uri")
        .eq("organization_id", organization_id)
        .in("external_id", external_ids)
        .throwOnError(),
    50,
  );

  return new Map(
    rows
      .filter(({ uri }) => isStored(uri))
      .map(({ external_id, uri }) => [external_id, uri]),
  );
}

/** The messages with their files stored, in their order. They come up to each
 * file, to be written before the next is fetched: the function's CPU can end at
 * any of them, and one large file is a good part of it. */
export async function* withStoredFiles(
  client: SupabaseClient,
  holder: Holder,
  messages: MessageInsert[],
): AsyncGenerator<MessageInsert[]> {
  const fileOf = ({ content }: MessageInsert) =>
    content.type === "file" && onBridge(content.file.uri)
      ? content.file
      : undefined;

  const held = await heldFiles(
    client,
    holder.organization_id,
    messages.filter(fileOf),
  );
  let ready: MessageInsert[] = [];

  for (const message of messages) {
    const file = fileOf(message);
    const uri = held.get(message.external_id!);

    if (!file || uri) {
      if (file && uri) file.uri = uri;
      ready.push(message);
      continue;
    }

    const typed = isType(file.mime_type);
    const kept = typed
      ? await store(client, holder, "attachments", file.uri, file.name)
      : { refused: "The file's type is not valid" };

    if (!typed) file.mime_type = "application/octet-stream";
    if ("uri" in kept) file.uri = kept.uri;

    yield [
      ...ready,
      "uri" in kept ? message : withoutMedia(message, kept.refused),
    ];
    ready = [];
  }

  yield ready;
}

/** A profile with its picture stored: the one held already, while the platform
 * says it is the same. */
export async function withStoredPicture(
  client: SupabaseClient,
  holder: Holder,
  profile: BridgeProfile,
  held: BridgeProfile | undefined,
): Promise<BridgeProfile> {
  if (isStored(held?.picture) && held!.picture_id === profile.picture_id) {
    return { ...profile, picture: held!.picture };
  }
  if (!onBridge(profile.picture)) return profile;

  const file = await store(client, holder, "pictures", profile.picture);
  return { ...profile, picture: "uri" in file ? file.uri : "" };
}

/** Stores the pictures of the contacts whose profile came, all of one account,
 * and names them in their rows. One by one: a picture is a thumbnail. */
export async function storePictures(
  client: SupabaseClient,
  holder: Holder,
  contacts: ContactAddressInsert[],
): Promise<void> {
  const profileOf = ({ extra }: { extra?: unknown }) =>
    (extra as { profile?: BridgeProfile } | null)?.profile;

  const pictured = contacts.filter((contact) => profileOf(contact)?.picture_id);
  if (pictured.length === 0) return;

  const { service, organization_address } = pictured[0];
  const rows = await readIn(
    pictured.map(({ address }) => address),
    (addresses) =>
      client
        .from("contacts_addresses")
        .select("address, extra")
        .eq("organization_id", holder.organization_id)
        .eq("service", service)
        .eq("organization_address", organization_address)
        .in("address", addresses)
        .throwOnError(),
  );
  const held = new Map(rows.map((row) => [row.address, profileOf(row)]));

  for (const contact of pictured) {
    const profile = await withStoredPicture(
      client,
      holder,
      profileOf(contact)!,
      held.get(contact.address),
    );
    contact.extra = { ...contact.extra, profile };
  }
}
