import * as log from "../_shared/logger.ts";
import { ACCOUNTS_AT_ONCE, allSettledLimited } from "../_shared/concurrency.ts";
import { flagExpiredToken } from "../_shared/instagram.ts";
import { graphReason } from "../_shared/graph.ts";
import { storePicture } from "../_shared/media.ts";
import { HTTPException } from "jsr:@hono/hono/http-exception";
import { ContentfulStatusCode } from "jsr:@hono/hono/utils/http-status";
import { decodeBase64Url } from "@std/encoding/base64url";
import {
  canConnect,
  clearDeadToken,
  isQuotaError,
  markNewScopes,
  readFirstMetrics,
  recordRefusedConnection,
  sameExcept,
} from "../_shared/connections.ts";
import { askedScopes, splitScopes } from "../_shared/scopes.ts";
import type {
  createClient,
  InstagramOrganizationAddressExtra,
} from "../_shared/supabase.ts";
import type {
  OrganizationAddressIssue,
  OrganizationAddressVault,
} from "../_shared/types/extra_types.ts";

const API_VERSION = "v25.0";
// Instagram Business Login uses the Instagram app's own ID/secret, which differ
// from the Facebook app credentials (META_APP_*). They also sign the deauthorize
// / data-deletion signed_request callbacks.
const APP_ID = Deno.env.get("INSTAGRAM_APP_ID");
const APP_SECRET = Deno.env.get("INSTAGRAM_APP_SECRET");

// Webhook fields we subscribe each connected account to: its DMs, and the
// comments on its posts and reels when it granted us those.
const MESSAGING_FIELDS = [
  "messages",
  "messaging_postbacks",
  "messaging_seen",
  "message_reactions",
  "messaging_referral",
];
const COMMENTS_SCOPE = "instagram_business_manage_comments";
const INSIGHTS_SCOPE = "instagram_business_manage_insights";

// OAuth scopes requested during Instagram Business Login. COMMENTS_SCOPE hears
// of comments and answers them in public or in private; content_publish
// publishes posts, reels and stories; INSIGHTS_SCOPE reads their metrics and
// the account's. INSTAGRAM_TEST_SCOPES leaves some to test accounts: Meta
// grants one the app isn't approved for only to accounts with a role on it.
const { scopes: SCOPES, test_scopes: TEST_SCOPES } = splitScopes(
  [
    "instagram_business_basic",
    "instagram_business_manage_messages",
    COMMENTS_SCOPE,
    "instagram_business_content_publish",
    INSIGHTS_SCOPE,
  ],
  Deno.env.get("INSTAGRAM_TEST_SCOPES"),
);
export { TEST_SCOPES };

// Refresh long-lived tokens once they are within this window of expiring.
const REFRESH_WINDOW_MS = 10 * 24 * 60 * 60 * 1000; // 10 days

// The sweep runs daily: a profile read a day ago, less an hour's slack for
// yesterday's run, is read again.
const PROFILE_TTL_MS = 23 * 60 * 60 * 1000;

type Client = ReturnType<typeof createClient>;

/**
 * Resolves the Instagram app credentials, mirroring whatsapp-management: a
 * single Meta app is the common case, but `META_APP_ID`/`META_APP_SECRET` may
 * hold several pipe-separated values for multi-app setups.
 */
function resolveAppCredentials(
  application_id?: string,
): { app_id: string; app_secret: string } {
  if (!APP_ID || !APP_SECRET) {
    throw new HTTPException(401, {
      message:
        "INSTAGRAM_APP_ID or INSTAGRAM_APP_SECRET environment variable not set",
    });
  }

  const ids = APP_ID.split("|");
  const secrets = APP_SECRET.split("|");

  if (ids.length !== secrets.length) {
    throw new HTTPException(500, {
      message:
        "INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET environment variables must have the same number of elements, separated by '|'",
    });
  }

  let idIndex = 0;

  if (application_id) {
    idIndex = ids.indexOf(application_id);

    if (idIndex === -1) {
      throw new HTTPException(500, {
        message:
          `Could not find application id '${application_id}' in INSTAGRAM_APP_ID environment variable`,
      });
    }
  }

  return { app_id: ids[idIndex], app_secret: secrets[idIndex] };
}

