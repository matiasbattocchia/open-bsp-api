// How a text whose formatting comes beside it, as entities, is written in the
// Markdown our rows hold.
import { deepStrictEqual } from "node:assert/strict";
import {
  entitiesToMarkdown,
  markdownToWhatsApp,
  type TextEntity,
} from "./markdown.ts";

/** An entity over the words it is of, in the text. */
type Over = [type: string, words: string, more?: Partial<TextEntity>];

const written = (text: string, ...over: Over[]) =>
  entitiesToMarkdown(
    text,
    over.map(([type, words, more]) => ({
      type,
      offset: text.indexOf(words),
      length: words.length,
      ...more,
    })),
  );

const SITE = "https://example.com/a";

for (
  const [name, text, over, expected] of [
    ["each mark", "one two three four", [
      ["bold", "one"],
      ["italic", "two"],
      ["strike", "three"],
      ["code", "four"],
    ], "**one** _two_ ~~three~~ `four`"],
    [
      "a link",
      "see the site",
      [["link", "the site", { url: SITE }]],
      `see [the site](${SITE})`,
    ],
    ["a link whose words are its address", SITE, [["link", SITE, {
      url: SITE,
    }]], SITE],
    ["a link with parentheses", "wiki", [["link", "wiki", {
      url: `${SITE}_(b)`,
    }]], `[wiki](${SITE}_%28b%29)`],
    ["a link whose words have brackets", "[1] note", [["link", "[1] note", {
      url: SITE,
    }]], `[1] note (${SITE})`],
    ["what has no mark", "one two three", [
      ["underline", "one"],
      ["spoiler", "two"],
      ["mention", "three"],
    ], "one two three"],
    [
      "blanks at the edges",
      "a bold  word",
      [["bold", " bold  "]],
      "a **bold**  word",
    ],
    ["only blanks", "a   b", [["bold", "   "]], "a   b"],
    ["one inside another", "bold and both", [
      ["italic", "both"],
      ["bold", "bold and both"],
    ], "**bold and _both_**"],
    [
      "two over the same words",
      "both",
      [["italic", "both"], ["bold", "both"]],
      "_**both**_",
    ],
    [
      "two that cross",
      "aa bb cc",
      [["bold", "aa bb"], ["italic", "bb cc"]],
      "**aa _bb_** _cc_",
    ],
    [
      "a mark over lines",
      "one\n\ntwo",
      [["bold", "one\n\ntwo"]],
      "**one**\n\n**two**",
    ],
    [
      "marks inside code",
      "a b c",
      [["code", "a b c"], ["bold", "b"]],
      "`a b c`",
    ],
    [
      "code inside bold",
      "run it now",
      [["bold", "run it now"], ["code", "it"]],
      "**run `it` now**",
    ],
    ["code with a backtick", "a`b", [["code", "a`b"]], "a`b"],
    [
      "italics in the middle of a word",
      "unbelievable",
      [["italic", "believ"]],
      "unbelievable",
    ],
    [
      "bold in the middle of a word",
      "unbelievable",
      [["bold", "believ"]],
      "un**believ**able",
    ],
    ["bold signs beside a letter", "a(b)c", [["bold", "(b)"]], "a(b)c"],
    ["a code block", "run:\nls -l\ndone", [["pre", "ls -l", {
      language: "sh",
    }]], "run:\n```sh\nls -l\n```\ndone"],
    [
      "a code block among words",
      "run ls now",
      [["pre", "ls"]],
      "run \n```\nls\n```\n now",
    ],
    [
      "two code blocks",
      "abcd",
      [["pre", "ab"], ["pre", "cd"]],
      "```\nab\n```\n```\ncd\n```",
    ],
    [
      "a language that is none",
      "x",
      [["pre", "x", { language: "a b`" }]],
      "```\nx\n```",
    ],
    ["a quote", "he said\nyes\nno\nand left", [["quote", "yes\nno"], [
      "bold",
      "no",
    ]], "he said\n> yes\n> **no**\nand left"],
    [
      "a quote with no newline after it",
      "yes and left",
      [["quote", "yes"]],
      "> yes\n and left",
    ],
    [
      "offsets past the text",
      "one",
      [["bold", "one", { length: 9 }]],
      "**one**",
    ],
    ["an emoji, two units long", "👍 one", [["bold", "one"]], "👍 **one**"],
    ["no entities", "2*3 _ ~x~\n", [], "2*3 _ ~x~\n"],
  ] as [string, string, Over[], string][]
) {
  Deno.test(`entities as Markdown: ${name}`, () => {
    deepStrictEqual(written(text, ...over), expected);
  });
}

Deno.test("two entities of a kind side by side are one", () => {
  deepStrictEqual(
    entitiesToMarkdown("abcdef", [
      { type: "bold", offset: 0, length: 3 },
      { type: "bold", offset: 3, length: 3 },
    ]),
    "**abcdef**",
  );
});

Deno.test("what is written is read again as Markdown", () => {
  const text = "Bold, italic and struck";
  deepStrictEqual(
    markdownToWhatsApp(
      written(text, ["bold", "Bold"], ["italic", "italic"], [
        "strike",
        "struck",
      ]),
    ),
    "*Bold*, _italic_ and ~struck~",
  );
});
