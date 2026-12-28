// A batch of a session's stream (contract 2), as our rows say what it says. The
// bridge says a text's formatting beside it where the platform keeps it there
// (Telegram's), and more of a person and of a message than OpenBSP keeps.
import * as log from "../_shared/logger.ts";
import { entitiesToMarkdown, type TextEntity } from "../_shared/markdown.ts";
import type { createUnsecureClient } from "../_shared/supabase.ts";
import type { Json } from "../_shared/db_types.ts";
import { readIn } from "../_shared/in_list.ts";
import type { Batch } from "./index.ts";

/** What says something: a message's content, the part it quotes, an edit. */
type Said = {
  text?: string;
  entities?: TextEntity[];
  mentions?: { address?: string; name?: string; username?: string }[];
  rich?: Json;
  quote?: Said;
};

/** A content with its formatting written into its text, as Markdown, and its
 * mentions as ours: each by the name in the text, without the @. The document a
 * message can also be (`rich`) is its text laid out once more. */
function readText<T extends Said>({ entities, rich: _rich, ...said }: T) {
  const { text, mentions, quote } = said as Said;

  return {
    ...said,
    ...(text && entities && { text: entitiesToMarkdown(text, entities) }),
    ...(mentions && {
      mentions: mentions.map(({ address, name = "", username = "" }) => ({
        ...(address && { address }),
        ...((name || username) && {
          name: (name || username).replace(/^@/, ""),
        }),
      })),
    }),
    ...(quote && {
      quote: {
        text: entitiesToMarkdown(quote.text ?? "", quote.entities ?? []),
      },
    }),
  };
}

/** The messages that revokes with no chat are of, by the id each is said by: the
 * message's without its chat, `tgd.<account>..<number>`. */
async function messagesOf(
  client: ReturnType<typeof createUnsecureClient>,
  organization_id: string,
  organization_address: string,
  chatless: string[],
): Promise<Map<string, string>> {
  const external_ids = await readIn(chatless, (ids) =>
    client
      .rpc("telegram_messages_numbered", {
        organization_id,
        organization_address,
        numbers: ids.map((id) => id.split(".").at(-1)!),
      })
      .throwOnError());

  return new Map(
    external_ids.map((id) => [id.replace(/\.[^.]*\.([^.]*)$/, "..$1"), id]),
  );
}

/** Reads a batch of the stream. */
export async function readBatch(
  client: ReturnType<typeof createUnsecureClient>,
  organization_id: string,
  batch: Batch,
): Promise<Batch> {
  const { organization_address } = batch;
  const messages = (batch.messages ?? []).flatMap((line) => {
    const { edited_at, ...message } = line;
    const { status } = message;

    // Nobody's: what a poll adds up to, which the platform says and no one
    // wrote. Taken for the account's, it would be sent.
    if (!message.sender_address && !status) {
      log.info("Stream message of nobody passed", {
        session: batch.session,
        external_id: message.external_id,
        kind: (message.content as { kind?: string } | null)?.kind,
      });
      return [];
    }

    return [{
      ...message,
      content: readText(message.content as Said) as Json,
      ...(status && {
        status: { ...status, ...(edited_at && { edited: edited_at }) },
      }),
    }];
  });

  const contacts = (batch.contacts ?? []).map(({ address, extra }) => {
    // Whose word a name is changes with no line to say so.
    const { saved: _saved, ...kept } = extra ?? {};
    return { address, extra: kept };
  });

  // Who wrote what is edited or deleted can go unsaid. Without them a change
  // lands on a message already stored, and is no row of its own.
  const edits = (batch.edits ?? []).map((edit) => {
    const { sender_address, conversation_address, file } = edit;
    return {
      ...readText(edit),
      conversation_address: sender_address ? conversation_address : undefined,
      file: sender_address ? file : undefined,
    };
  });

  const chatless = (batch.revokes ?? [])
    .filter((revoke) => !revoke.conversation_address)
    .map((revoke) => revoke.original_message_id);
  const named = chatless.length
    ? await messagesOf(client, organization_id, organization_address, chatless)
    : new Map<string, string>();

  const revokes = (batch.revokes ?? []).map((revoke) => {
    const { sender_address, conversation_address, original_message_id } =
      revoke;
    return {
      ...revoke,
      original_message_id: named.get(original_message_id) ??
        original_message_id,
      conversation_address: sender_address ? conversation_address : undefined,
    };
  });

  return { ...batch, messages, contacts, edits, revokes };
}
