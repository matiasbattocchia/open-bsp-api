import * as log from "./logger.ts";

/**
 * A login's scopes, told apart by who is asked for them. A service grants one
 * its app isn't approved for to test accounts alone (Meta's: those with a role
 * on the app), so a deployment names those in `<SERVICE>_TEST_SCOPES`, comma
 * separated: a test account's login asks for them too, and any other for the
 * rest. With none named, every login asks for them all, which is enough for
 * who connects only accounts of their own.
 */
export function splitScopes(
  all: readonly string[],
  named = "",
): { scopes: string[]; test_scopes: string[] } {
  const test = named.split(",").map((scope) => scope.trim()).filter(Boolean);
  const unknown = test.filter((scope) => !all.includes(scope));

  // A misspelled one is asked of everyone.
  if (unknown.length) {
    log.warn("Test scopes that no login asks for", { unknown });
  }

  return {
    scopes: all.filter((scope) => !test.includes(scope)),
    test_scopes: all.filter((scope) => test.includes(scope)),
  };
}

/**
 * What a login asked an account for. What it granted counts: a test account
 * is asked for more than its requested_scopes say. None known for an account
 * whose login kept neither.
 */
export function askedScopes(
  { requested_scopes, scopes }: {
    requested_scopes?: string[];
    scopes?: string[];
  },
): string[] | undefined {
  return requested_scopes || scopes
    ? [...new Set([...(requested_scopes ?? []), ...(scopes ?? [])])]
    : undefined;
}
