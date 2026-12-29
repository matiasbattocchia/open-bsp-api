import * as log from "../_shared/logger.ts";
import { ACCOUNTS_AT_ONCE, allSettledLimited } from "../_shared/concurrency.ts";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import {
  canConnect,
  isQuotaError,
  markNewScopes,
  readFirstMetrics,
  recordRefusedConnection,
  sameExcept,
} from "../_shared/connections.ts";
import {
  ensureFreshToken,
  ensureWebhooks,
  exchangeCode,
  flagExpiredToken,
  getProfile,
  isDeadToken,
  refreshToken,
  revokeToken,
  SCOPES,
  type TikTokProfile,
  tokenFields,
} from "../_shared/tiktok.ts";
import { askedScopes } from "../_shared/scopes.ts";
import { storePicture } from "../_shared/media.ts";
import type {
  createClient,
  TikTokOrganizationAddressExtra,
} from "../_shared/supabase.ts";
import type {
  OrganizationAddressIssue,
  OrganizationAddressVault,
} from "../_shared/types/extra_types.ts";

// The cron sweeps every 4 hours; a token within this window of expiring is
// renewed on the sweep before, with hours to spare.
const REFRESH_WINDOW_MS = 8 * 60 * 60 * 1000; // 8 hours

// A profile is read again once a day, on the first sweep after it is due.
const PROFILE_TTL_MS = 24 * 60 * 60 * 1000;

type Client = ReturnType<typeof createClient>;

export type TikTokLoginPayload = {
  code: string;
  redirect_uri: string;
  organization_id: string;
  /**
   * Optional: connects the account as this member's PERSONAL channel — the
   * address row carries it, scoping its conversations to that member alone.
   * Absent is the org's shared inbox.
   */
  agent_id?: string;
  /** The onboarding link this signup came through; absent in the app. */
  onboarding_token_id?: string;
};

/**
 * Runs the TikTok account holder authorization end to end and persists the
 * connected account into organizations_addresses, keyed by its open_id.
 */
export async function performTikTokLogin(
  client: Client,
  payload: TikTokLoginPayload,
) {
  if (!payload.code) {
    throw new HTTPException(400, { message: "Missing 'code' body param!" });
  }

  if (!payload.redirect_uri) {
    throw new HTTPException(400, {
      message: "Missing 'redirect_uri' body param!",
    });
  }

  if (!payload.organization_id) {
    throw new HTTPException(400, {
      message: "Missing 'organization_id' body param!",
    });
  }

  // Attached to every step log so concurrent onboardings can be told apart in
  // stdout.
  const ctx = { organization_id: payload.organization_id };

  log.info("Step 1: Exchange the code for tokens", ctx);
  const token = await exchangeCode(payload.code, payload.redirect_uri);
  const open_id = token.open_id;

  if (
    !(await canConnect(client, payload.organization_id, "tiktok", {
      address: open_id,
    }))
  ) {
    await recordRefusedConnection(
      client,
      payload.organization_id,
      "tiktok",
      open_id,
    );
    // The grant is of no use to anyone now; leave nothing authorized at
    // TikTok for an account not connected here.
    await revokeToken(token.access_token).catch((error) =>
      log.warn("Could not revoke a refused TikTok grant", error)
    );
    throw new HTTPException(402, {
      message: "Usage limit reached for organizations_addresses",
    });
  }

  // Best-effort: the profile is how the account reads in the app, not what
  // makes it work, and reading it takes a scope the grant may lack.
  log.info("Step 2: Fetch the connected account's profile", ctx);
  const profile = await getProfile(open_id, token.access_token).catch(
    (error) => {
      log.warn("Could not fetch the TikTok profile", error);
    },
  );

  const tokens = tokenFields(token);
  const extra: TikTokOrganizationAddressExtra = {
    open_id,
    ...(profile
      ? await profileExtra(client, payload.organization_id, open_id, profile)
      : {}),
    ...tokens.extra,
    requested_scopes: SCOPES,
    new_scopes: [],
    onboarding_token_id: payload.onboarding_token_id ?? null,
  };

  log.info("Persisting TikTok account data", ctx);
  const { data: rows, error } = await client
    .from("organizations_addresses")
    .upsert({
      service: "tiktok",
      address: open_id,
      organization_id: payload.organization_id,
      agent_id: payload.agent_id ?? null,
      status: "connected",
      // A fresh login is what an expired authorization was waiting for.
      issue: null,
      extra,
      vault: tokens.vault,
    })
    .select();

  if (error) {
    // The check above passed, but another account connected in between.
    if (isQuotaError(error)) {
      await recordRefusedConnection(
        client,
        payload.organization_id,
        "tiktok",
        open_id,
      );
      throw new HTTPException(402, { message: error.message, cause: error });
    }

    throw new HTTPException(500, {
      message: "Could not persist TikTok account data",
      cause: error,
    });
  }

  // A reconnect that changes nothing but the token leaves the row as it was
  // (skip_unchanged) and returns none; the token is stored all the same.
  const data = rows?.[0] ?? (await client
    .from("organizations_addresses")
    .select()
    .eq("organization_id", payload.organization_id)
    .eq("service", "tiktok")
    .eq("address", open_id)
    .single()
    .throwOnError()).data;

  log.info("Account connected", ctx);

  // The app's webhooks bring the account's messages and comments: the first
  // account connected points them here, when they point nowhere yet.
  await ensureWebhooks().catch((error) =>
    log.warn("Could not check the TikTok webhooks", error)
  );

  // Record the connection to public.logs (best-effort) so the org's
  // tech-provider sees good events too, not just failures.
  await client.from("logs").insert({
    organization_id: payload.organization_id,
    organization_address: data.address,
    category: "login",
    service: "tiktok",
    level: "info",
    message: "TikTok account connected",
  });

  if (extra.scopes?.includes("user.insights")) {
    await readFirstMetrics(client, "tiktok", payload.organization_id, open_id);
  }

  return data;
}

