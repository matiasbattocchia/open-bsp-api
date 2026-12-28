import { deepStrictEqual } from "node:assert/strict";
import { describeIssue } from "./account_issue.ts";

const APP = "https://app.example";

const telegram = (reason: string, extra: unknown) =>
  describeIssue(
    "Acme",
    {
      service: "telegram",
      address: "777000111",
      agent_id: null,
      extra,
      issue: { reason },
    } as Parameters<typeof describeIssue>[1],
    APP,
  );

Deno.test("a Telegram account is named by its number, or by its id as one", () => {
  const { subject } = telegram("logged_out", { phone_number: "5491155551234" });
  deepStrictEqual(subject.includes("+5491155551234"), true);

  const nameless = telegram("logged_out", {});
  deepStrictEqual(nameless.subject.includes("777000111"), true);
  deepStrictEqual(nameless.subject.includes("+777000111"), false);
});

Deno.test("Telegram's word on an account is told as its own", () => {
  const told = Object.fromEntries(
    ["logged_out", "banned", "restricted"].map((reason) => {
      const { lead, lines, reconnect, action } = telegram(reason, {});
      deepStrictEqual(
        /WhatsApp|Meta|phone/.test([...lead, ...lines].join(" ")),
        false,
      );
      deepStrictEqual(action.url, `${APP}/integrations/telegram/777000111`);
      // a frozen account is still connected
      return [reason, { disconnected: lead.length > 0, reconnect }];
    }),
  );
  deepStrictEqual(told, {
    logged_out: { disconnected: true, reconnect: true },
    banned: { disconnected: true, reconnect: false },
    restricted: { disconnected: false, reconnect: false },
  });
});
