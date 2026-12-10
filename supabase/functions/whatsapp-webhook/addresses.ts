import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../_shared/supabase.ts";
import { readIn } from "../_shared/in_list.ts";

/** A WhatsApp contact as a payload names them: a phone number when WhatsApp
 * sends one, and a BSUID, which it sends always. */
export type Identity = {
  phone?: string | null;
  bsuid?: string | null;
};

/** The address a contact is filed under, and which of their identifiers it is. */
export type AddressOf = (identity: Identity) => {
  address: string;
  address_type: "phone" | "bsuid";
} | undefined;

/**
 * Reads the account's address book for the contacts a payload names, and
 * answers the address each is filed under: the one the account already knows
 * them by, so a person stays one contact and one conversation whichever of
 * their identifiers a message carries. That is their phone number when it is
 * an address of the book; else their BSUID when it is; else the contact that
 * recorded that number as its WhatsApp ID, filed under the number the account
 * typed (whatsapp-dispatcher, or whatsapp-web-dispatcher for the bridge,
 * records it from a send's answer); else, for a
 * BSUID alone (a user with a username whose number WhatsApp hides), the
 * address of the contact that recorded that BSUID; and a contact the book
 * does not hold yet gets their phone number, or their BSUID without one.
 */
export async function addressBook(
  client: SupabaseClient<Database>,
  organization_id: string,
  organization_address: string,
  service: Database["public"]["Enums"]["service"],
  identities: Identity[],
): Promise<AddressOf> {
  const named = identities.flatMap(({ phone, bsuid }) =>
    [phone, bsuid].filter((id): id is string => !!id)
  );

  const book = (rows: { address: string }[] | null) =>
    new Set((rows ?? []).map((row) => row.address));

  const known = book(
    await readIn([...new Set(named)], (part) =>
      client
        .from("contacts_addresses")
        .select("address")
        .eq("organization_id", organization_id)
        .eq("organization_address", organization_address)
        .eq("service", service)
        .in("address", part)
        .throwOnError()),
  );

  // Numbers that are no address, of contacts whose BSUID is none either: the
  // contact that recorded one as its WhatsApp ID is filed under the number the
  // account typed.
  const unknown = [
    ...new Set(
      identities
        .filter(({ phone, bsuid }) =>
          phone && !known.has(phone) && !(bsuid && known.has(bsuid))
        )
        .map(({ phone }) => phone!),
    ),
  ];

  const typed = new Map<string, string>();

  const typedRows = await readIn(unknown, (part) =>
    client
      .from("contacts_addresses")
      .select("address, phone_number:extra->>phone_number")
      .eq("organization_id", organization_id)
      .eq("organization_address", organization_address)
      .eq("service", service)
      .in("extra->>phone_number", part)
      .order("address")
      .throwOnError());

  for (
    const row of typedRows as { address: string; phone_number: string }[]
  ) {
    if (!typed.has(row.phone_number)) {
      typed.set(row.phone_number, row.address);
    }
  }

  // BSUIDs that came alone and are no address: the contact that recorded one
  // is filed under their phone number.
  const alone = [
    ...new Set(
      identities
        .filter(({ phone, bsuid }) => !phone && bsuid && !known.has(bsuid))
        .map(({ bsuid }) => bsuid!),
    ),
  ];

  const recorded = new Map<string, string>();

  const recordedRows = await readIn(alone, (part) =>
    client
      .from("contacts_addresses")
      .select("address, bsuid:extra->>bsuid")
      .eq("organization_id", organization_id)
      .eq("organization_address", organization_address)
      .eq("service", service)
      .in("extra->>bsuid", part)
      .throwOnError());

  for (const row of recordedRows as { address: string; bsuid: string }[]) {
    recorded.set(row.bsuid, row.address);
  }

  return ({ phone, bsuid }) => {
    const address = (phone && known.has(phone) && phone) ||
      (bsuid && known.has(bsuid) && bsuid) ||
      (phone && (typed.get(phone) ?? phone)) ||
      (bsuid && (recorded.get(bsuid) ?? bsuid)) ||
      undefined;

    if (!address) return undefined;

    return { address, address_type: addressType(address) };
  };
}

/** Which identifier an address is: a BSUID is a country code and a period
 * before the rest, a phone number digits alone. */
export function addressType(address: string): "phone" | "bsuid" {
  return /^[A-Z]{2}\./.test(address) ? "bsuid" : "phone";
}

/** The contacts a change's value names, wherever it names them. */
export function identitiesOf(value: object): Identity[] {
  const named = value as {
    contacts?: { wa_id?: string; user_id?: string }[];
    messages?: { from?: string; from_user_id?: string }[];
    statuses?: { recipient_id?: string; recipient_user_id?: string }[];
    message_echoes?: { to?: string; to_user_id?: string }[];
    history?: {
      threads?: { context?: { wa_id?: string; user_id?: string } }[];
    }[];
    state_sync?: { contact?: { phone_number?: string; user_id?: string } }[];
  };

  return [
    ...(named.contacts ?? []).map((c) => ({
      phone: c.wa_id,
      bsuid: c.user_id,
    })),
    ...(named.messages ?? []).map((m) => ({
      phone: m.from,
      bsuid: m.from_user_id,
    })),
    ...(named.statuses ?? []).map((s) => ({
      phone: s.recipient_id,
      bsuid: s.recipient_user_id,
    })),
    ...(named.message_echoes ?? []).map((m) => ({
      phone: m.to,
      bsuid: m.to_user_id,
    })),
    ...(named.history ?? []).flatMap((h) =>
      (h.threads ?? []).map((t) => ({
        phone: t.context?.wa_id,
        bsuid: t.context?.user_id,
      }))
    ),
    ...(named.state_sync ?? []).map((i) => ({
      phone: i.contact?.phone_number,
      bsuid: i.contact?.user_id,
    })),
  ];
}
