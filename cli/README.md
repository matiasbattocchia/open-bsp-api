# @openbsp/cli

Read and answer your WhatsApp, Instagram, TikTok and Slack messages, and reach
the whole [OpenBSP](https://openbsp.dev) API, from the terminal: for you, your
scripts, and any agent with a shell.

```bash
npx @openbsp/cli login        # or: npm install -g @openbsp/cli
openbsp inbox                 # what people wrote since the last check
openbsp reply <conversation> "Yes, we have one left."
```

## Signing in

`openbsp login` signs in with Google in your browser (`--github` for GitHub); a
first sign-in creates your account. The session stays in `~/.openbsp`.

On a server or in CI, set `OPENBSP_API_KEY` to an organization's API key
(OpenBSP > Settings > API Keys) instead. A reply sent with a key goes out as the
organization rather than as a member.

## Commands

| Command                                         | What it does                                                |
| ----------------------------------------------- | ----------------------------------------------------------- |
| `openbsp status [--json]`                       | Who is signed in, the organization, its accounts' state     |
| `openbsp orgs [--json]`                         | Your organizations and the invitations waiting for you      |
| `openbsp orgs use <id\|name>`                   | Work in another organization                                |
| `openbsp orgs create <name>`                    | Create one                                                  |
| `openbsp orgs join [invitation]`                | Accept an invitation                                        |
| `openbsp inbox [--since 2h]`                    | What people wrote since the last check                      |
| `openbsp inbox <conversation>`                  | One conversation, opened                                    |
| `openbsp reply <conversation> [text]`           | Send a text; without one, it reads stdin                    |
| `openbsp publish <account> <media> [caption]`   | Publish a post on Instagram or TikTok: a file or a URL      |
| `openbsp campaign <list> --template <name>`     | Send a WhatsApp template to a list: a CSV or JSON file      |
| `openbsp metrics [account\|publication]`        | How the Instagram and TikTok accounts and their posts do    |
| `openbsp api [method] <path> [-d json] [-H ..]` | Call the API: `/rest/v1/…` (PostgREST) or `/functions/v1/…` |
| `openbsp docs`                                  | The API reference                                           |

`--since` reads from a time or an age without moving the inbox's place, so the
next plain `openbsp inbox` still has everything new. `--reply-to <message>`
answers a given message: a thread on Slack, a quote elsewhere, a public answer
to an Instagram or TikTok comment.

The inbox starts with what needs you: an invitation waiting or an account its
service disconnected, once a day while it lasts, and a plan's limit near or
reached, once. `status` always shows them all (`notices` with `--json`). With an
API key only `status` does, so a script that answers customers never picks them
up from the inbox.

`publish` posts an image (JPEG) as a feed post or a video as a reel on
Instagram, where `--story` makes either a story, and a video or a JPEG or WebP
photo on TikTok; and `--at 2026-12-01T15:00:00Z` schedules it. It prints the
publication's id: deleting that conversation
(`openbsp api DELETE "/rest/v1/conversations?id=eq.<id>"`) cancels a post not
published yet.

`campaign` sends a WhatsApp template to everyone in a list, as a campaign that
goes out as the account's limits allow. It pauses itself, and emails you, on
what Meta refuses, when the quality rating of the number or the template drops,
or when 2% of those it reached (5 at least) ask for no more marketing
(`--stop-rate-threshold` sets another percent). The list is a CSV (comma,
semicolon or tab separated) with an `address` column, the phone number, and one
column per template variable: by name for a named template (`first_name`), by
number for a numbered one (`1`, `2`), `header` for a media header's link,
`button2` for the end of the second button's link. Other columns are ignored.
JSON works too: an array of such objects, or of `{address, components}` as the
API takes them; `-` reads stdin. Without a list,
`openbsp campaign --template <name>` prints the columns that template takes.

The whole list is checked before anything is made. It stays a draft unless
`--start` (`--at` schedules it). `--set header=https://…` gives every recipient
the same value, and `--account` picks the WhatsApp account when there are
several. `--campaign <id>` adds a list to an existing campaign, skipping those
already in it (so after a failure, run it again), and with `--start` starts it
or resumes a paused one. `--daily-batch-size <n>` sends at most n a day, and
with `--daily-batch-ramp <percent>` that grows each day by up to that much over
what the day before sent: a new number's volume rises gradually.

```bash
openbsp campaign --template spring_sale                 # the columns it takes
openbsp campaign list.csv --template spring_sale --start
openbsp campaign list.csv --template spring_sale --daily-batch-size 200 --daily-batch-ramp 10 --start
openbsp campaign more.csv --campaign <id>               # add, even while it runs
openbsp api patch "/rest/v1/campaigns?id=eq.<id>" -d '{"status":"paused"}'
```

`metrics` gives each Instagram and TikTok account's totals and its recent posts
with their values; naming an account adds its values day by day and its
audience, and a publication's id gives each read of its post. `--days 30` goes
further back (7 by default). An account is read once a day, a post 2 and 7 days
after it went out (an Instagram story at 23 hours).

`api` prints the response as JSON and exits 1 on an error status, with the error
on stderr. It works in your current organization (`openbsp orgs use`) unless the
path or the body gives another's `organization_id`. `-d` takes JSON, `@file` or
`-` (stdin):

```bash
openbsp api "/rest/v1/conversations?select=id,name,service&limit=5"
openbsp api post /rest/v1/rpc/text_limit -d '{"service":"instagram","type":"text"}'
```

Nothing asks before sending: whoever runs the command approves it. To have
Claude ask you before each answer goes out, use the
[Claude Code plugin](https://github.com/matiasbattocchia/open-bsp-api/tree/main/plugin)
instead.

`SUPABASE_URL` and `SUPABASE_ANON_KEY` point it at another OpenBSP backend, such
as a local one.