/**
 * Instagram's refusal as an HTTPException: what we tried, then what Instagram
 * said, its answer kept as the cause.
 */
async function refusal(
  response: Response,
  message: string,
): Promise<HTTPException> {
  const cause = await response.json().catch(() => ({}));
  const reason = graphReason(cause);

  return new HTTPException(response.status as ContentfulStatusCode, {
    message: reason ? `${message}: ${reason}` : message,
    cause,
  });
}

/** An account's token as a header: in a URL, an error would print it. */
function bearer(access_token: string) {
  return { Authorization: `Bearer ${access_token}` };
}

type ShortLivedToken = {
  access_token: string;
  user_id: string | number;
  permissions?: string[] | string;
};

// Step 1: exchange the authorization code for a short-lived token.
async function exchangeCodeForShortLivedToken(
  app_id: string,
  app_secret: string,
  code: string,
  redirect_uri: string,
): Promise<ShortLivedToken> {
  const response = await fetch("https://api.instagram.com/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: app_id,
      client_secret: app_secret,
      grant_type: "authorization_code",
      redirect_uri,
      code,
    }),
  });

  if (!response.ok) {
    throw await refusal(
      response,
      "Could not exchange code for a short-lived token",
    );
  }

  // Instagram returns either the flat `{ access_token, user_id, permissions }`
  // or a wrapped `{ data: [{ ... }] }`. Normalize both.
  const raw = (await response.json()) as
    & { data?: ShortLivedToken[] }
    & Partial<ShortLivedToken>;

  const entry = raw.data?.[0];
  const access_token = entry?.access_token ?? raw.access_token;
  const user_id = entry?.user_id ?? raw.user_id;
  const permissions = entry?.permissions ?? raw.permissions;

  if (!access_token || user_id === undefined) {
    throw new HTTPException(502, {
      message: "Unexpected short-lived token exchange response",
      cause: raw,
    });
  }

  return { access_token, user_id, permissions };
}

type LongLivedToken = {
  access_token: string;
  token_type: string;
  expires_in: number; // seconds (~60 days)
};

// Step 2: exchange the short-lived token for a 60-day long-lived token.
async function exchangeForLongLivedToken(
  app_secret: string,
  short_lived_token: string,
): Promise<LongLivedToken> {
  const url = new URL("https://graph.instagram.com/access_token");
  url.searchParams.set("grant_type", "ig_exchange_token");
  url.searchParams.set("client_secret", app_secret);
  url.searchParams.set("access_token", short_lived_token);

  const response = await fetch(url);

  if (!response.ok) {
    throw await refusal(response, "Could not exchange for a long-lived token");
  }

  return await response.json();
}

type InstagramAccount = {
  user_id: string;
  id?: string; // older field name; `user_id` is the current one
  username?: string;
  name?: string;
  biography?: string;
  profile_picture_url?: string;
};

// Step 3: fetch the connected account's id and profile fields.
async function getInstagramAccount(
  access_token: string,
): Promise<InstagramAccount> {
  const url = new URL(`https://graph.instagram.com/${API_VERSION}/me`);
  url.searchParams.set(
    "fields",
    "user_id,username,name,biography,profile_picture_url",
  );

  const response = await fetch(url, { headers: bearer(access_token) });

  if (!response.ok) {
    throw await refusal(response, "Could not fetch Instagram account data");
  }

  const account = (await response.json()) as InstagramAccount;
  // `/me` may return `id` instead of `user_id` depending on the field set.
  return { ...account, user_id: account.user_id || account.id || "" };
}

// Step 4: subscribe the account to webhooks. Comments only when it granted
// them, or when the grant did not say: the field needs that permission, and a
// refused subscription fails the whole login.
async function subscribeToWebhooks(
  access_token: string,
  scopes: string[],
): Promise<boolean> {
  const url = new URL(
    `https://graph.instagram.com/${API_VERSION}/me/subscribed_apps`,
  );
  const comments = scopes.length === 0 || scopes.includes(COMMENTS_SCOPE);
  url.searchParams.set(
    "subscribed_fields",
    [...MESSAGING_FIELDS, ...(comments ? ["comments"] : [])].join(","),
  );

  const response = await fetch(url, {
    method: "POST",
    headers: bearer(access_token),
  });

  if (!response.ok) {
    throw await refusal(
      response,
      "Could not subscribe the account to webhooks",
    );
  }

  return (await response.json()).success;
}

