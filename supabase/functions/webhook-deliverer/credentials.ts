import type { createUnsecureClient } from "../_shared/supabase.ts";
import type { OrganizationAddressRow } from "../_shared/types/database_types.ts";
import type { Delivery } from "./index.ts";

type Client = ReturnType<typeof createUnsecureClient>;

type AccountData = Pick<
  OrganizationAddressRow,
  "organization_id" | "service" | "address" | "agent_id" | "extra" | "vault"
>;

/**
 * Puts each account's credentials in its `data.extra`, read from its vault as
 * the delivery goes out: so they never sit in webhook_deliveries, and they
 * are the latest. Never a member's personal account's (agent_id set), whose
 * credentials are the member's (see decrypted_vault).
 */
export async function withCredentials(
  client: Client,
  deliveries: Delivery[],
): Promise<Delivery[]> {
  const accountOf = (delivery: Delivery) =>
    delivery.entity === "organizations_addresses"
      ? delivery.data as AccountData
      : undefined;
  const keyOf = (account: AccountData) =>
    `${account.organization_id}|${account.service}|${account.address}`;

  const held = [
    ...new Map(
      deliveries
        .map(accountOf)
        .filter((account) => account?.vault && !account.agent_id)
        .map((account) => [keyOf(account!), account!]),
    ).values(),
  ];

  if (!held.length) return deliveries;

  const credentials = new Map(
    await Promise.all(held.map(async (account) => {
      const { data } = await client
        .from("organizations_addresses")
        .select("agent_id, decrypted_vault")
        .eq("organization_id", account.organization_id)
        .eq("service", account.service)
        .eq("address", account.address)
        .maybeSingle()
        .throwOnError();

      return [
        keyOf(account),
        data && !data.agent_id ? data.decrypted_vault : null,
      ] as const;
    })),
  );

  return deliveries.map((delivery) => {
    const account = accountOf(delivery);
    const vault = account && credentials.get(keyOf(account));
    if (!vault) return delivery;

    return {
      ...delivery,
      data: { ...account, extra: { ...account.extra, ...vault } },
    };
  });
}
