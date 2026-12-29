import type { SupabaseClient } from "@supabase/supabase-js";

type Row = {
  product: string;
  effective_at: string;
  pricing: { input?: number } | null;
  offered_for: string[];
};

/**
 * The provider of an agent on Chat Completions: the one it names in `api_url`.
 * One that names none, nor a model, nor has a key of its own, runs on
 * Anthropic, as the app's new agents do. With only a key or a model it is
 * undefined, which is OpenAI.
 */
export function agentProvider(
  { api_url, model }: { api_url?: string; model?: string },
  ownKey: string | undefined,
): string | undefined {
  return api_url || (ownKey || model ? undefined : "anthropic");
}

/**
 * The model an agent with none set answers with: its provider's first model
 * offered to agents on credits, cheapest input first, as the app picks it when
 * a provider is chosen (useCreditModels in the UI). A model leaves the list as
 * soon as a row that takes it away is scheduled. Undefined when the provider
 * offers none, as a custom URL doesn't.
 */
export async function defaultModel(
  client: SupabaseClient,
  provider: string | undefined,
): Promise<string | undefined> {
  if (!provider) return undefined;

  const { data } = await client
    .schema("billing")
    .from("costs")
    .select("product, effective_at, pricing, offered_for")
    .eq("provider", provider)
    .eq("unit", "tokens")
    .order("effective_at", { ascending: false })
    .throwOnError();

  const now = Date.now();
  const offered = (row: Row) =>
    !!row.pricing && row.offered_for.includes("agents");
  // Newest first, so the first row of a model in effect is its price.
  const current = new Map<string, Row>();
  const withdrawing = new Set<string>();

  for (const row of (data ?? []) as Row[]) {
    if (Date.parse(row.effective_at) > now) {
      if (!offered(row)) withdrawing.add(row.product);
    } else if (!current.has(row.product)) {
      current.set(row.product, row);
    }
  }

  const input = (row: Row) => row.pricing?.input ?? 0;

  return [...current.values()]
    .filter((row) => offered(row) && !withdrawing.has(row.product))
    .sort((a, b) =>
      input(a) - input(b) || a.product.localeCompare(b.product)
    )[0]?.product;
}