async function unsubscribeFromWebhooks(access_token: string): Promise<boolean> {
  const url = new URL(
    `https://graph.instagram.com/${API_VERSION}/me/subscribed_apps`,
  );

  const response = await fetch(url, {
    method: "DELETE",
    headers: bearer(access_token),
  });

  if (!response.ok) {
    throw await refusal(
      response,
      "Could not unsubscribe the account from webhooks",
    );
  }

  return (await response.json()).success;
}

/**
 * Trades a long-lived token for a fresh one. The token goes in the query
 * string: this endpoint reads a Bearer header to reject a dead token, but
 * answers a live one "The parameter access_token is required".
 */
async function refreshLongLivedToken(
  access_token: string,
): Promise<LongLivedToken> {
  const url = new URL("https://graph.instagram.com/refresh_access_token");
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", access_token);

  const response = await fetch(url);

  if (!response.ok) {
    throw await refusal(response, "Could not refresh the long-lived token");
  }

  return await response.json();
}

function normalizePermissions(
  permissions: ShortLivedToken["permissions"],
): string[] {
  if (Array.isArray(permissions)) return permissions;
  if (typeof permissions === "string" && permissions.length > 0) {
    return permissions.split(",");
  }
  return [];
}

/**
 * Builds the Instagram Business Login authorize URL. The frontend redirects the
 * user here; Instagram redirects back to `redirect_uri` with a `code`. `state`
 * should carry the onboarding token for CSRF protection. `test` is a test
 * account's login, asked for TEST_SCOPES too.
 */
export function buildAuthorizeUrl(
  redirect_uri: string,
  state?: string,
  application_id?: string,
  test = false,
): string {
  const { app_id } = resolveAppCredentials(application_id);
  const scopes = test ? [...SCOPES, ...TEST_SCOPES] : SCOPES;

  const url = new URL("https://www.instagram.com/oauth/authorize");
  url.searchParams.set("client_id", app_id);
  url.searchParams.set("redirect_uri", redirect_uri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(","));
  if (state) url.searchParams.set("state", state);

  return url.toString();
}