/**
 * Marks the accounts the login asks more of now than when they connected (see
 * markNewScopes).
 */
export function markNewTikTokScopes(client: Client) {
  return markNewScopes(client, "tiktok", (extra) => ({
    asking: SCOPES,
    asked: askedScopes(extra as TikTokOrganizationAddressExtra),
  }));
}

/**
 * Refreshes access tokens near expiry. Invoked by the cron (service-role
 * authenticated). One failed account does not abort the rest.
 */
export async function refreshTokens(client: Client) {
  const { data: rows } = await client
    .from("organizations_addresses")
    .select("organization_id, address, extra, decrypted_vault")
    .eq("service", "tiktok")
    .eq("status", "connected")
    .throwOnError();

  const now = Date.now();
  let refreshed = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of rows) {
    const extra = (row.extra ?? {}) as TikTokOrganizationAddressExtra;

    const expiresAt = extra.token_expires_at
      ? Date.parse(extra.token_expires_at)
      : 0;

    const vault = row.decrypted_vault as OrganizationAddressVault | null;

    if (!vault?.refresh_token || expiresAt - now > REFRESH_WINDOW_MS) {
      skipped++;
      continue;
    }

    try {
      await ensureFreshToken(client, row, REFRESH_WINDOW_MS);

      refreshed++;
    } catch (error) {
      failed++;

      const message = error instanceof Error ? error.message : String(error);
      log.error("Failed to refresh TikTok token", {
        organization_id: row.organization_id,
        address: row.address,
        error: message,
      });

      await client
        .from("logs")
        .insert({
          organization_id: row.organization_id,
          organization_address: row.address,
          category: "tiktok_token_refresh",
          service: "tiktok",
          level: "error",
          message,
        });
    }
  }

  log.info("TikTok token refresh summary", {
    total: rows.length,
    refreshed,
    failed,
    skipped,
  });

  return { total: rows.length, refreshed, failed, skipped };
}

/**
 * The account as its profile says it now: its names and bio, and its picture,
 * kept in storage. What the profile does not say is written empty, so a bio
 * or a picture taken down goes; a picture that could not be stored is left
 * out, and the one before stays.
 */
async function profileExtra(
  client: Client,
  organization_id: string,
  open_id: string,
  profile: TikTokProfile,
): Promise<TikTokOrganizationAddressExtra> {
  const picture = profile.profile_image
    ? await storePicture(
      client,
      organization_id,
      "tiktok",
      open_id,
      profile.profile_image,
    )
    : "";

  return {
    username: profile.username,
    name: profile.display_name,
    biography: profile.bio_description ?? "",
    profile_picture_url: profile.profile_image ?? "",
    ...(picture !== undefined && { picture }),
    profile_read_at: new Date().toISOString(),
  };
}

