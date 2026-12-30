import { deepStrictEqual } from "node:assert/strict";
import {
  type BridgedService,
  containerType,
  isPhone,
  isWhatsAppBot,
} from "./bridge.ts";

Deno.test("a chat's address says whether it is a group", () => {
  const kinds: [BridgedService, string, string | undefined][] = [
    ["whatsapp-web", "5491155551234", undefined],
    ["whatsapp-web", "98765432101234@lid", undefined],
    ["whatsapp-web", "120363012345678901@g.us", "group"],
    ["whatsapp-web", "status@broadcast", "broadcast"],
    ["telegram", "777000111", undefined],
    // a basic group; a supergroup or a channel
    ["telegram", "-4123456789", "group"],
    ["telegram", "-1001234567890", "group"],
    // somebody the account wrote to first by these
    ["telegram", "+5491155551234", undefined],
    ["telegram", "@ana", undefined],
  ];

  for (const [service, address, kind] of kinds) {
    deepStrictEqual([address, containerType(service, address)], [
      address,
      kind,
    ]);
  }
});

Deno.test("digits are a phone number on WhatsApp Web, and an id on Telegram", () => {
  deepStrictEqual(isPhone("whatsapp-web", "5491155551234"), true);
  deepStrictEqual(isPhone("whatsapp-web", "98765432101234@lid"), false);
  deepStrictEqual(isPhone("telegram", "777000111"), false);
});

Deno.test("WhatsApp's own bots are told by their server or their number", () => {
  const bots = ["867051314767696@bot", "13135550002", "13165550012"];
  const others = [
    "5491155551234",
    "98765432101234@lid",
    "120363012345678901@g.us",
    // a number that only starts as theirs do
    "131355500021",
    "13135540002",
  ];

  deepStrictEqual(bots.filter((address) => !isWhatsAppBot(address)), []);
  deepStrictEqual(others.filter(isWhatsAppBot), []);
});