export type InstagramLoginPayload = {
  code: string;
  redirect_uri: string;
  organization_id: string;
  application_id?: string;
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
 * Runs the Instagram Business Login flow end to end and persists the connected
 * account into organizations_addresses. Mirrors whatsapp-management's
 * performEmbeddedSignup.
 */
export async function performInstagramLogin(
  client: Client,
  payload: InstagramLoginPayload,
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

  const { app_id, app_secret } = resolveAppCredentials(payload.application_id);

  // Attached to every step log so concurrent onboardings can be told apart in
  // stdout.
  const ctx = { organization_id: payload.organization_id };

  log.info("Step 1: Exchange the code for a short-lived token", ctx);
  const shortLived = await exchangeCodeForShortLivedToken(
    app_id,
    app_secret,
    payload.code,
    payload.redirect_uri,
  );

  log.info(
    "Step 2: Exchange the short-lived token for a long-lived token",
    ctx,
  );
  const longLived = await exchangeForLongLivedToken(
    app_secret,
    shortLived.access_token,
  );

  log.info("Step 3: Fetch the connected account's profile", ctx);
  const account = await getInstagramAccount(longLived.access_token);

  // Before anything changes at Meta: the account is known now, and a refusal
  // after step 4 would leave it sending webhooks to an account not connected
  // here.
  if (
    !(await canConnect(client, payload.organization_id, "instagram", {
      address: account.user_id || String(shortLived.user_id),
    }))
  ) {
    await recordRefusedConnection(
      client,
      payload.organization_id,
      "instagram",
      account.user_id || String(shortLived.user_id),
    );
    throw new HTTPException(402, {
      message: "Usage limit reached for organizations_addresses",
    });
  }

  log.info("Step 4: Subscribe the account to webhooks", ctx);
  await subscribeToWebhooks(
    longLived.access_token,
    normalizePermissions(shortLived.permissions),
  );

  const ig_user_id = account.user_id || String(shortLived.user_id);
  const now = Date.now();

  const extra: InstagramOrganizationAddressExtra = {
    ig_user_id,
    ...await profileExtra(client, payload.organization_id, {
      ...account,
      user_id: ig_user_id,
    }),
    token_expires_at: new Date(now + longLived.expires_in * 1000)
      .toISOString(),
    token_refreshed_at: new Date(now).toISOString(),
    scopes: normalizePermissions(shortLived.permissions),
    requested_scopes: SCOPES,
    new_scopes: [],
    onboarding_token_id: payload.onboarding_token_id ?? null,
  };

  log.info("Persisting Instagram account data", ctx);
  const { data: rows, error } = await client
    .from("organizations_addresses")
    .upsert({
      service: "instagram",
      address: ig_user_id,
      organization_id: payload.organization_id,
      agent_id: payload.agent_id ?? null,
      status: "connected",
      // A fresh login is what an expired token was waiting for.
      issue: null,
      extra,
      vault: {
        access_token: longLived.access_token,
      } satisfies OrganizationAddressVault,
    })
    .select();

  if (error) {
    // The check above passed, but another account connected in between.
    if (isQuotaError(error)) {
      await recordRefusedConnection(
        client,
        payload.organization_id,
        "instagram",
        ig_user_id,
      );
      throw new HTTPException(402, { message: error.message, cause: error });
    }

    throw new HTTPException(500, {
      message: "Could not persist Instagram account data",
      cause: error,
    });
  }

  // A reconnect that changes nothing but the token leaves the row as it was
  // (skip_unchanged) and returns none; the token is stored all the same.
  const data = rows?.[0] ?? (await client
    .from("organizations_addresses")
    .select()
    .eq("organization_id", payload.organization_id)
    .eq("service", "instagram")
    .eq("address", ig_user_id)
    .single()
    .throwOnError()).data;

  log.info("Account connected", ctx);

  // Record the connection to public.logs (best-effort) so the org's
  // tech-provider sees good events too, not just failures.
  await client.from("logs").insert({
    organization_id: payload.organization_id,
    organization_address: data.address,
    category: "login",
    service: "instagram",
    level: "info",
    message: "Instagram account connected",
  });

  if (extra.scopes?.includes(INSIGHTS_SCOPE)) {
    await readFirstMetrics(
      client,
      "instagram",
      payload.organization_id,
      ig_user_id,
    );
  }

  return data;
}

/**
 * Marks the accounts the login asks more of now than when they connected (see
 * markNewScopes).
 */
export function markNewInstagramScopes(client: Client) {
  return markNewScopes(client, "instagram", (extra) => ({
    asking: SCOPES,
    asked: askedScopes(extra as InstagramOrganizationAddressExtra),
  }));
}

/**
 * Refreshes long-lived tokens that are near expiry. Invoked by the daily cron
 * (service-role authenticated). One failed account does not abort the rest.
 */
export async function refreshTokens(client: Client) {
  const { data: rows } = await client
    .from("organizations_addresses")
    .select("organization_id, address, service, extra, decrypted_vault")
    .eq("service", "instagram")
    .eq("status", "connected")
    .throwOnError();

  const now = Date.now();
  let refreshed = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of rows) {
    if (row.service !== "instagram") continue; // narrow the union

    const extra = (row.extra ?? {}) as InstagramOrganizationAddressExtra;
    const token = (row.decrypted_vault as OrganizationAddressVault | null)
      ?.access_token;

    if (!token) {
      skipped++;
      continue;
    }

    const expiresAt = extra.token_expires_at
      ? Date.parse(extra.token_expires_at)
      : 0;

    // Only refresh when within the window (or expiry unknown).
    if (extra.token_expires_at && expiresAt - now > REFRESH_WINDOW_MS) {
      skipped++;
      continue;
    }

    try {
      const longLived = await refreshLongLivedToken(token);

      await client
        .from("organizations_addresses")
        .update({
          extra: {
            token_expires_at: new Date(now + longLived.expires_in * 1000)
              .toISOString(),
            token_refreshed_at: new Date(now).toISOString(),
          },
          vault: {
            access_token: longLived.access_token,
          } satisfies OrganizationAddressVault,
        })
        .eq("organization_id", row.organization_id)
        .eq("address", row.address)
        .throwOnError();

      // A token that refreshes is alive.
      await clearDeadToken(
        client,
        row.organization_id,
        "instagram",
        row.address,
      );

      refreshed++;
    } catch (error) {
      failed++;

      const message = error instanceof Error ? error.message : String(error);
      log.error("Failed to refresh Instagram token", {
        organization_id: row.organization_id,
        address: row.address,
        error: message,
      });

      // Only a refusal of the token itself (190) means a re-login: anything
      // else (a network error, Graph down) is tried again on the next sweep,
      // while the token still has days left.
      const cause = error instanceof HTTPException
        ? error.cause as { error?: { code?: number } } | undefined
        : undefined;

      if (cause?.error?.code === 190) {
        await flagExpiredToken(client, row.organization_id, row.address);
      }

      await client
        .from("logs")
        .insert({
          organization_id: row.organization_id,
          organization_address: row.address,
          category: "instagram_token_refresh",
          service: "instagram",
          level: "error",
          message,
        });
    }
  }

  log.info("Instagram token refresh summary", {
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
  account: InstagramAccount,
): Promise<InstagramOrganizationAddressExtra> {
  const picture = account.profile_picture_url
    ? await storePicture(
      client,
      organization_id,
      "instagram",
      account.user_id,
      account.profile_picture_url,
    )
    : "";

  return {
    username: account.username,
    name: account.name,
    biography: account.biography ?? "",
    profile_picture_url: account.profile_picture_url ?? "",
    ...(picture !== undefined && { picture }),
    profile_read_at: new Date().toISOString(),
  };
}

/**
 * Reads again the profile of every connected account not read, or found
 * changed, within a day (a read finding it as it was writes nothing) — what
 * it calls itself, its bio, its picture — so the app shows the account
 * as Instagram does. Run by the daily cron after the token refresh. A token
 * proved dead flags the account; any other failure waits for the next run.
 */
export async function readProfiles(client: Client) {
  const { data: rows } = await client
    .from("organizations_addresses")
    .select("organization_id, address, extra, issue, decrypted_vault")
    .eq("service", "instagram")
    .eq("status", "connected")
    .throwOnError();

  const due = rows.filter((row) => {
    const extra = (row.extra ?? {}) as InstagramOrganizationAddressExtra;
    const issue = row.issue as OrganizationAddressIssue | null;
    const readAt = extra.profile_read_at
      ? Date.parse(extra.profile_read_at)
      : 0;
    const vault = row.decrypted_vault as OrganizationAddressVault | null;
    return vault?.access_token && issue?.reason !== "expired" &&
      Date.now() - readAt >= PROFILE_TTL_MS;
  });

  const results = await allSettledLimited(
    due,
    ACCOUNTS_AT_ONCE,
    async (row) => {
      const { access_token } = row.decrypted_vault as OrganizationAddressVault;

      try {
        const account = await getInstagramAccount(access_token!);
        const extra = await profileExtra(client, row.organization_id, {
          ...account,
          user_id: row.address,
        });

        // The picture's link changes with each read (Instagram signs it
        // anew); the stored picture is what says it changed.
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
            .eq("service", "instagram")
            .eq("address", row.address)
            .throwOnError();
        }
      } catch (error) {
        log.warn("Could not read the Instagram account's profile", {
          organization_id: row.organization_id,
          address: row.address,
          error: error instanceof Error ? error.message : String(error),
        });

        const cause = error instanceof HTTPException
          ? error.cause as { error?: { code?: number } } | undefined
          : undefined;

        if (cause?.error?.code === 190) {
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
 * Disconnects an account: best-effort webhook unsubscribe, then marks the
 * address disconnected. Mirrors whatsapp-management's deleteSignup.
 */
export async function disconnect(
  client: Client,
  payload: { organization_id: string; ig_user_id: string },
) {
  const { organization_id, ig_user_id } = payload;

  const { data: row } = await client
    .from("organizations_addresses")
    .select("decrypted_vault")
    .eq("organization_id", organization_id)
    .eq("address", ig_user_id)
    .eq("service", "instagram")
    .single()
    .throwOnError();

  const token = (row.decrypted_vault as OrganizationAddressVault | null)
    ?.access_token;

  if (token) {
    try {
      await unsubscribeFromWebhooks(token);
    } catch (error) {
      log.warn("Could not unsubscribe Instagram webhooks during disconnect", {
        organization_id,
        ig_user_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // A reconnect issues a fresh token: the one held goes. Read apart, as an
  // account already so is left as it is (skip_unchanged) and returns no row.
  await client
    .from("organizations_addresses")
    .update({ status: "disconnected", vault: null })
    .eq("organization_id", organization_id)
    .eq("address", ig_user_id)
    .throwOnError();

  const { data } = await client
    .from("organizations_addresses")
    .select()
    .eq("organization_id", organization_id)
    .eq("address", ig_user_id)
    .single()
    .throwOnError();

  return data;
}

/**
 * Deletes an Instagram account in every organization that has it, its history
 * with it, for its owner's data deletion request; the IG-scoped `user_id` from
 * the signed request is the account's address. Each account is marked at once
 * and its history goes in the background (reap_data). Returns the request's
 * confirmation code, kept in the accounts: a request repeated while one is
 * under way gets the code of the first.
 */
export async function deleteInstagramData(
  client: Client,
  ig_user_id: string,
): Promise<string> {
  const { data: accounts } = await client
    .from("organizations_addresses")
    .select("deleted_at, extra")
    .eq("address", ig_user_id)
    .eq("service", "instagram")
    .throwOnError();

  const held = accounts
    .map((account) =>
      (account.extra as InstagramOrganizationAddressExtra | null)
        ?.deletion_code
    )
    .find((code) => code);
  const code = held ?? crypto.randomUUID();

  await client
    .from("organizations_addresses")
    .update({ extra: { deletion_code: code } })
    .eq("address", ig_user_id)
    .eq("service", "instagram")
    .throwOnError();

  await client
    .from("organizations_addresses")
    .delete()
    .eq("address", ig_user_id)
    .eq("service", "instagram")
    .throwOnError();

  return code;
}

/**
 * Where the data deletion request with this confirmation code stands:
 * `deleting` while an account it deleted still holds history, `deleted` once
 * none does, `unknown` when no account holds the code, which is also what a
 * request for an account never connected, or connected again since, comes to.
 */
export async function instagramDeletionStatus(
  client: Client,
  code: string,
): Promise<"deleting" | "deleted" | "unknown"> {
  const { data: accounts } = await client
    .from("organizations_addresses")
    .select("organization_id, address")
    .eq("service", "instagram")
    .eq("extra->>deletion_code", code)
    .not("deleted_at", "is", null)
    .throwOnError();

  if (!accounts.length) return "unknown";

  for (const account of accounts) {
    const { data: pending } = await client
      .rpc("account_has_data", {
        organization_id: account.organization_id,
        service: "instagram",
        address: account.address,
      })
      .throwOnError();
    if (pending) return "deleting";
  }

  return "deleted";
}

type SignedRequest = {
  user_id?: string;
  algorithm?: string;
  issued_at?: number;
};

/**
 * Parses and verifies a Meta `signed_request` (used by the deauthorize and data
 * deletion callbacks). The format is `<base64url(hmac)>.<base64url(payload)>`,
 * with the HMAC-SHA256 computed over the payload segment using the app secret.
 * Tries every configured app secret (multi-app `|` split). Returns null if the
 * signature does not verify.
 */
export async function parseSignedRequest(
  signedRequest: string,
): Promise<SignedRequest | null> {
  if (!APP_SECRET) {
    log.warn("INSTAGRAM_APP_SECRET environment variable not set");
    return null;
  }

  const [encodedSig, encodedPayload] = signedRequest.split(".");
  if (!encodedSig || !encodedPayload) return null;

  const encoder = new TextEncoder();
  const provided = decodeBase64Url(encodedSig);

  for (const secret of APP_SECRET.split("|")) {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const expected = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, encoder.encode(encodedPayload)),
    );

    if (expected.length !== provided.length) continue;

    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ provided[i];
    if (diff !== 0) continue;

    return JSON.parse(
      new TextDecoder().decode(decodeBase64Url(encodedPayload)),
    );
  }

  log.warn("signed_request signature did not verify against any app secret");
  return null;
}