/**
 * Reads again the profile of every connected account not read, or found
 * changed, within a day (a read finding it as it was writes nothing) — what
 * it calls itself, its bio, its picture — so the app shows the account
 * as TikTok does. Run by the cron after the token refresh. An authorization
 * proved dead flags the account; any other failure waits for the next run.
 */
export async function readProfiles(client: Client) {
  const { data: rows } = await client
    .from("organizations_addresses")
    .select("organization_id, address, extra, issue, decrypted_vault")
    .eq("service", "tiktok")
    .eq("status", "connected")
    .throwOnError();

  const due = rows.filter((row) => {
    const extra = (row.extra ?? {}) as TikTokOrganizationAddressExtra;
    const issue = row.issue as OrganizationAddressIssue | null;
    const readAt = extra.profile_read_at
      ? Date.parse(extra.profile_read_at)
      : 0;
    const vault = row.decrypted_vault as OrganizationAddressVault | null;
    return vault?.refresh_token && issue?.reason !== "expired" &&
      Date.now() - readAt >= PROFILE_TTL_MS;
  });

  const results = await allSettledLimited(
    due,
    ACCOUNTS_AT_ONCE,
    async (row) => {
      try {
        const access_token = await ensureFreshToken(client, row);
        const profile = await getProfile(row.address, access_token);
        const extra = await profileExtra(
          client,
          row.organization_id,
          row.address,
          profile,
        );

        // The picture's link changes with each read (TikTok signs it anew);
        // the stored picture is what says it changed.
        if (
          !sameExcept(row.extra as Record<string, unknown> | null, extra, [
            "profile_read_at",
            "profile_picture_url",
          ])
        ) {
          await client
            .from("organizations_addresses")
            .update({ extra })
            .eq("organization_id", row.organization_id)
            .eq("service", "tiktok")
            .eq("address", row.address)
            .throwOnError();
        }
      } catch (error) {
        log.warn("Could not read the TikTok account's profile", {
          organization_id: row.organization_id,
          address: row.address,
          error: error instanceof Error ? error.message : String(error),
        });

        if (isDeadToken(error)) {
          await flagExpiredToken(client, row.organization_id, row.address);
        }

        throw error;
      }
    },
  );

  const failed = results.filter((r) => r.status === "rejected").length;
  return { due: due.length, read: due.length - failed, failed };
}

/**
 * Disconnects an account: revokes the app's authorization at TikTok
 * (best-effort), marks the address disconnected and clears its tokens — a
 * reconnect goes through TikTok's authorization again.
 */
export async function disconnect(
  client: Client,
  payload: { organization_id: string; open_id: string },
) {
  const { organization_id, open_id } = payload;

  const { data: row } = await client
    .from("organizations_addresses")
    .select("extra, decrypted_vault")
    .eq("organization_id", organization_id)
    .eq("service", "tiktok")
    .eq("address", open_id)
    .single()
    .throwOnError();

  const current = (row.extra ?? {}) as TikTokOrganizationAddressExtra;
  const vault = (row.decrypted_vault ?? {}) as OrganizationAddressVault;

  if (vault.access_token) {
    try {
      // Revoking takes a live access token; a lapsed one is renewed just for
      // it.
      const lapsed = !current.token_expires_at ||
        Date.parse(current.token_expires_at) <= Date.now();
      const token = lapsed && vault.refresh_token
        ? (await refreshToken(vault.refresh_token)).access_token
        : vault.access_token;

      await revokeToken(token);
    } catch (error) {
      log.warn("Could not revoke the TikTok authorization on disconnect", {
        organization_id,
        open_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Read apart: an account already so is left as it is (skip_unchanged) and
  // returns no row.
  await client
    .from("organizations_addresses")
    .update({ status: "disconnected", vault: null })
    .eq("organization_id", organization_id)
    .eq("service", "tiktok")
    .eq("address", open_id)
    .throwOnError();

  const { data } = await client
    .from("organizations_addresses")
    .select()
    .eq("organization_id", organization_id)
    .eq("service", "tiktok")
    .eq("address", open_id)
    .single()
    .throwOnError();

  return data;
}
