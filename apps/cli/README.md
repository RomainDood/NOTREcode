# @notrecode/cli

The `notre` command: an interactive REPL, a headless `notre -p` that speaks Claude Code's `-p` contract, and one-shot
commands over operations, threads, durable runs, plugins, memory, workspaces, the transport server, fleet and
federation — every behavior through the kernel's operation registry.

It is a thin boundary. Commands parse argv with `effect/cli`, boot a runtime profile, call operations through
`kernel.invoke` / `invokeEncoded` / `streamEncoded`, and render what comes back. No business logic lives here.

## Entry points

| Invocation                                     | Behavior                                                                                                                                                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notre` on a terminal                          | The interactive REPL (plan 13 decision 1), or the TUI (`cli.defaultInterface`).                                                                                                                                 |
| `notre <words>` that name no command           | `unknown_command` (2) with the nearest match and the forms that do start a turn: `notre -p "…"`, `notre chat "…"`, `notre repl` (`cli.barePrompt: explicit`, the default; `chat` restores the old bare prompt). |
| `notre` without a terminal                     | The generated help, exit 0. A stray word (`notre thraeds`) is `unknown_command` (2) with the nearest match.                                                                                                     |
| `notre chat "<prompt>"`                        | One turn on a new thread, streamed here: the same turn `notre chat <thread> "<text>"` runs on an existing one.                                                                                                  |
| `notre -p "<prompt>"` / `printf … \| notre -p` | One headless turn; `--output-format text\|json\|stream-json` ([Headless](#headless-notre--p)).                                                                                                                  |
| `notre repl`                                   | The REPL even when stdin is a pipe (line mode); `-c`, `-r` with no id (a picker on a terminal), `--agent`, `--model`.                                                                                           |
| `notre status`                                 | The old bare-`notre` summary: mode, home, participant, project, database, plugins, approvals, trust, inbox counts, `NOTRE_*`.                                                                                   |
| `notre <group> <command>`                      | One-shot commands, below. `notre guide commands [group] [--json]` prints them all with what they call.                                                                                                          |

Global flags, accepted before or after any command: `--json`, `-q/--quiet`, `--no-color` (also `NO_COLOR`,
`TERM=dumb`), `--safe` (the recovery boot, below), `--help`, `--version`. `notre --profile <name> <command>` (before the command only, so a command's own
`--profile` keeps its meaning) runs that one command with a user profile, like `NOTRECODE_PROFILE=<name>`;
`notre profiles list|show|create|use|diff|export|import|remove` manage them ([config README](../../plugins/config/README.md#named-user-profiles-profiles),
recorded in [artifacts/profiles-session.txt](artifacts/profiles-session.txt)).

**Safe mode.** `notre --safe <command>` (or `NOTRECODE_SAFE=1`) is the recovery boot: no user profile, no project config,
no plugin files — only the runtime's core built-ins and the command's own compiled capabilities. `--safe` is a global
flag, so it also works after the command (`notre serve --safe`). It prints `safe mode: core plugins only, no profile or
project plugins …` on stderr with how to leave it (drop `--safe` or unset `NOTRECODE_SAFE`). Use it when a profile setting
or a plugin file stops the boot, fix the file, then boot normally. Recorded:
[artifacts/safe-mode.txt](artifacts/safe-mode.txt).

## Process names

Every process `notre` starts names itself, so `ps`, `top`, `htop`, KDE's System Monitor and macOS's Activity Monitor say
what it is. Without that, Linux shows `MainThread` — the kernel name Node gives its main thread — for every terminal, and
a compiled binary shows the file name it was executed as.

The title each process sets, i.e. what both fields show while `notre` runs from sources under `node` (the shipped
compiled binary differs — points 3 and 4 below):

| Process                                        | `comm` (15 bytes on Linux)           | `ps -o args=`             |
| ---------------------------------------------- | ------------------------------------ | ------------------------- |
| `notre serve --port 7340`                      | `notre serve :7340`                  | `notre serve :7340`       |
| the shared daemon (`notre server run`)         | `notre daemon <home>`                | `notre daemon <home>`     |
| the process supervisor (`notre __supervisor`)  | `notre supervisor <home>`            | `notre supervisor <home>` |
| `notre worker join`                            | `notre worker <id>`                  | `notre worker <id>`       |
| an isolated plugin child (`node --permission`) | `notre plugin <id>`                  | `notre plugin <id>`       |
| `notre mcp serve`                              | `notre mcp serve`                    | `notre mcp serve`         |
| `notre tui`, `notre repl`, a bare `notre`      | `notre tui` / `notre repl` / `notre` | the same                  |
| any other one-shot command                     | `notre <command>`                    | the same                  |

`<home>` is the basename of `NOTRECODE_HOME` (`.notrecode` by default): one daemon and one supervisor serve every project of
one home, so the home is what tells two installations apart, and a terminal's own project is not the daemon's. A project
runtime boots inside the daemon and shares its name; `notre ps` and `server.info` list which projects it hosts.

How the name is set, and what each platform keeps (`packages/host/src/process-name.ts`, `titleProcess`):

1. Linux keeps `comm` per thread, 15 bytes (`TASK_COMM_LEN`). Node names its main thread `MainThread` and `process.title`
   reaches `comm` only through the argv budget, so `titleProcess` also writes `/proc/self/comm`; Bun 1.4's
   `process.title` setter does not reach the kernel at all, so a compiled binary is named only by that write.
2. Linux `ps -o args=` reads the argv block, which Node's `process.title` rewrites in place. The longer identifier
   (`<home>`, `<id>`) stays readable there when `comm` cut it.
3. macOS `process.title` rewrites argv in place, and `ps` reads both fields from it: measured there, `node` with the
   title `notre plugin a-very-long-plugin-identifier-that-exceeds-argv` and a 31-byte argv shows `notre plugin a-very-long-plugin-i`
   as comm and `… SHELL=/bin/zsh` as args — a title is cut to the argv that started the process, and the environment follows
   it. Titles are kept short for that reason.
4. Bun 1.4.2 ignores the setter: a compiled binary shows the path it was executed as in both fields, and its argv is left
   untouched, so a monitor reads `<install>/notre serve --port 7340` rather than `notre serve :7340`. That is why the install
   path ends in `notre` — `deploy/install/install.sh` does that, and `notre setup --web` runs its cached `notre-<os>-<arch>` asset,
   which reads as itself for the few seconds setup takes. On Linux the `/proc/self/comm` write names a compiled binary
   `notre <command>` whatever the file is called.
5. Only an entry point renames the process, and it says so first (`claimProcessName`): `apps/cli/src/main.ts` (every
   command, `notre server run`, `notre __supervisor`), the supervisor's own `daemon.ts` entry, and the isolated plugin child.
   A module a test runner imports and starts in-process — `notre tui` in a vitest worker — leaves the name it borrowed
   alone, so `ps` shows the runner and not `notre tui`; `apps/cli/test/process-titles.test.ts` pins that.

`apps/cli/test/process-titles.system.test.ts` spawns the daemon and reads `ps -o comm=,args=` — the same two fields a
desktop monitor shows.

## Commands

| Command                                                                                                                                                                    | Calls                                                                             | `--json` stdout                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `notre ops [list] [--kind query\|mutation\|stream\|subscription]`                                                                                                          | the contract registry (no runtime boot)                                           | `[{id, kind, description}]`                                                                      |
| `notre ops describe <id>`                                                                                                                                                  | registry + `Schema.toJsonSchemaDocument`                                          | `{id, kind, version, input, output, error, …}`                                                   |
| `notre ops run <id> ['<json>' \| - \| --input …]`                                                                                                                          | `invokeEncoded`                                                                   | the encoded output                                                                               |
| `notre ops watch <id> ['<json>' \| -]`                                                                                                                                     | `streamEncoded`                                                                   | JSONL elements                                                                                   |
| `notre ops explain <id> ['<json>']`                                                                                                                                        | `operations.explain` (live profile)                                               | `PlanExplanation`                                                                                |
| `notre operations list [--prefix <id.>] [--kind <kind>]`                                                                                                                   | `operations.list` (the live registry: winner, contributions, direct, unresolved)  | `{generation, operations: [{id, kind, implementedBy, contributions, direct, unresolved}]}`       |
| `notre threads list [--limit --cursor --all]`                                                                                                                              | `threads.list`                                                                    | `{threads, next}`                                                                                |
| `notre threads new <title>` / `show [<id>]`                                                                                                                                | `threads.create` / `threads.get` + `messages.list`                                | `Thread` / `{thread, messages, next}`                                                            |
| `notre threads rename <id> <title>` / `archive <id>` / `unarchive <id>`                                                                                                    | `threads.rename/archive/unarchive`                                                | `Thread`                                                                                         |
| `notre threads search <q>` / `export [<id>]` / `import <file\|->` / `fork [<id>] [--at-seq]`                                                                               | `threads.search/export/import/fork`                                               | hits / export document / `Thread`                                                                |
| `notre threads remote list`                                                                                                                                                | `capabilities.list`                                                               | `HeldCapability[]`                                                                               |
| `notre threads messages [<id>] [--limit --cursor --order asc\|desc]`                                                                                                       | `messages.list`                                                                   | `{messages, next}`                                                                               |
| `notre threads send <id> <text\|->`                                                                                                                                        | `messages.send` (no turn starts)                                                  | `Message`                                                                                        |
| `notre threads tail [<id>] [--cursor <seq>] [--poll-ms 1000]`                                                                                                              | `messages.watch` + a `messages.list` poll                                         | JSONL `Message` (its `seq` resumes)                                                              |
| `notre threads steer <id> <text\|-> [--now]` / `interrupt [<id>] [--reason]`                                                                                               | `runs.list` → `agent.steer` / `agent.interrupt`                                   | `{runId, messageSeq, messageId, mode, delivered}` / `{runId, state}`                             |
| `notre threads digest [<id>]`                                                                                                                                              | `threads.get` + `messages.list` + `runs.list`                                     | `ThreadDigest` (Markdown without `--json`)                                                       |
| `notre identity`                                                                                                                                                           | `runtime.info` (+ `federation.installation.info`)                                 | `{participant, federation, project, trust}`                                                      |
| `notre chat <threadId\|new> "<text>" [--agent --model --yes --workspace --attach <file>…]`                                                                                 | the turn operations                                                               | the settled `RunSummary`                                                                         |
| `notre runs list [--state --kind --thread --limit]` / `show [<id>]` / `watch [<id>] [--after]`                                                                             | `runs.list` / `runs.get` / `runs.watch`                                           | `RunSummary[]` / `RunDetail` / JSONL                                                             |
| `notre runs approve [<id>]` / `reject [<id>] [--reason]` / `cancel [<id>]`                                                                                                 | `runs.approve/reject/cancel`                                                      | `{recorded, run}`                                                                                |
| `notre runs pause [<id>]` / `resume [<id>] [--re-pin]` / `retry [<id>] [--re-pin]` / `kinds`                                                                               | `runs.pause/resume/retry/kinds`                                                   | `{recorded, run}` / `RunSummary` / `RunKindInfo[]`                                               |
| `notre wake <thread> on <timer\|cron\|run\|thread\|process\|tests\|event\|poll\|script\|pr\|webhook> [target] [--event --match --every --secret --message --agent --once]` | `wake.me`                                                                         | `{trigger, summary}`                                                                             |
| `notre triggers list [--enabled --thread]` / `show <id>` / `history [<id>] [--limit]` / `sources`                                                                          | `triggers.list/get/history/sources`                                               | `Trigger[]` / `Trigger` / `Fire[]` / `SourceInfo[]`                                              |
| `notre triggers enable\|disable <id>` / `remove <id> --yes` / `fire <id> [--data --summary --dry-run]` / `run`                                                             | `triggers.enable/disable/remove/fire/run`                                         | `Trigger` / `{removed, trigger}` / `Fire` / JSONL                                                |
| `notre agents list` / `agents show <id>`                                                                                                                                   | `agents.list` / `agents.get`                                                      | `AgentInfo[]` / `AgentInfo`                                                                      |
| `notre models list [--provider]`                                                                                                                                           | `models.list`                                                                     | `ModelInfo[]`                                                                                    |
| `notre usage [report] [--by participant\|thread\|model] [--since 7d\|<date>]`                                                                                              | `usage.report`                                                                    | `{groups: UsageGroup[]}`                                                                         |
| `notre decisions [--limit]`                                                                                                                                                | `decisions.recent`                                                                | `{entries: DecisionEntry[]}`                                                                     |
| `notre workspaces list` / `integrate [<thread>]` / `recipe [<thread>]`                                                                                                     | `workspaces.list` / `.integrate` / `.recipe`                                      | as the operation                                                                                 |
| `notre workspaces create [<thread>] [--base]` / `status` / `snapshot -m` / `path` / `remove [--yes --force]`                                                               | `workspaces.create/status/snapshot/get/remove`                                    | as the operation                                                                                 |
| `notre watchtower scan [--source <id>…] [--offline]` / `report [--write <path>]` / `diff`                                                                                  | `watchtower.scan/report/diff`                                                     | `ScanResult` / `Report` / `WatchDiff`                                                            |
| `notre trust` [`--yes`] / `trust status` / `trust revoke [--yes]`                                                                                                          | `trust.status` + `trust.grant` / `trust.revoke`                                   | `TrustReport`                                                                                    |
| `notre checkpoints list [<thread>]` / `diff <id>` / `rewind <id> [--files] [--conversation] [--yes]`                                                                       | `checkpoints.list/diff/rewind`                                                    | `Checkpoint[]` / diff / `RewindResult`                                                           |
| `notre ps`, `notre processes list\|start <name> <cmd…>\|logs <name> [-f]\|stop\|restart`                                                                                   | `processes.*` (`-f`: `processes.follow`)                                          | `Process[]` / `Process` / logs (JSONL with -f)                                                   |
| `notre code diagnostics <file…> [--timeout-ms]`                                                                                                                            | `code.diagnostics`                                                                | `{diagnostics, checked, unchecked, truncated}`                                                   |
| `notre plugins history` / `revert <id> [--restore-files]`                                                                                                                  | `plugins.history` / `plugins.revert`                                              | as the operation                                                                                 |
| `notre plugins list [query]` / `info <id>`                                                                                                                                 | `plugins.list` / `plugins.info`                                                   | `PluginSummary[]` / `PluginDetail`                                                               |
| `notre plugins install <source> [--path] [--disabled]` / `add <source>` (install, then its onboarding)                                                                     | `plugins.install` (+ `onboarding.status`)                                         | `InstallResult`                                                                                  |
| `notre plugins update [<id>]` / `sync` / `remove <id> [--yes]`                                                                                                             | `plugins.update` / `.sync` / `.remove`                                            | as the operation                                                                                 |
| `notre plugins enable\|disable <id> [--project]` / `configure <id> <json\|-> [--project] [--reset]`                                                                        | `plugins.enable/disable/configure`                                                | `{id, files, generation}`                                                                        |
| `notre plugins onboarding <id>`, `notre setup`                                                                                                                             | `onboarding.status` (+ each step's action)                                        | `OnboardingReport`                                                                               |
| `notre packs list` / `install <name\|file.json\|-> [--yes] [--project]` / `export <name> [--plugins] [--save]`                                                             | `packs.list/install/export`                                                       | `PackSummary[]` / install result / `Pack`                                                        |
| `notre memory note <text> [--scope --kind --tags]` / `search <q>`                                                                                                          | `memory.note` / `memory.search`                                                   | `Note` / `NoteHit[]`                                                                             |
| `notre sessions sources` / `enable <source> [--off]` / `index [--source] [--rebuild]` / `search <q> [--source --limit]` / `show <id> [--offset --limit]` / `import <id>`   | `sessions.*` (the `sessions` capability)                                          | `{sources}` / `SourceStatus` / `IndexReport` / `{hits}` / `{session, messages, next}` / `Thread` |
| `notre config get [<key>] [--plugin --thread]` / `set <key> <value> [--scope --thread]` / `unset <key>`                                                                    | `config.get` / `config.set` / `config.unset`                                      | `{settings}` / `SetResult`                                                                       |
| `notre config diff [--plugin a,b]` / `search <words…> [--modified]` / `schema [--plugin --key]`                                                                            | `config.diff` / `config.search` / `config.schema`                                 | `{groups, count}` / `{hits, total}` / `{plugins}`                                                |
| `notre config export [--plugin --key --out --share --no-plugins]` / `import <file\|notre1.…\|-> [--apply --yes --replace]` / `edit [--scope]`                              | `config.export` / `config.import` / `config.location` + `config.write`            | `ConfigExport` / `ImportResult` / `WriteResult`                                                  |
| `notre serve [--port]`                                                                                                                                                     | the runtime's server profile                                                      | (long-running)                                                                                   |
| `notre page tools --remote --pairing <id>` / `notre page call <tool> --remote --pairing <id> [--input <json>]`                                                             | `page.tools` / `page.call` (WebMCP over the tab's own paired reverse channel)     | `{page, tools}` / `{page, tool, text, structuredContent?}`                                       |
| `notre fleet enroll\|workers [--url]`, `notre tests run <files…>`                                                                                                          | `fleet.*`, `tests.*` over the transport                                           | as the operation                                                                                 |
| `notre worker join <url> --token <t>`                                                                                                                                      | `@notrecode/fleet` worker daemon                                                  | (daemon)                                                                                         |
| `notre federation id`, `notre share <thread> --with <did>`, `notre accept <json>`                                                                                          | `federation.installation.info`, `capabilities.*`                                  | as the operation                                                                                 |
| `notre guide [chapter]`, `notre guide commands [group]`                                                                                                                    | static chapters / the command table                                               | `{chapter, text}` / `CommandEntry[]`                                                             |
| `notre completions bash\|zsh\|fish`                                                                                                                                        | script text                                                                       | —                                                                                                |
| `notre lkg status` / `list` / `promote [--from <dist>] [--source] [--no-binaries] [--test <file>…]` / `rollback [<id>] [--force]`                                          | the LKG store (local, no kernel: [Last known good build](#last-known-good-build)) | status / `LkgManifest[]` / `{promoted, current}` / `{current, changed}`                          |
| `notre lkg install-shim [--dir]` / `config [--auto-fallback on\|off] [--keep N] [--gate-tests a,b]`                                                                        | the LKG store                                                                     | `{written, onPath}` / `{autoFallback, keep, gateTests}`                                          |

`notre op …` still works (`op` is an alias of `ops`). `[<id>]` arguments default to `$NOTRE_THREAD_ID` / `$NOTRE_RUN_ID`.

**Plugins.** `notre plugins …`, `notre packs …` and `notre setup` boot every capability with plugin files loaded once, so the list shows what a working session serves and an enable, disable or configure is applied (and checked) as one generation before the command returns; each prints the files it wrote and the generation's `+added -removed ~changed` plugins. `remove` and `packs install` ask first (`--yes` answers; a pipe or `--json` fails with that hint). `notre setup` is the first run: it adopts the CLI logins already on the machine (`ai-accounts`), picks the cheapest available model (else the `offline/default` fallback, which answers how to add an account), records the approval mode, checks project trust and the network sandbox, offers the session archive and a first thread. On a terminal it is the guided wizard (each pending step: run it, skip it, or later; it resumes where it stopped); `--yes` runs every pending step whose `unattended` is `run` with its defaults and lists the ones left for the user; `--skip`/`--unskip <plugin>/<id>` record a choice; otherwise it prints the steps with their command and operation (`--json`: `onboarding.status`, or `{ outcomes, report }` with `--yes`). It boots the `sessions` and `ai-accounts` capabilities on top of the full profile. Recorded output: `plugins/plugin-manager/artifacts/setup-first-run.txt`, `artifacts/setup-yes.txt` (`test/setup.test.ts`, a temp `HOME` with fake CLI profiles). `notre setup --web` opens the web UI's own setup page (`<server>/?setup`, the full-page first run) on this home's running `notre serve`, with a one-use login link so a browser that never signed in lands on setup, and returns; with none running it starts `notre serve` (`--port <n>` binds that port) and announces the setup link instead of the plain login link (`test/setup-web.test.ts`). Recorded output: `artifacts/plugins-*.txt`, `artifacts/packs-*.txt`, `plugins/plugin-manager/artifacts/setup.txt` (refreshed by `test/plugins.test.ts` with `NOTRECODE_SCREENSHOTS=1`). Details: [plugins/plugin-manager](../../plugins/plugin-manager/README.md).

## Serving on a LAN or a tailnet

`notre serve` binds loopback (`127.0.0.1`) and mints its own owner token there, never printed, so the command works from
instinct; a tailnet address (100.64.0.0/10 or a `*.ts.net` name) is treated the same way. Any other address is reachable
from a network this installation did not name, so an empty `server.tokens` is refused there: `config_invalid`, exit 1,
nothing minted, nothing written, nothing bound (`artifacts/serve-public-refusal.txt`, `test/serve-token.test.ts`). The
refusal names the same steps as here.

From a source checkout `notre serve` reloads NOTREcode's built-in plugins and the web UI when their sources are saved,
keeping every connection and run; `--no-hot` turns that off, a bundle has no sources to watch, and the explicit choice
goes to every successor (takeover and `serve.restart`). `notre serve --profile <name>` boots the user profile that
`notre serve install --profile <name>` writes into a service unit, which a fleet coordinator unit passes.

**A person who needs the page on that address.** One token entry, whose value stays out of `config.json` as a `secret:`
reference:

1. `notre secrets set LAN_SERVE_TOKEN` — type the token at the hidden prompt, or pipe it
   (`printf %s "$LAN_SERVE_TOKEN" | notre secrets set LAN_SERVE_TOKEN`). It is stored in `<home>/secrets` (mode 0600) and
   printed back as `secret:LAN_SERVE_TOKEN`, never as the value.
2. On an **empty** `server.tokens` only — a list with entries is left alone (`notre config unset server.tokens` first if
   you mean to replace them) — one entry naming that reference and the participant it authenticates:
   `notre config set server.tokens '[{"token":"secret:LAN_SERVE_TOKEN","participant":{"id":"lan-operator","kind":"human"}}]'`
3. `notre serve --host <LAN-address>` — the endpoints it bound, then the way in.

**Someone only enrolling a fleet worker.** A worker is enrolled by the coordinator, so it needs no token on this address:
keep `notre serve --host 127.0.0.1`, point `fleet.listen` at the address the workers reach
(`notre config set fleet.listen.host <LAN-address>`, and `fleet.listen.port` if they cannot use the default), then
`notre fleet enroll` from the coordinator ([plugins/fleet](../../plugins/fleet/README.md)).

**Cleartext.** A `server.tokens` token is a bearer credential, and over `http://` on a LAN anyone who can watch that
network can replay it. Put a LAN bind behind a tailnet or a TLS-terminating proxy, or use the fleet-worker route above
instead of advertising a token across a network you do not trust.

## The command table

`src/command-table.ts` is plain data: one entry per command with its path, summary, target (`operations: [...]`, a
documented `local` action, or `any-operation` for `ops run/watch`), the shape `--json` prints, and what its first
argument completes to. Four consumers read it, so they cannot disagree:

1. **`--help`**: every command's description is the table summary followed by `--json: <shape>` (BB's pattern).
2. **Shell completion**: `notre __complete` walks `effect/cli`'s own `CommandSpec` for subcommands and flags (choice values
   included) and the table for positional candidates: operation ids from the registry, thread and run ids from a live
   `threads.list` / `runs.list`, chapters, shells.
3. **The REPL**: `/help` lists the REPL's own commands plus every table command; `/<command …>` runs that entry.
4. **`notre guide commands [--json]`**: the table itself.

`test/contract.test.ts` checks the invariants: every table entry's operations are registered contracts (plugin-host's
`plugins.*` included), every parsed command is in the table (groups in `commandGroups`) and every table entry is
parsed, and every visible command's `--help` shows its JSON shape.

### Three help tiers

`notre --help` is a menu, not an inventory: it prints the everyday commands and one line naming every group, because the
full tree is ~130 hand-written and generated commands, and a person reading it on a first run learns nothing from the
tail. Three screens, one renderer (`src/help-tiers.ts`), none of them boots a runtime:

| You type             | You get                                                                    |
| -------------------- | -------------------------------------------------------------------------- |
| `notre --help`       | the everyday commands with one summary line each, then every group's name  |
| `notre help <group>` | that group's own help; `notre <group> --help` is the same, the CLI adds it |
| `notre --help --all` | the whole tree: `SUBCOMMANDS` plus `GENERATED (exposed operations)`        |

Which commands are everyday is declared where the command is declared, never in core: `featured: true` on a
hand-written table entry (or a name in `everydayGroups` for a hand-written group), `featured` on a plugin's manifest
command row (`PluginCliCommand.featured`), or `featured` on an exposure's `cli` block (`CliNaming.featured`). A featured
command below a group makes the group everyday (`accounts.list` → `accounts`), so a plugin marks one entry point rather
than a menu: `accounts` (ai-accounts), `approve` (web-app), `config` and `doctor`. `test/help-tiers.test.ts` pins the
screen and every route; `test/help-no-boot.test.ts` pins the no-boot budget on all three.

## Generated commands: exposure is the command table

Every operation a plugin marks exposed (`exposeTools`, the list `tools.list` returns, the same one agents and MCP
clients get) is a `notre <group> <verb>` command, with no CLI edit: `reviews.requestChanges` → `notre reviews
request-changes`, `mcp.servers.list` → `notre mcp servers list`. A third-party plugin installed with `notre plugins install`
shows up in `notre --help` under **GENERATED (exposed operations)**, in its group's help, in completion and in
`notre guide commands`.

| From the input JSON Schema                   | On the command line                                                                                                                                                          |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| string, integer, number, boolean             | `--<kebab-name> <value>` (`--max-calls 5`, `--archived` / `--no-archived`)                                                                                                   |
| string enum, union of string constants       | a choice flag; completion lists the values                                                                                                                                   |
| array of scalars                             | a repeatable flag (`--tags a --tags b`)                                                                                                                                      |
| object (one level)                           | dotted flags (`--scope.operations x --scope.max-calls 5`)                                                                                                                    |
| anything else (unions of objects, open `{}`) | `--<name> '<json>'`                                                                                                                                                          |
| the whole input                              | `--input '<json>'` or `--input -` (stdin); flags set on top of it win                                                                                                        |
| a required `id`, `thread` or `<x>Id` string  | also the first argument (`notre notes get n2`); completes from `<group>.list` / `<x>s.list`                                                                                  |
| the exposure's `cli` block                   | the path, unlisted aliases, flag names and aliases, ordered/variadic/env arguments                                                                                           |
| `confirm: true` (the destructive opt-in)     | no flag: `--yes`, or a y/n on a terminal; a pipe or `--json` fails with the `--yes` hint                                                                                     |
| a boolean `wait` on a mutation               | `true` unless `--no-wait`: work forked into a one-shot `notre` dies when it exits; with `--remote` it stays unset and a returned `runId` prints `notre runs watch <id>`      |
| every generated command                      | `--remote` (or `--remote-url <url>` after `notre serve --port 0`): the call runs on the installation's `notre serve` over `POST /invoke/<id>` with its `server.tokens` token |

Help text is the operation's description, `Calls <id> (read-only | changes state | destructive …)` and the `--json`
shape; flag help is the property's description and bounds. Output is the encoded result with `--json`; otherwise the
exposure's `render` spec (text lines, status lines on stderr, a padded table, or a formatter operation:
[plugins/mcp README](../../plugins/mcp/README.md#exposure-entries-render-cli-complete)), else pretty JSON (a string
result as text). An exposure's `cli` block spells the command the way people know it (below) and its `complete` names
the list whose rows complete a flag (`notre backlog move <id> --status <column>`). A generated group with a `list` verb
runs it when called bare (`notre backlog`), and a verb whose `cli.default` is true is the group's bare action: `notre inbox`
IS `notre inbox list`, flags included, while `notre inbox --help` still lists the verbs below the word. Failures are the usual
envelope and exit codes (`missing_required` 2 names the flag, the kernel's `invalid_value` for Schema failures,
`not_found` 4). A field named like a global flag (`json`, `input`, `yes`, …) is spelled `--<name>-value`.

**Naming: the exposure's `cli` block.** The id-derived spelling is a fallback; an entry names the command people know
([plugins/mcp README](../../plugins/mcp/README.md#exposure-entries-render-cli-complete)):

| `cli` field    | Example                                                                    | Effect                                                                                                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`         | `reviews.get` → `['review', 'show']`; `['ps']`                             | the command's path; one word is a top-level command                                                                                                                                                                               |
| `aliases`      | `[['reviews', 'get']]`, processes.list `[['ps']]`                          | the same command at other paths, unlisted in help and completion (an alias a hand-written path holds is dropped)                                                                                                                  |
| `flags`        | `{ includeArchived: 'all', message: { name: 'message', aliases: ['m'] } }` | a field's flag name and its other spellings                                                                                                                                                                                       |
| `positional`   | `[{ field: 'thread', env: 'NOTRE_THREAD_ID' }, 'title']`, `['paths']`      | ordered arguments; `env` fills an omitted one; an array field takes every remaining one (`<file…>`); `integer`/`number`/`boolean` fields are converted per the input schema (a non-number is `invalid_value` naming the argument) |
| `capabilities` | `[]`, `['tools', 'workspace']`                                             | what the one-shot command boots (`[]`: the core profile), so it costs what the hand-written one did                                                                                                                               |
| `default`      | `inbox.list` → `true`                                                      | the action the bare group runs, with its own flags and arguments, while its help still lists the verbs below it                                                                                                                   |

A missing argument says how to spell it: `notre code diagnostics needs <file…>` / `Run \`notre code diagnostics <file…>\``.
A failed call prints the operation's own error (`ThreadNotFound (thread nope)`), not `<id> failed: …`as`ops run` does.

**Hand-written commands override explicitly, and only where they add UX beyond one call.** A command that only called
one operation and rendered it is deleted once an exposure entry reproduces it: `models list`, `agents list`,
`runs kinds`, `skills list`, `memory search`, `workspaces list`, `sessions sources|index|search|show|import` (first wave),
then (2026-11-24) `threads list|rename|archive|unarchive|search|export|fork`, `runs show|approve|reject|cancel|pause|resume|retry`,
`triggers list|show|history|sources|enable|disable|fire`, `agents show`, `checkpoints list|diff`, `ps`,
`processes list|stop|restart`, `review show|accept|changes|reject`, `envelopes show|revoke`, `mcp list|refresh`,
`code diagnostics`, `watchtower scan|report|diff`, `trust status`, `workspaces path|status|snapshot` (45 commands),
then `trust revoke`, `mcp remove` and `runs list` (third wave).
[test/render-parity.test.ts](test/render-parity.test.ts) runs each against the text the hand-written command printed,
recorded in [artifacts/render-parity/](artifacts/render-parity/) before it was deleted (`NOTRECODE_RENDER_BASELINE=1`, or a
comma list of case names), failures included: the second wave is byte-identical in 56 of 56 cases (11 record a failure);
`trust revoke` and `mcp remove` print the same in 5 of 5 cases once confirmed, and now ask first (destructive: `--yes`,
a y/n on a terminal, refused in a pipe or with `--json`; `trust-revoke-unconfirmed`, `mcp-remove-unconfirmed`); `runs list` deliberately switched to the `runs.list` Table every channel draws (run, state, kind, thread, updated, approval;
`runs-list*.txt` recorded after the switch, no parity); `notre inbox` and `notre inbox read` moved in the same way on
2026-12-08 (audit #10): the terminal inbox is the exposure's Table and the two mark operations are generated commands,
so no second renderer exists to drift; of the first wave,
`models list`, `agents list` and `runs kinds` list more (the generated command boots every capability; the
`*.hand-written.txt` files keep the old lists). Their old paths still work: `notre reviews get`, `notre runs get`,
`notre triggers get`, `notre agents get`, `notre envelopes get`, `notre workspaces get`, `notre mcp servers list|refresh|remove` are
aliases. With `--json`, stdout is the same bare output; status hints a hand-written command also printed with `--json`
(`watchtower scan` warnings) are human output now, so `--json` omits them.

Measured (Apple M4, Node 24.11.1, the bundled CLI, hyperfine, other test suites running): `notre threads list` 143.8 ± 9.2 ms
hand-written vs 146.1 ± 7.7 ms generated with `capabilities: []` (without it, the full profile: 204.2 ± 27.0 ms);
`notre --help` 92.0 ± 4.3 vs 95.8 ± 6.9 ms, `notre ops` 117.0 ± 5.5 vs 127.7 ± 20.1 ms, `notre __complete -- runs ''`
132.4 ± 69.1 vs 116.3 ± 16.5 ms (manifest current in both).

What stays hand-written, and why (a selection: the full list is `apps/cli/src/command-table.ts` and each plugin's `cli`
contributions):

| Command                                                                                                                          | Why it is not generated                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| bare `notre`, `-p`, `repl`, `tui`, `chat`                                                                                        | a turn: streams, approvals, Ctrl-C, the REPL's line editor                                                                        |
| `serve`, `mcp serve`, `worker join`                                                                                              | long-running processes                                                                                                            |
| `setup`, `plugins add\|install\|update\|remove\|enable\|disable\|configure\|onboarding`, `packs *`                               | prompts (grants, confirmation), the generation diff and onboarding after the call                                                 |
| `lkg *`, `guide`, `completions`, `__complete`, `ops *`, `tool`                                                                   | local actions, or any operation by id                                                                                             |
| `wake`                                                                                                                           | `<thread> on <source> [target]` shorthand                                                                                         |
| `threads tail`, `runs watch`, `triggers run`, `processes logs`                                                                   | streams that resume from a cursor or follow (`-f`)                                                                                |
| `threads show`, `threads digest`, `threads steer\|interrupt`, `identity`, `status`, `tests run`, `share`                         | several operations per command                                                                                                    |
| `threads new`, `workspaces create\|recipe`                                                                                       | fill the project (or `$NOTRE_THREAD_ID`) from the invocation                                                                      |
| `threads import`, `threads send`, `config set\|import\|edit`                                                                     | read a file or stdin (`-`), decode it, or open `$EDITOR`                                                                          |
| `trust`, `checkpoints rewind`, `devices revoke\|self`                                                                            | their own confirmation wording                                                                                                    |
| `review list`, `envelopes list`, `sessions enable`                                                                               | a flag maps to another value (`pending` unless `--all`, `active: !--all`, `enabled: !--off`)                                      |
| `review comment`, `mcp add`, `memory note`, `pair`                                                                               | parse their arguments (`file:line`, `-- <command…>` or `--url`, comma lists)                                                      |
| `usage`                                                                                                                          | `--since 7d` parsing                                                                                                              |
| `fleet *`, `federation id`, `accept`, `devices list`, `relay status`, `threads remote list`, `budgets *`                         | a precondition with its own recovery hint (the feature is off)                                                                    |
| `config get\|unset\|diff\|search\|schema`, `plugins list\|info\|permissions\|revert`, `skills show`, `tools`, `threads messages` | conditional or computed text (column widths, per-part message text, value layers, filtered rows) a render spec cannot express yet |

A hand-written command at the generated path wins (its table entry must name the operation: `test/generated.test.ts`
checks it); one at another path lists the operation in its `replaces` field (`wake` replaces `wake.me`, `tools` replaces
`tools.list`, `activity` replaces `activity.list`). A hand-written group gets the remaining generated verbs as subcommands (`notre triggers create`), so
does a hand-written leaf without arguments (`notre tools search`); a leaf with a positional argument (`wake <thread>`)
cannot also take verbs, so such operations stay reachable with `notre tool <id>`. `notre ops exposed [--json]` lists the
generated commands and which hand-written command overrides each other exposed operation.

**Clash policy.** Two exposures may ask for the same spelling (two plugins' `cli.path`, an alias equal to another
command's path). One function decides, when the generated table is built from the cached manifest
([src/exposed/plan.ts](src/exposed/plan.ts) `planAll`), so `--help`, completion, the REPL and `notre ops exposed` agree:

1. Hand-written commands (and `replaces`) win, as above: the operation is overridden, not dropped.
2. A primary path beats an alias: an alias that another command's path or a hand-written command holds is dropped, and
   two aliases on one path are both dropped; the command keeps its own path.
3. Two primaries on one path: neither gets it; both stay reachable with `notre tool <id>`.
4. A third-party plugin (installed or hot, per `plugins.list`, recorded in the manifest as each operation's `origin`:
   the plugin whose implementation wins, unless any built-in plugin implements the operation, so a plugin file that
   replaces `threads.list` keeps `notre threads list`; `verification/acceptance/test/03`) generates commands, aliases included, only
   under its own group, the first segment of its operation id, and that
   group may not be a built-in name: every built-in group (hand-written or generated) and `chat`, `serve`, `setup`,
   `lkg`, `tui`, `repl`, `tool`, `ops`, `guide`, `completions`, `help`, `version`, `status`, `wake`, `pair`. Its refused
   alias never costs a built-in command its alias. Built-in plugins may name any path (`notre ps`).
5. Every drop is reported with its reason and fallback (`notre tool <id>`, or the command's own path for an alias):
   `dropped` in `notre ops exposed [--json]`, and a `!` diagnostic line in `notre plugins info <id>` for that plugin's
   operations (also in its `--json` `diagnostics`).

Without the plugin manager (no `plugins.list`) every operation counts as built in. Tests: `test/generated.test.ts`
"clash policy" (each rule fails with the policy removed) and the installed `notes` plugin, whose `ps` alias is dropped
and reported while `processes.list` keeps it.

**Lazy: a cached manifest per generation.** Building the table needs `tools.list`, which needs the plugins. So the
exposed operations (id, kind, description, flags, input schema) are cached in
`$NOTRECODE_HOME/cache/cli-commands/<project hash>.json`, keyed by a stat signature (path, mtime, size) of what decides
exposure: `config.json`, `trust.json`, `plugins.lock.json`, the plugin directories of the home and the project, the
project's `.notrecode/config.json` and the CLI build itself. Each `notre` reads it (about 1 ms, `verification/bench/generated-table.ts`).
Help, completion and a path the hand-written tree does not know need it current: when the signature differs, the full
runtime boots once, calls `tools.list` and rewrites it (about 0.4 s on this machine), then the command runs. Hand-written
commands, `-p` and prompts use it as it is and never boot for it. `notre serve` and the REPL rewrite it on every kernel
generation (`kernel.generations`), so a hot reload shows in the next `--help`. After editing a plugin's contract in a
checkout without touching those files, `notre ops exposed --refresh` rewrites it.

**Isolated plugins publish their schemas.** An installed plugin runs isolated, and the host used to register its
operations as plain `Schema.Json`, so `tools.list`, MCP and these flags saw an empty input schema. The child now sends
the JSON Schema of each operation's input and output with its `ready` frame (`OperationMeta.inputSchema` /
`outputSchema`), and the host attaches it to its `Schema.Json` contract (validation stays in the child).

Recorded output: `artifacts/generated-command.txt`, `artifacts/generated-help.txt`,
`artifacts/generated-destructive.txt` (refreshed by `test/generated.test.ts` with `NOTRECODE_SCREENSHOTS=1`),
`artifacts/backlog-{list,get,move,sync}.txt` (`test/backlog.test.ts`).

`notre tui` opens the full-screen terminal UI ([apps/tui](../tui/README.md)) on this command's booted kernel, or on a
`notre serve` with `--url`: the token is the pairing whose address that is (what `notre servers add` stored, resolved from
its `secret:ALIAS` here), else `$NOTRECODE_TOKEN` / `--token-env`, else this installation's own `server.tokens`. `cli.defaultInterface: tui` in config.json makes
bare `notre` on a terminal open it instead of the REPL (a prompt, `--agent`, `--model` or `--resume` keep the REPL).

## JSON contract and exit codes

Plan 13 decision 2: with `--json`, success prints the **bare operation output** on stdout (streams print JSONL); a
failure prints one envelope on **stderr** and nothing on stdout:

```json
{ "schemaVersion": 1, "ok": false, "error": { "code": "not_found", "message": "…", "hint": "…" } }
```

Without `--json`, a failure is two stderr lines, `error: …` and `hint: …`. `--quiet` drops human success output only.
Headless `--output-format json|stream-json` also selects the envelope. `--json` and failures never prompt.

## Notices

A plugin that decides not to do something a person must act on — this project's `.notrecode/` is untrusted, so its
triggers are not loaded — raises one `Notice` (`packages/kernel/src/notices.ts`, `raiseNotice`) instead of logging a
warning, and the CLI renders it in its own voice ([`src/notices.ts`](src/notices.ts)):

```text
project triggers in <project>/.notrecode are not loaded: the project is not trusted. Run `notre trust` to load them; this shows once.
```

One line, on stderr, with no timestamp, fiber id or `WARN` tag, printed at most once per project per installation —
`<home>/notices.json` remembers what was shown, so a second command stays quiet. It never prints under `--json` (stderr
belongs to the envelope), under `--quiet`, or when stdout is piped into another program; `notre doctor`'s `trust` check
and `notre trust status` keep reporting the same fact as their own output, so nothing is lost by silencing it. A process
whose entry point wires no sink (a `notre serve` daemon, a runtime a test boots) logs the line instead.
Recording: [artifacts/notices.txt](artifacts/notices.txt); tests: [`test/notices.test.ts`](test/notices.test.ts).

| Exit | Codes                                                                                           | Typical cause                                                                                                 |
| ---: | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
|    0 | —                                                                                               | success, `--help`, `--version`                                                                                |
|    1 | `operation_failed`, `config_invalid`, `server_unreachable`, `timeout`                           | an operation failed; a turn ended `failed`                                                                    |
|    2 | `unknown_command`, `unknown_option`, `missing_required`, `unexpected_argument`, `invalid_value` | argv parse errors (`effect/cli`'s `CliError`, intercepted in `runCli`), input that fails the operation schema |
|    4 | `not_found`                                                                                     | `*NotFound` operation errors, an unknown operation id, `-c` with no thread                                    |
|    5 | `not_applied`                                                                                   | `GenerationRejected` (a plugin change the kernel refused)                                                     |
|  130 | `cancelled`                                                                                     | Ctrl-C / SIGTERM; a headless turn that ended `cancelled`                                                      |

`src/errors.ts` owns the classification (`codeOfTag`: a `…NotFound` tag is 4) and the rendering; `runMain` in
`src/cli.ts` turns any failure into the rendered form and the exit code, and `main.ts` only sets `process.exitCode`.
A tagged error without a message is rendered from its tag and fields (`ThreadNotFound (thread nope)`), never as raw JSON.

## Headless: `notre -p`

`notre -p "<prompt>"`, or the prompt on stdin (`printf … | notre -p`, or `-p -`), runs one turn and exits. Thread: a new one
titled from the prompt, `-c/--continue` (the most recently updated thread of this project, via `threads.list
{project, limit: 1}`), or `-r/--resume [<threadId>]` (no id continues the most recent thread). Also `--agent`, `--model`, `--workspace` (new thread only),
`--permission-mode ask|auto-edit|full-auto` (calls `approvals.setMode` for the thread first), `--yes`.

| `--output-format` | stdout                                                                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text` (default)  | the assistant text as it streams; tool, approval and run lines on stderr                                                                                                                                                        |
| `json`            | one `result` object (below), nothing else                                                                                                                                                                                       |
| `stream-json`     | JSONL: `system` (`subtype: "init"`, agent, model, cwd, attached files), then `step_start`, `delta`, `tool_call`, `tool_result`, `approval`, `compacted`, `step_finish`, `turn_finish`, `run` (lifecycle) … and a final `result` |

Every stream-json line carries `type`, `seq` (strictly increasing, assigned under one lock across the two sources:
`agent.events` and `runs.watch`), `at`, `session_id` (= `threadId`, Claude's name), `threadId` and `runId`.
`--include-partial-messages` adds `reasoning_delta` and the journal's `run_activity` lines. The `result` object is
Claude-shaped where the fields mean the same thing:

```json
{
  "type": "result",
  "subtype": "success",
  "is_error": false,
  "result": "<exactly the text-mode stdout>",
  "structured_output": {},
  "session_id": "…",
  "threadId": "…",
  "runId": "…",
  "state": "completed",
  "reason": null,
  "num_turns": 2,
  "duration_ms": 55,
  "usage": { "input_tokens": 24, "output_tokens": 8, "cached_tokens": 0 },
  "total_cost_usd": 0
}
```

`result` is built by the same transcript function that writes text mode, so the two are equal by construction (tested).
`num_turns` counts model steps; usage and cost come from `usage.report` grouped by the thread since the turn started.

**Approvals.** `--yes` approves every parked call; a terminal in text mode asks `y/n`; anything else (a pipe, `json`,
`stream-json`) exits 1 with both ways out (`--yes`, or `notre runs approve <runId>` from another shell) and the run stays
parked. **`--json-schema '<schema>'`** (inline JSON or a file path) appends an instruction to the message, then decodes
the final answer (the last step's text, a ` ```json ` fence stripped) with
`SchemaRepresentation.fromJsonSchemaDocument`; the value is `structured_output`, a mismatch exits 1 with the raw text
still in `result`. **`@path`** mentions attach the file's content as an extra text part (text files up to 256 KiB); an image or PDF (`.png`, `.jpg`, `.gif`, `.webp`, `.pdf`, up to 20 MiB) is read here, sent as a base64 `attachments` entry of `messages.send` and kept by the artifacts plugin, so vision models see it. `notre chat --attach <file>` (repeatable) sends any file that way; a missing or oversized one fails before anything is posted (`test/attachments.test.ts`, recorded in `artifacts/chat-attach*.txt`, `artifacts/print-mention-image.txt`, `plugins/artifacts/artifacts/artifacts-list.txt`).

**Ctrl-C** interrupts the main fiber. The turn's finalizer calls `agent.interrupt` and waits (bounded, 10 s) for the run
to reach a terminal state; the driver of the run (`runs.approve` drives a resumed run in this process) is forked
detached, so it reaches the step boundary where the interrupt cancels the run instead of dying mid-step. Exit 130, and
`notre runs show <id>` says `cancelled`. A second Ctrl-C exits at once.

## The REPL

Bare `notre` on a terminal (or `notre repl`). Type a message to run a turn; text streams as it arrives. A parked approval
prints a card (`⏸ approval needed: … /approve to run it, /reject [reason] to refuse`) and the run waits — answer it here
or from any shell.

| Input                                  | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/new [title]`                         | a new thread now (with a title) or with the next message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `/threads`, `/switch <id>`             | `threads.list` for this project; open another thread and show its last messages                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/model [id]`, `/agent [id]`           | `models.list` / `agents.list`, or use one for the next turns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/approve`, `/reject [reason]`         | answer the current run's approval and follow the resumed run in the foreground                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/interrupt`                           | `agent.interrupt` on the current run (Ctrl-C during a turn does the same)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `/steer [--now] <text>`, `/now <text>` | `agent.steer` on the current run: at its next step, or now (the step in flight stops and the next starts with it)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| typing during a turn                   | Enter steers the running turn (`next-step`); `/now <text>` steers it now. Prints `[steer queued\|delivered\|applied]`                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `/<plugin command> [words]`            | a plugin's `ComposerCommand` (the web composer's `/` commands) run as its operation's `notre` command: the words are that command's flags and arguments over the declared input, and `opens` moves the session to the thread the answer names. `/compact` (agent-loop), `/fork [at-seq]` (threads), `/handoff [agent]` (handoff, `--mode continue` too), `/rewind [checkpoint-id]` (checkpoints), `/inbox [status]` (inbox), `/usage` (usage, `--group-by thread`), `/archive`…; a word fills the operation's next open positional, a flag any field |
| `/plan [off\|approve]`                 | `agent.mode` (plan mode: queries only, the agent answers with a plan); `approve` runs `agent.plan.approve` and follows the build turn                                                                                                                                                                                                                                                                                                                                                                                                                |
| `/context`                             | `notre context <thread>` for the current thread: tokens per section, window, cache hit rate, compaction preview                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/status`, `/help`                     | session state and `runtime.info`; every command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/exit`, `/quit`, Ctrl-D               | leave; a parked run is named with the `notre runs approve` line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/<command …>`                         | any table command not marked `repl: false` (`/runs list`, `/ops describe threads.list`), run in the REPL's own runtime                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `!<cmd>`                               | `shell.run` in the project as the human participant (humans are exempt from approval asks)                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `@path` in a message                   | attaches the file's content (images and PDFs as attachments)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Table commands run through `runMain` with a `SharedRuntime` reference set, so `withCliRuntime` reuses the REPL's kernel:
a second boot in the same process would run `runs.recover` and could resume the REPL's own in-flight run.

On a terminal the REPL reads keys with Effect's `Terminal.readInput` (raw mode) into a small line editor
(`plugins/cli-repl/src/line-editor.ts`, a pure reducer: cursor movement, Ctrl-A/E/U/K/W, history with up/down, Tab completion of slash
commands). No TUI library: `Prompt.text` has no history or completion, but `readInput` gives every key, which is all a
line editor needs. The default terminal ends its key queue on Ctrl-C/Ctrl-D/Esc, so the REPL reopens the reader after a
quit key and only stops on real end of input. Ctrl-C clears a line; on an empty line it arms, and a second Ctrl-C
leaves. During a turn, Ctrl-C interrupts the turn and a second one leaves the REPL. On a pipe the REPL reads lines with
`Terminal.readLine` (line mode, used by the tests). Every entered line is appended to `$NOTRECODE_HOME/history` (mode
600); the last 1000 are loaded at start. Closing the REPL loses nothing: threads and runs are durable, and
`notre repl -r <thread>` or `notre -c -p` continues.

`notre -r` (or `notre repl -r`) with no id on a terminal opens a picker of this project's ten most recent threads before the
prompt: each row is the age, the title and the thread's last message, up/down (or a digit) moves, Enter opens the thread
and prints its history (`plugins/cli-repl/src/thread-picker.ts`, a pure reducer over the same keys as the line editor). Off a terminal the
same flag continues the most recent thread, like `-c`, and one line says so. `--resume <id>` takes the whole id or the
unique prefix the prompt prints (`threads.get` resolves prefixes with the kernel's `resolveIdPrefix`).

## Completions, guide, context variables

`notre completions bash|zsh|fish` prints a shim that calls `notre __complete -- <words…>` (the last word is the one being
completed) and offers its lines; `__complete` is dispatched before `effect/cli` parsing, never listed, and boots the
core profile only for thread/run ids (agent ids also boot the agent-loop capability). Install lines are in the script
header and in `notre guide completions`.

`notre guide [chapter]` explains concepts (overview, threads, runs, agents, models, workspaces, plugins, ops, config,
serve, fleet, federation, json, headless, repl, env, completions); `notre guide commands [group] [--json]` prints the
table.

**Context variables** (plan 13 §4.13). The CLI's `cli-context-env` plugin (loaded with the tools built-in) wraps every
`shell.run` with `export NOTRE_THREAD_ID=… NOTRE_RUN_ID=… NOTRE_PROJECT=… NOTRE_WORKSPACE=… NOTRE_HOME=… NOTRE_CLI=…;` from the
call's invocation scope, `RunScope`, `workspace.root` and the runtime config (values single-quoted). It is an `around`
contribution, not `prepare`: the kernel re-admits a prepared input, so a rewritten command would no longer match the
approval a person gave. Consumers: `threads show|export|fork`, `workspaces integrate` default to `$NOTRE_THREAD_ID`,
`runs show|approve|reject|cancel` to `$NOTRE_RUN_ID`; `NOTRE_PROJECT` is the project when `NOTRECODE_PROJECT` is unset;
`notre status` prints the ones that are set. `NOTRE_CLI` is the binary, or `node <entry>` when run from a script.

## Profiles and laziness

Two profiles compose the runtime (`@notrecode/runtime`) with the CLI's built-in entries:

1. **Core** (`src/runtime.ts`'s `withCoreRuntime`): `local()` with the runtime's built-in plugins only — threads, runs,
   usage, decisions, `runtime.info`. `threads`, `runs`, `plugins` and the bare `notre` status use it.
2. **Full** (`src/profile.ts` + `withCliRuntime`): core plus one entry per capability, in this order — models (with
   provider plugins and the scripted provider), tools-core + approvals, instructions, memory, workspace,
   checkpoints, processes, code-intel, agent-loop, watchtower. Checkpoints, processes, code-intel and watchtower are `load` entries: their
   modules are imported only when the command turns them on, so `notre status` and `notre threads list` never evaluate
   them. `chat`, `-p`, the REPL, `op run/watch`, `serve` and `runs approve|reject|cancel|resume|retry` turn every capability on (one
   plugin set, so a parked turn resumes on the plan it pinned); the other commands list what they need (`ps`: tools +
   processes; `checkpoints`: tools + workspace + checkpoints; `code`: tools + code-intel; `agents`/`runs kinds`: agent-loop;
   `models`: the providers; `watchtower`: watchtower (+ models for `scan`, whose model summary is opt-in); `usage`/`decisions`: the core profile only). The `watchtower` entry registers `watchtowerPlugin` (git cache under the runtime's home) and `watchtowerWeeklyPlugin` (run kind `watchtower.weekly`) under one id: `plugins.builtin.watchtower.config` is `WatchtowerOptions` plus `weekly: WeeklyOptions`. Capabilities a command does
   not list stay off by default; a `plugins.builtin.<id>.enabled` in config turns one on or off (checkpoints:
   `{ eachTurn? }`; processes: `{ requestTimeoutMs?, spawnTimeoutMs?, followPollMs? }`, supervisor under the runtime's
   home; code-intel: `CodeIntelSettings`, format-on-write and diagnostics on), and unknown ids still fail. The approval
   policy treats `processes.start/stop/restart` like `shell.run`; the default agent gains `code.diagnostics`,
   `code.symbols`, `processes.start/list/logs/stop` and `checkpoints.list` when their plugin is loaded.
3. **Registry only** (`notre ops`): `src/contracts.ts` defines the operation contracts and no implementations, and
   `src/commands/ops.ts` boots `makeKernel([contractsPlugin])` inside `Effect.scoped`. No SQLite, no model provider, no tools, no
   agent loop — the structural test asserts the built entry and the `ops` chunk do not contain the provider code.

**Plugin files.** One-shot commands load the installation's and (trusted) project's `*.plugin.ts` files once (never watch), so a
plugin that replaces or decorates an operation serves `notre threads list` exactly as it serves `notre serve`. When no source
directory holds a plugin file (or `plugins.load` is `off`) the plugin host is never imported and the command keeps its
profile; deciding this asks the trust store first, like the runtime, so an untrusted project's `.notrecode/config.json` is
never read and its plugin directories never count. When plugin files exist, the command boots every capability, because a plugin may extend any of them
(`agent.run`, `models.invoke`…) and a missing target would reject the whole plugin set. `notre serve` honours
`plugins.load` (default `watch`): an edited plugin becomes a new generation without a restart. `notre runs approve|cancel`
boot every capability, so answering an agent turn from another shell resumes it on the plugins it pinned.

**Safe mode** (`notre --safe`, `NOTRECODE_SAFE=1`) skips all of that: the runtime loads with no profile and no project
document (`ConfigLayers.load({ safe: true })`), one-shot plugin discovery answers `off` without reading a plugin file, and
`notre serve` starts no plugin host. It still serves the command's compiled capabilities, so `notre --safe threads list`,
`notre --safe config set …` and `notre --safe serve` work while a broken profile or plugin file is fixed.

Each command is a dynamic `import()` from `src/cli.ts`, and `profile.ts` (the only module that imports provider modules)
is itself imported at run time by `withCliRuntime`. The rolldown bundle keeps those as separate chunks, so the laziness
survives bundling, not just source execution.

The project directory is threaded through `NOTRECODE_PROJECT`; each boot provides one invocation — the installation's
configured `participant` (default `local`, human), scoped to the project, fresh correlation id — so provenance, memory
filing and approval-mode resolution see the same caller. Commands wait for the runtime's boot `runs.recover` before
starting work, so recovery can never resume a run this command just created.

**Remote commands.** `notre fleet enroll|workers` and `notre tests run` drive the coordinator that `notre serve` hosts: they read
`server.host`/`server.port` (or `--url`) and authenticate with the first `server.tokens` entry's secret, then call
`POST /invoke/<operation>` on the transport. Fleet and federation are installation settings (`fleet.enabled`,
`federation.enabled`); a command run against an installation without them fails with the key to set instead of starting a
private coordinator. `notre worker join` is the exception: it boots no runtime at all and only runs `@notrecode/fleet`'s
worker daemon.

## Chat and approvals

`notre chat`, `notre -p` and the REPL share one turn driver (`src/turn.ts`): subscribe to `agent.events` (before starting the
turn, so the first delta is not lost), post the message with `messages.send`, call `agent.run` with `wait: false` (the
run id is known at once, so Ctrl-C can interrupt it), follow `runs.watch`, and answer parked approvals. Text deltas
stream to stdout; tool and approval notices go to stderr.

`notre chat new "<text>" --workspace` turns on the workspace plugin's `autoWorkspace` for the profile, so `threads.create`
provisions a real JJ workspace beside the project in the same call and prints its path on stderr. The turn's file and
shell tools then resolve inside that workspace (`workspace.root`), not the project. If provisioning fails, the thread is
archived and the command fails with the JJ reason and how to recover. The flag needs `new`: an existing thread's
workspace is created explicitly (`workspaces.create` through `notre op run`), never retroactively. `notre workspaces list`
shows thread → base → directory, and `notre workspaces integrate <threadId>` lands the thread's revisions on its base.

When the turn parks (`waitingApproval`), the command reads the run with `runs.get` and either:

1. asks `y/n` with `effect/cli`'s `Prompt.Confirm` on a terminal, then calls `runs.approve` / `runs.reject` (which drive
   the resumed run in this process), or
2. with `--yes`, approves every parked call without asking.

Without a terminal and without `--yes`, it fails with a hint (`--yes`, or `notre runs approve <id>` from another shell)
instead of hanging. `runs.watch` follows the run's lifecycle on stderr alongside the deltas.

Approval policy comes from `tools-core`'s `approvalsPlugin`, with its default mode read from the installation's
`approvals.mode` (a project file may tighten it). An agent cannot approve itself: `runs.approve` is guarded.

Use `--model` to pick a model (`anthropic/claude-sonnet-4-5`, `deepseek/deepseek-chat`, …) and `--agent` for a configured
agent. Model accounts come from `plugins.builtin.models.config.accounts` in `config.json` (each `apiKey` is a
`secret:ALIAS` reference; the values resolve from the environment at boot). Anthropic, OpenAI, DeepSeek and OpenRouter
are wired; any other account provider with a `baseUrl` gets an OpenAI-compatible client.

## Scripted model (tests and demos)

A turn may carry `match`, a regular expression tested against the conversation's first user message: turns with one are taken per conversation in file order, so a coordinator and its subagents each replay their own turns whatever order their calls interleave in (`test/scripted.test.ts`). `NOTRECODE_SCRIPTED_MODEL=/path/to/turns.json` registers `scriptedModels` — a real provider (same decoding, usage, cost and
spans as the HTTP ones) that replays a script instead of calling an API. When the script is set and no default model is
configured, the default agent uses `scripted/default`.

```json
[
  { "text": ["Reading."], "toolCalls": [{ "name": "fs_read", "params": { "path": "notes.txt" } }] },
  { "toolCalls": [{ "name": "fs_edit", "params": { "path": "notes.txt", "edits": [{ "old": "hello", "new": "goodbye" }] } }] },
  { "text": ["Done."], "usage": { "inputTokens": 10, "outputTokens": 2 } }
]
```

A turn's fields mirror `ScriptedTurn`: `reasoning`, `text`, `toolCalls` (`id`, `name`, `params`), `usage`, `fail`,
`failAfterParts`. A bare array or `{ "turns": [...] }` both work. The file is read only by commands that can call models,
so a broken script never affects `notre ops`.

## Build and packaging

`node apps/cli/build.ts` (or `pnpm exec node apps/cli/build.ts`) builds the following; `--out-dir <dir>` writes elsewhere
(the acceptance tests own their bundle while this package's system test rebuilds `dist/`), `--no-binaries` skips Bun:

1. `dist/notre.mjs` — a minified, tree-shaken rolldown ESM bundle for Node with code-split chunks (dynamic imports stay
   lazy). Its entry is a few hundred bytes that imports `start` lazily, so a build whose modules fail to load still
   reaches the [last-known-good fallback](#last-known-good-build); capability code lives in `dist/chunks/`. Next to it,
   `dist/.source-commit` records the Git commit the bundle was built from, so a launcher can run the bundle only while
   the checkout still points at that commit (a tarball without Git metadata skips it and the line says so).
2. `dist/notre-bun-bytecode` — **the default install artifact**: when `bun` is on `PATH`,
   `bun build --compile --minify --bytecode --format=esm` of `dist/notre.mjs` (one self-contained ~80 MiB executable, no
   Node needed). It compiles rolldown's output, not the sources: Bun 1.4.2 drops the namespace of an `export * from` an external
   module (`ws`, re-exported by `@effect/platform-node-shared/NodeWS`, which only the server path loads), so the binary's `notre serve` died with a `ReferenceError` while every other command ran
   ([plans/upstream-issues.md](../../plans/upstream-issues.md) row 4); `test/bundle-serve.system.test.ts` starts `notre
   serve` from both artifacts. `--plain-binary` also builds `dist/notre-bun` (no bytecode, slower start; kept for comparison). The build
   does not fail when bun is unavailable (`nix run nixpkgs#bun -- node apps/cli/build.ts`); it prints that it skipped
   it. `--format=esm` is required: the bytecode variant defaults to CJS, which rejects the entry's top-level await.

**Install** (the binary is the default; the bundle stays for Node-only machines and the LKG gate):

```sh
node apps/cli/build.ts                                         # dist/notre.mjs + dist/notre-bun-bytecode
install -m 755 apps/cli/dist/notre-bun-bytecode ~/.local/bin/notre  # the default: Bun bytecode binary
notre lkg promote --from apps/cli/dist && notre lkg install-shim    # pin it as last known good (optional)
```

Later updates: `notre upgrade` (see [Upgrading](#upgrading)).

### Release binaries (macOS and Linux)

`node apps/cli/build.ts --targets <os>-<arch>[,…]` builds the GitHub Release set instead of the local artifacts: one
`bun build --compile` per target, named `dist/notre-<os>-<arch>`, then `dist/SHA256SUMS`. Targets are `darwin-arm64`,
`darwin-x64`, `linux-x64`, `linux-arm64`; an unknown name fails the build rather than shipping a partial set, and
`--targets` cannot be combined with `--no-binaries`.

```sh
node apps/cli/build.ts --targets darwin-arm64,darwin-x64,linux-x64,linux-arm64
cd apps/cli/dist && shasum -a 256 -c SHA256SUMS   # or: sha256sum -c SHA256SUMS
```

Bun cross-compiles, so one host (a Linux runner in CI, an arm64 Mac here) produces all four assets; it downloads each
target's own runtime on first use, so a release build needs the network but not the target OS. Every asset is the same
`--compile --minify --bytecode --format=esm` build of `dist/notre.mjs`, with the same reasons as `notre-bun-bytecode` above.
The compile order matters: Bun 1.4.2 drops an `export * from <external>` binding when it bundles the sources
([plans/upstream-issues.md](../../plans/upstream-issues.md) row 4), so the binaries are compiled from rolldown's output.

`.github/workflows/release-cli.yml` runs that command on a `cli-v*` tag (or by hand with an existing tag), refuses a tag
that does not match the built binary's `--version`, verifies `SHA256SUMS`, smoke-runs the runner's own asset, then creates
or updates the GitHub Release with the four assets, `SHA256SUMS` and `SHA256SUMS.sig` (an Ed25519 signature `notre upgrade`
checks). It builds on one Linux runner (`RELEASE_RUNNER`, else `ubuntu-24.04`): the darwin assets
are cross-compiled, not built on a Mac (open item 21 below).

**Verifying a download** (`shasum` on macOS, `sha256sum` on Linux), exactly what the `get-help` one-liner does (plan
`help-link` §5.4):

```sh
curl -fsSLo notre "https://github.com/<owner>/<repo>/releases/download/cli-v<version>/notre-<os>-<arch>"
curl -fsSL "https://github.com/<owner>/<repo>/releases/download/cli-v<version>/SHA256SUMS" | shasum -a 256 -c - --ignore-missing
```

`--ignore-missing` lets one `SHA256SUMS` cover all four assets: only the file present in the directory is checked.

**Startup, Node bundle vs Bun bytecode binary** (`hyperfine -N --warmup 5 --runs 30`, Apple M4, Node 24.11.1, Bun from
nixpkgs, a home with one thread, load average 17–20 from other agents, so read the minimums; 2026-11-24):

| Command        | Node bundle mean / min | Bun bytecode mean / min |
| -------------- | ---------------------- | ----------------------- |
| `--version`    | 124 / 78 ms            | 72 / 51 ms              |
| `ops --json`   | 144 / 106 ms           | 64 / 58 ms              |
| `threads list` | 188 / 156 ms           | 104 / 93 ms             |

An earlier run at load 17 (same build minus the slim below) gave `--version` 81 / 67 vs 47 / 39 ms and `ops --json`
122 / 92 vs 76 / 61 ms. The binary is 1.7–1.9× faster on every command; the 50 ms warm budget still needs an idle
machine to confirm ([plans/17-verification-debt.md](../../plans/17-verification-debt.md) T1).

**What a command loads** (bytes of `dist/chunks` a Node process imports, traced with a `module.registerHooks` load
hook; deterministic, unlike the timings): `--version` 7 chunks / 562 KiB (effect core, `effect/cli`, the command table),
`ops --json` 40 / 1.0 MiB, `threads list` 79 / 2.5 MiB. Slimmed: the backup built-in's archive code now loads on its
first call instead of at every boot (`threads list` 2 587 838 → 2 578 307 bytes, same tree A/B).

XState and `FetchHttpClient` are out of the shared chunks. The agent loop and the watchtower import their run-body helpers
from `@notrecode/runs/authoring`, not from the package index that also exports the engine, so the runs engine and its
state machine load only with the runs built-in. `start` no longer provides a fetch client: `invokeServer` (`--remote`)
provides its own, and the profile imports `effect/http/FetchHttpClient` when a provider plugin sets up. Static import
closure of the `profile` chunk, which every kernel command loads (same tree A/B, `--no-binaries`, 2026-11-25):
1 368 549 → 1 224 861 bytes (−143 688), 32 → 31 chunks, with no `xstate` or `FetchHttpClient` chunk.
`hyperfine -N --warmup 5 --runs 40 'node dist/notre.mjs op run threads.list'`, Apple M4, load average 23–25: 252 / 192 ms
→ 238 / 190 ms (mean / min), inside the noise on this machine; the bytes are the claim. `test/cli.system.test.ts` fails
if either module comes back into the profile's static closure.

The CLI detects a Bun runtime (`process.versions.bun`) and passes `SqlitePlatform.bun` from
`@notrecode/storage-sqlite`, because Bun's `node:sqlite` refuses the option the Node driver always passes. The Node
bundle marks `bun:sqlite` external, so Node never imports it.

Run from sources with `node apps/cli/src/main.ts …` (Node 24 strips the types). Install the bundle as `notre` with a
one-line launcher, or copy the compiled binary.

## Last known good build

The worst-case fallback: when the main build is broken (a bad edit, a half-finished refactor, a failed dependency
update), `notre-lkg` still runs the last build that was proven to work, on the same installation home. Hot reload stays the
everyday safety net; this is for when the CLI itself no longer starts.

```sh
notre lkg promote                    # build this checkout, gate it, pin it (or --from apps/cli/dist)
notre lkg install-shim               # notre-lkg into ~/.local/bin (and $NOTRECODE_HOME/lkg/bin)
notre-lkg threads list               # runs the pinned build; nothing from the checkout
notre lkg rollback [<id>]            # point notre-lkg at an earlier pinned build
notre lkg config --auto-fallback on  # a boot crash re-runs the same command on the LKG
```

**Store.** Plain files under `$NOTRECODE_HOME/lkg` (`NOTRECODE_LKG_ROOT` overrides), so the shell launcher reads them without
running any notrecode code:

```
settings.json        autoFallback (default off), keep (default 3), gateTests (default none)
current              the id notre-lkg runs; replaced with a rename, moved only by a passing gate or a rollback
versions/<id>/       <version>-<sha256 of dist, 12 hex>
  manifest.json      source (jj change + commit, or git commit), build and promotion time, node path,
                     the migrations the build knows, every gate check
  dist/              notre.mjs + chunks/ (+ the Bun bytecode binary when the build had one)
  gate.log, node-path
staging/             the candidate under test; removed whatever the outcome
logs/gate-*.log      the output of refused candidates
bin/notre-lkg          the launcher
```

**Health gate.** `promote` copies the build into staging (`--from`) or builds the checkout there (`node
apps/cli/build.ts --out-dir`), then runs it as separate processes on homes of its own; the first failure refuses it
(exit 5, `not_applied`, the log path in the hint) and `current` does not move:

| Check        | Passes when                                                                                                                                                                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `boots`      | `--version` exits 0 and prints a version                                                                                                                                                                                                                             |
| `ops`        | `ops --json` lists the registry, `threads.create` included                                                                                                                                                                                                           |
| `storage`    | `status --json` and `threads list --json` succeed on a copy of the live data: `config.json` minus `dataDir`/`sqlite`, and a `VACUUM INTO` snapshot taken over a read-only connection, so the live database is never opened for writing                               |
| `serve`      | `serve --port 0` on a home of its own (a random token for the probe) prints its URL within 60 s; the gate then stops it. The server path loads code no short command does: a Bun binary once crashed on `serve` alone ([plans/20-build.md](../../plans/20-build.md)) |
| `migrations` | the build's migrations (applied to a fresh home by `plugins list`) cover every `_migrations` row of the live data for the plugins it has                                                                                                                             |
| `tests`      | only with `gateTests` / `--test`: `pnpm exec vitest run <files>` in the checkout                                                                                                                                                                                     |

`boots`, `ops`, `storage` and `serve` run for the Node bundle and again for the Bun bytecode binary when the build has one (the
non-bytecode binary is dropped: the launcher never runs it and nothing checked it). The candidate runs with
`NOTRECODE_LKG_ROOT` cleared and its own home, so it can never fall back on the live LKG and pass by accident. Promoting a
build identical to the current one is a no-op; every promotion keeps the newest `keep` versions (the current one always
stays). On this machine a `--from` promote takes ~1.7 s and a full build-and-gate with Bun ~4.6 s (Apple M4, load ~16).

**Launcher.** `notre lkg install-shim` writes a POSIX `sh` script (`src/lkg/shim.ts`). It reads `current`, sets
`NOTRECODE_LKG_ID`, and `exec`s that version's Bun binary, else its bundle on the recorded Node (else `node` on PATH;
`NOTRECODE_LKG_RUNTIME=node` forces the bundle). It imports nothing from the working tree, the package manager or `~/.notrecode`
code, which is what makes it work when those are broken; `test/lkg.system.test.ts` deletes the builds it promoted and
runs it with a PATH of only Node and `/bin`.

**Data compatibility.** The LKG uses the same `NOTRECODE_HOME` (threads, accounts and settings are there). Migrations are
forward-only and per plugin (`_migrations`), so:

1. `promote` refuses a build that is older than the data (`migrations` check);
2. `rollback` refuses a target older than the data unless `--force`;
3. when the main build has migrated past the LKG since, the LKG prints at start what it does not know and the way out
   (promote a newer build, or `NOTRECODE_HOME=$(mktemp -d) notre-lkg …`). A warning, not a refusal: most commands never
   touch the newer tables.

**Automatic fallback.** `src/main.ts` only imports `start.ts` lazily. If that import, the modules behind it, or the
entry's setup fail before a command is dispatched, `src/lkg/launcher.ts` prints the error and `hint: run last known
good <id> … with: notre-lkg <same arguments>`. With `notre lkg config --auto-fallback on` it runs the LKG with the same
arguments and stdio and exits with its code. Nothing was dispatched, so nothing runs twice; a failure inside a command
never falls back. A build started by the launcher never falls back again. If the breakage is in a chunk the fallback
shares, the entry still prints the `notre-lkg` hint.

**Two levels of last known good.** They cover different failures and compose:

| Level                  | Unit                | Fails over when                                              | Mechanism                                                                                                      |
| ---------------------- | ------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Plugin (`plugin-host`) | one hot plugin file | it fails its `check`/setup or throws defects in probation    | make-before-break swap, content-addressed history, automatic revert, `plugins.revert` / `notre plugins revert` |
| Process (`notre lkg`)  | the whole CLI build | `notre` cannot start (or you choose to run the pinned build) | gated, pinned bundle outside the tree, `notre-lkg`, `autoFallback`, `notre lkg rollback`                       |

A broken plugin never needs the LKG: the running generation keeps serving and the history reverts it. The LKG is for the
code the plugin host itself runs on. Both use the same home, so a plugin history recorded by the main build is read by
the LKG too ([packages/plugin-host](../../packages/plugin-host/README.md)).

**Why local, not an operation.** `notre lkg` acts on the CLI's own files and must work when the kernel, the registry or
the runtime do not, so it is a `local` command in the command table rather than an operation; nothing else in the
harness needs it. The settings live in the store (`settings.json`) instead of `config.json` for the same reason: the
fallback must not depend on the configuration code it falls back from.

**Adopted from dshfiles' `dsh-lkg`** (`~/dev/dshfiles/scripts/dsh-lkg`, the user's repository; ideas reimplemented, no
code copied):

| Item                                                                  | Verdict | Why                                                                                                                                                |
| --------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Store with a `current` pointer that moves only after a health check   | adopt   | the core guarantee                                                                                                                                 |
| Candidate booted on its own home; refused one logged, store untouched | adopt   | a gate that touches live data is not a gate                                                                                                        |
| Stable launcher outside the versions, runs only the store             | adopt   | `notre-lkg` (shell, no Node resolution)                                                                                                            |
| Recorded runtime path with PATH fallback                              | adopt   | `node-path`                                                                                                                                        |
| Clone live data at every recovery start                               | adapt   | notrecode shares the home instead (no Host profile to rewrite); data drift is detected via `_migrations` and the gate snapshots with `VACUUM INTO` |
| Keep only `current`                                                   | adapt   | `keep` (default 3) so `rollback` has somewhere to go                                                                                               |
| Browser `client-boot`, preset migration, `turn` check                 | reject  | DSH-specific (web Host, Cordis presets); the CLI has no client to boot. A `turn` check spends tokens: not by default                               |
| `chflags uchg` immutability and the agent tool gate                   | defer   | worth it once agents run `notre lkg` themselves; today the store is written only by `notre lkg`                                                    |

**Limits.** The store is not write-protected (see the deferred row). The launcher is POSIX `sh` (no Windows `.cmd`
yet). A rollback is checked against the data only, not re-gated: the build passed the gate when it was promoted. The
`migrations` check relies on `plugins list` applying every plugin's
migrations to a fresh home; a plugin that migrates lazily on first use is compared only once it has.

## Upgrading

`notre upgrade [--check] [--from <dist>] [--source <checkout>] [--no-binaries] [--run [--yes]]` (`src/commands/upgrade.ts`, CLI-local: it
acts on the running binary, not on installation state, so it is not an operation; plans/09-decisions.md):

1. **Install kind** from where the code runs (`src/lkg/install-kind.ts`, pure): a path under `/nix/store/` is `nix`,
   a module under `/$bunfs/` (or no script and no checkout) is `bun-binary`, a script under `node_modules` outside a
   checkout is `npm` (pnpm when the path says so), a checkout above the module (sources or its `apps/cli/dist`) is
   `source`. Each kind prints its update command (`nix flake update notrecode` / `nix profile upgrade`, `npm|pnpm add
   --global @notrecode/cli@latest`, rebuild and copy the binary, `jj git fetch && jj rebase` + `pnpm install`).
2. **Candidate.** In a checkout it builds `apps/cli/build.ts` into the LKG staging directory (a check builds the bundle
   only); `--from` takes a dist you already have, for any kind.
3. **Preview.** The candidate runs `--version` and `plugins list --json` on an empty home; its migrations are compared
   with the installation's `_migrations`: `pending` ones apply when their plugin first runs, `unknown` ones mean the
   build is older than the data.
4. **Downgrade refused**: an older `major.minor.patch` than the running CLI, or any unknown migration (forward-only).
   The hint points at `notre lkg rollback <id> --force` for an intentional step back.
5. **Promote** through `notre lkg promote --from <candidate>`: the same health gate (boots, ops, storage on a snapshot,
   migrations), so `notre-lkg` keeps a working build whatever the upgrade does. `--check` stops after the preview.
6. **Run the install's update** with `--run` (`src/lkg/run-update.ts`): it prints the kind's one runnable command
   (`npm install --global …`, `pnpm add --global …`, `nix profile upgrade --regex '.*notrecode.*'`, or for a Bun binary
   with `--source <checkout>` a rebuild that copies `notre-bun-bytecode` over it) and executes it only with `--yes`. A
   checkout has none: fetching rewrites your history, so that stays with you.

Recorded: [artifacts/upgrade.txt](artifacts/upgrade.txt) (check with a pending migration, promote, refusal of a build
older than the data). `notre` does not replace a nix, npm or binary install itself: it prints the command (plans/13-cli.md
open question 6).

### One `notre serve`

`notre serve` is the only command that starts, opens or replaces this home's server (`src/commands/serve.ts`). A home runs
one server, because two would run its triggers and schedules twice, and every record names the build that wrote it
(`servers/served.json`, schema 3), so:

1. **Nothing serves**: it starts and stays in the foreground.
2. **The same build serves**: it prints `already running at <url>` and a one-use login link minted by that server (the
   store the code belongs in is its own), then exits 0; `--json` says `alreadyRunning: true`. A `--port`/`--host` it
   cannot honour is named on the same line, never ignored in silence.
3. **Another build serves**, older or newer (`relationOf`, `src/shared-server/build-id.ts`; a source checkout compares
   its commit with the one the server recorded): it is replaced without interrupting anything, then the command prints
   the old → new version and a fresh login link and exits (`src/commands/serve-replace.ts`).
4. **`--restart`** replaces the same build too: the one case with no automatic trigger, a wedged server.

`--open` opens the printed login link in the default browser (`src/browser-open.ts`: `BROWSER` when set, the platform
opener otherwise, never from a test's own pipe).

The replacement is a successor started from the CLI entry and environment you invoked. It writes to
`<home>/logs/serve.log`, boots its kernel, takes `servers/serve.lock`, and binds the same port once the old server lets
go (SIGUSR2). The old one stops accepting, so open pages reconnect and resume their streams, hands external CLI turns to
their keepers, lets every other run finish the step it is in and exits; past `NOTRECODE_SERVE_DRAIN_MS` (default 15 min)
it interrupts the rest, and the successor resumes them from the journal. The web Update panel and a core edit under hot
reload run the same handoff from inside the
server through the `serve.restart` operation, with the server's own entry. A build swapped in place by `notre-update`
(`dist-swap.ts`) keeps the old server's lazy chunks until it exits.

A server `notre serve install` runs stays under its service across a takeover (`src/serve-unit.ts`): the unit names
itself in `NOTRECODE_SERVE_UNIT`, which the server records. Under systemd, `notre serve` asks the running server to start
its successor inside the unit, and once the successor passed its probation the old server hands it the unit's main pid
(`systemd-notify MAINPID=`, allowed by the unit's `NotifyAccess=all`). A launchd agent cannot hand its process over, so
`notre serve` restarts the agent (`launchctl kickstart -k`) instead. A unit runs the build it was installed with; `notre
serve install --now` from another CLI moves it to that one. Reinstall a unit written before this (`notre serve install
--now`) so it carries both settings.

The old server watches its successor for `server.probationMs` (default 30 s; `NOTRECODE_SERVE_PROBATION_MS` overrides it)
and starts no new run meanwhile. A successor that dies before it binds, or within that window, gives the port back: the
old server binds the same address again, names itself in the lock and in `servers/served.json`, starts work again and
takes back the runs the successor leased once their leases lapse; `notre serve` says the new server stopped and names its
log. `notre serve` waits `server.restartReadyMs` (2 min by default) for the successor.

Proof: [two bundles and a systemd unit on cachyos](artifacts/serve-takeover.txt), `test/serve-once.system.test.ts`
(sources), `test/serve-running.system.test.ts` (the bundle: same build,
`--restart`, an older and a newer build) and [`serve-takeover.system.test.ts`](test/serve-takeover.system.test.ts) (a
checkout at another commit, a turn in flight, rollback after a successor is killed at boot or just after it binds).
Design: plans/03-harness.md "Zero-downtime `notre serve` restart".

## Backup and plugin scaffolds

`notre backup create | preview | restore` and `notre plugins create` are generated from the runtime's `installation.*`
and the plugin manager's `plugins.create` exposures (agent tools and MCP tools too): see
[packages/runtime](../../packages/runtime/README.md) design decision 19 and
[plugins/plugin-manager](../../plugins/plugin-manager/README.md#creating-a-plugin). Recorded:
[artifacts/backup.txt](artifacts/backup.txt), [plugins/plugin-manager/artifacts/plugins-create.txt](../../plugins/plugin-manager/artifacts/plugins-create.txt).

## Startup measurements

Apple M4 (10 cores), 24 GB, macOS 27.0.1, Node v24.11.1, rolldown 1.3.3, effect 4.1.5, hyperfine (nixpkgs), `-N
--warmup 3 --runs 15`, one warm installation home. **The machine was loaded** (load average ~15 on 10 cores, other
agents building and testing); compare rows within one table. Before = the CLI at the start of this change, after = waves
0 and 1.

| Command (Node bundle `dist/notre.mjs`, `--no-binaries`) | Before median | After median | After min | After peak RSS |
| ------------------------------------------------------- | ------------: | -----------: | --------: | -------------: |
| `ops`                                                   |       87.6 ms |      95.4 ms |   85.4 ms |        70.0 MB |
| `--help`                                                |       74.0 ms |      76.1 ms |   69.3 ms |        61.2 MB |
| `ops describe threads.list --json`                      |             — |      99.6 ms |   86.1 ms |        69.1 MB |
| `guide`                                                 |             — |      69.7 ms |   62.6 ms |        58.1 MB |
| `completions zsh`                                       |             — |      71.4 ms |   65.0 ms |        57.9 MB |
| `__complete -- ops describe th`                         |             — |      92.4 ms |   80.2 ms |        69.0 MB |
| `threads list` (core profile, SQLite)                   |      108.3 ms |     118.0 ms |  106.8 ms |        79.3 MB |
| `status` (core profile)                                 |             — |     122.1 ms |  105.4 ms |        79.1 MB |
| `node apps/cli/src/main.ts ops` (sources, type strip)   |     594.5 ms¹ |     587.8 ms |  510.9 ms |       178.7 MB |
| `node apps/cli/src/main.ts --help` (sources)            |     557.3 ms¹ |     521.3 ms |  446.0 ms |       158.8 MB |

¹ mean of a 15-run pass before the change (the source rows were not re-run with the old code). Before RSS: `ops` 64.4 MB,
`--help` 58.5 MB, `threads list` 77.9 MB. 30 runs per row, 5 warm-ups, load average 15.8–17 on 10 cores.

W1 wiring (sources, `node apps/cli/src/main.ts …`, hyperfine `-N --warmup 3 --runs 15`, Apple M4, load average 14.5–16.6
on 10 cores, so compare within the table; "before" for `ops` = the same tree with the four new contract modules taken
out of `registry.ts`, for `status`/`threads list` = the inbox built-in switched off in config):

| Command (sources)       | Before median | After median | After min | After peak RSS |
| ----------------------- | ------------: | -----------: | --------: | -------------: |
| `ops`                   |      578.8 ms |     575.1 ms |  518.0 ms |       178.7 MB |
| `completions zsh`       |             — |     521.0 ms |  464.3 ms |       159.9 MB |
| `--help`                |             — |     517.8 ms |  456.7 ms |       160.8 MB |
| `status` (inbox counts) |      769.2 ms |     761.2 ms |  715.6 ms |       235.6 MB |
| `threads list`          |      758.1 ms |     785.7 ms |  723.7 ms |       236.0 MB |

A resolve hook (`module.registerHooks`) logging which W1 modules load: `ops` loads the four `contracts.ts` only,
`completions zsh` none, `status` and `threads list` the inbox (its counts are part of `status`) and code-intel's
contracts (the config Schema), `ps` the processes plugin; none of them loads checkpoints, the processes supervisor
client (except `ps`) or the LSP client.

Reading it: `--help`, `guide` and `completions` stay at the ~70 ms Node floor (no runtime, no registry). `ops` costs
+8 ms and +5.6 MB: the registry grew from 79 to 85 contracts in the same window (threads search/export/import/fork,
`operations.explain`, `workspaces.status`) and `packages/runtime` gained modules other changes added, so the delta is
not all CLI code; the CLI's own additions on that path are the command table (data) and the `ops` module's runtime
import for `run`/`explain`. The completion script is a separate module (`completion-scripts.ts`), so `completions zsh`
does not load the registry. Bun bytecode binaries were not rebuilt for this change (`--no-binaries`).

Wave 2 (same sources, hyperfine `-N --warmup 2 --runs 8`, loaded machine, medians): `ops` 542.9 ms, `--help` 474.8 ms,
`completions zsh` 491.9 ms, `__complete -- threads sh` 515.3 ms — the same band as the W1 rows above, because every new
command (`agents`, `models`, `usage`, `decisions`) is another dynamic `import()` and the registry gained no contract. Only
`__complete agents show …` boots the agent-loop capability (agent ids come from its settings); thread/run completions keep
the core profile.

Generated commands, measured on the Node bundle on 2026-11-29 (`node apps/cli/build.ts --no-binaries`, then
`hyperfine -N --warmup 5 --runs 20 'node dist/notre.mjs --help' 'node dist/notre.mjs ops'`). `on` = this tree; `off` = the
same tree with one temporary line changed in `src/exposed/load.ts` (`return { commands: [] }` instead of planning the
table), built into another `--out-dir`, then reverted. Both bundles read the same warm manifest (one
`notre health list --json` on the home), so the only difference is the 351 generated commands the manifest carries: `--help`
lists 93 group words with them, 48 without. Four passes alternating on/off/on/off, 40 runs per cell, Apple M4 (10 cores),
16 GB, macOS 26.5.1, Node v24.21.0, hyperfine 2.0.0, load average 31 → 59 during the passes (other agents building), so
read CPU time and instructions; wall is an upper bound and the pass order moves it more than the change does.

| Command (bundle `dist/notre.mjs`) | Generated off: wall median (min) | Generated on: wall median (min) | CPU median, off → on | Instructions median, off → on |
| --------------------------------- | -------------------------------: | ------------------------------: | -------------------: | ----------------------------: |
| `--help`                          |              224.2 ms (183.9 ms) |             259.6 ms (223.8 ms) | 187 → 313 ms (+67 %) |         1516 → 2425 M (+60 %) |
| `ops`                             |              391.7 ms (258.2 ms) |             280.1 ms (245.2 ms) |  365 → 346 ms (−5 %) |          2712 → 2684 M (−1 %) |

`ops` is the control: a hand-written command never builds the table (`needsCurrent` is false for it), so both bundles run
the same code and the −5 % / −1 % spread is the load. **`--help` is not free on the bundle**: the generated table costs it
+0.13 s CPU and +0.9 G instructions (+60 %), reproducibly (instructions per run 1498–1541 M off, 2401–2446 M on). A CPU
profile of both bundles puts the extra work in the start step that attaches and prints the table (the `start`, effect/cli
`Command` and `schema-fields` chunks), and in process (`node apps/cli/bench/generated-table.ts 20`, same home) building
the tree takes 12.71 ms with the generated commands against 2.28 ms hand-written — so tree building is only the smaller
half of it. The 2026-11-24 A/B ran on sources, where the ~0.5 s type-strip boot swallowed both.

In process on the same home: reading the cached manifest 13.97 ms median (18.07 ms with the staleness check, p90 29.32 ms)
for 351 generated commands. A stale or missing manifest before `--help` costs one runtime boot: 809 ms mean against
448 ms current (5 runs).

What keeps it lazy: `src/cli.ts` imports only `effect/cli`, the command table (plain data), `errors.ts`, `output.ts`
and `settings.ts`, plus `exposed/` (the manifest reader and the schema-to-flags mapping, no runtime); every handler is a dynamic `import()` of its command module; `ops`/`describe`/`guide`/`completions`
never boot a runtime; `__complete` is dispatched before parsing; the headless, REPL (`@notrecode/cli-repl`) and turn modules are
only imported by `-p`, the REPL and `chat`. The bundle keeps them as separate chunks.

## Tests

`pnpm exec vitest run apps/cli` (in-process tests drive `runCli`/`runMain` with explicit argv, a `ConfigProvider` temp
environment, `Stdio.layerTest` for stdin, a scripted line-mode `Terminal` for the REPL and the buffered `Output`):

1. `test/contract.test.ts`: command-table invariants (operations registered, tree ⇄ table, `--help` shows the JSON
   shape); the envelope and exit codes (2 for `--bogus`/unknown command/missing argument/invalid input, 4 for unknown
   ids and `*NotFound`, exactly one envelope line on stderr, empty stdout); bare `--json` output; `--quiet`; bare `notre`
   without a terminal prints help; `ops describe` JSON Schema (`threads.create` input title, `threads.list` output
   items); `ops list --kind`; `ops run -`/`--input -` from stdin; `ops explain`; `guide`; `NOTRE_THREAD_ID` as the default
   thread and in `status`; `threads export | import -`, `fork`, `search`.
2. `test/completions.test.ts`: the three scripts call `notre __complete --`; candidates for subcommands, flags, choice
   values, operation ids, chapters, live thread ids (also for `--resume`).
3. `test/headless.test.ts` (scripted model): stream-json order `system → delta → tool_call → tool_result → result`,
   strictly increasing `seq`, usage totals; `json`'s `result` equals text-mode stdout; `-c`, `--resume`, `-c` with no
   thread (4); a parked approval without `--yes` exits 1 with both hints and leaves the file untouched; `--yes` and
   `--permission-mode full-auto` edit it; `--json-schema` success and mismatch; `@path` attachment; a turn's shell
   command sees `NOTRE_THREAD_ID`/`NOTRE_RUN_ID`.
4. `test/repl.test.ts`: `/new`, a message that parks, `/approve`, `/runs list`, `/exit` (file edited, run completed and
   visible from another invocation, history written); leaving with a parked run, then `notre runs approve` finishes it;
   `/agent`, `/model`, `!cmd`, `@path`, `/threads`, `/status`, `/ops describe`, an unknown slash command.
5. `plugins/cli-repl/test/line-editor.test.ts`: the editor reducer (editing, history, Ctrl-C/Ctrl-D, Tab completion, redraw sequence).
6. `test/headless.system.test.ts` (real processes from sources): `printf … | notre -p --output-format stream-json`; Ctrl-C
   after the approval resumed the run exits 130 and the run is `cancelled`; `notre repl` with piped stdin
   (`/new`, message, `/approve`, `/exit`) and `runs list --json` from another process; `bash -n`/`zsh -n` accept the
   completion scripts; `--bogus --json` exits 2 with the envelope on stderr.
7. `test/w1.test.ts` (scripted model): the full profile's built-in order and the default agent's new tools,
   `ops explain processes.start|stop` shows the approval guard, config switches capabilities off and `status` reports
   no inbox; `notre trust` on a project with a broken `.notrecode/config.json` (untrusted: never read; no terminal: exit 1
   with `--yes`; `--yes` grants; trusted: the file's error names it; a fixed file is `changed`; revoke); `notre inbox`,
   `status` counts, `inbox read <id…>` / `inbox read-all`, an unnamed id is exit 2; a `chat` turn records a checkpoint (`blobs`), its inbox
   row survives the command closing, `checkpoints diff` names the edit, `rewind` needs `--yes`, then restores the file
   and forks the thread; REPL `/rewind` lists and moves the session to the fork; `code diagnostics` on a file no server
   handles is unchecked, no path is exit 2.
8. `test/w1.system.test.ts` (a real supervisor, a real `jj`): `processes start`, `logs -f` ending on a process that
   exits, `ps`, idempotent start, `restart` (new pid), `stop`, an unknown name is exit 4; `workspaces recipe` previews
   slot, ports, environment and copied `.env` in a fresh JJ repository.
9. `test/w2.test.ts` (scripted model): `agents list/show` JSON and an unknown agent (4); `models list` with `--provider` and the scripted model; `usage` grouped by thread/model/participant, `--since` a duration and an ISO date (a future date is empty), a bad `--since` is exit 2, `usage report` equals `usage`; `decisions` empty in a fresh process and showing the `Ask` a REPL turn recorded in the same one; `runs list` filters (`--state` repeated, `--kind`, `--thread`, `--limit`) and `runs kinds`; `runs retry` replaying a failed turn to completion with a second script, `runs pause`/`resume` refusal and unknown ids; `runs watch` JSONL replay stopped on its first line and `--after` resuming past the cursor (builds an `Output` hook, interrupts on the first line); `threads rename/archive/unarchive` and `--all` including an archived thread.
10. `test/wake.test.ts` (scripted model): `notre wake` on a timer, a PR, a script and a webhook, an invalid PR target with its hint, `triggers list`, a dry run and a real test fire that wakes the agent, `triggers run` firing a 200 ms timer, `triggers history`, `triggers sources`; recorded in [artifacts/wake.txt](../../plugins/triggers/artifacts/wake.txt).
11. `test/w2-threads.test.ts` (scripted model): `threads send` posts without a turn (also from stdin `-`), `threads messages` pages with `--limit`/`--cursor` without duplicates and reads newest first with `--order desc`, empty text is exit 2 and an unknown thread 4; `threads tail` prints the snapshot, then a message another kernel posts (the storage poll; without it the tail never saw it: the first version timed out), stops with the resume command on stderr and resumes after `--cursor` without repeats (`startCli` reads lines as signals); `threads steer` reaches a turn parked on approval as `next-step` and the message is the thread's newest, `threads interrupt` cancels it, both are exit 4 with the `notre chat` hint once no turn runs; `threads digest` JSON (participants, one turn with prompt/tool count/answer, tool counts, `notes.md` touched, run completed, no attention), the Markdown, the same digest twice, a follow-up message flagged as unanswered, a failed turn flagged with `notre runs retry`, an empty thread, and thread-id completion.
12. `test/identity.test.ts`: `notre identity` with federation off (the key to set) and on (a stable `did:key`, the published URL, the configured participant).
13. `test/watchtower.test.ts`: `watchtower scan --offline` over a plain-directory source configured in `plugins.builtin.watchtower.config`, an unknown `--source`, `report --write` writes what it returns, `diff` names the report, `watchtower.weekly` is a registered run kind; `diff` before any report.
14. `test/workspace.system.test.ts` (real `jj`) adds `workspaces create --base main` (a second create fails), `path`, `snapshot -m`, `status --json` deep-equal to `ops run workspaces.status`, `remove` without `--yes` (hint), with `--yes` refused on unintegrated work, `--yes --force` deletes the directory, then `path` is exit 4.
15. Unchanged: `test/cli.test.ts`, `test/chat.test.ts`, `test/cli.system.test.ts` (bundle).
16. `test/config.test.ts`: one recorded session over two installations (`artifacts/config-session.txt`, refreshed with `NOTRECODE_SCREENSHOTS=1`): `config set` at the installation and project scopes, `get` with provenance, an out-of-range value, a project-refused key and a typo with its suggestion, `diff` (the untrusted project's value listed as not loaded), `search --modified`, `export --out` with secrets as references, `export --share`, `import` preview (nothing written, missing secret named), `--apply` without `--yes` refused unattended, `--apply --yes`, the share string re-imported as all `unchanged`, the two diffs equal, and `edit` with a scripted `$EDITOR` (a valid edit written, an invalid one refused); `--json` failures are one envelope.

17. `test/lkg.test.ts`: `lkg status`/`rollback` on an empty store (exit 4 with the `notre lkg list` hint), `lkg config` writes and reads back `autoFallback`/`keep`/`gateTests` and refuses `--keep 0` (exit 2), `prune` keeps the newest and always the current version, a build is older than the data only for plugins it knows.
18. `test/lkg.system.test.ts` (one rolldown build, real processes, every command run outside the checkout; `artifacts/lkg.txt`): a working bundle passes `boots`/`ops`/`storage`/`migrations` on a home holding a thread; a deliberately broken bundle is refused (exit 5) even with `autoFallback` on, `current` does not move and the log stays; a second build moves `current`, `rollback` goes back and forward by id prefix; `install-shim`, then the promoted build directories are deleted and `notre-lkg` runs from a PATH of only Node and `/bin`, seeing the same thread; a bundle with a broken `start` chunk re-runs `ops --json` on the LKG with `autoFallback` on and only prints the `notre-lkg ops --json` hint with it off; a migration newer than the LKG makes the launcher warn, `rollback` refuse without `--force` and the gate refuse a build that does not know it. Mutation check: dropping the data comparison in the gate fails it.
19. `test/sessions.test.ts`: on a fixture home, `sessions sources` lists every source disabled but notrecode, `enable` four, `index` reads four sessions and reports one compressed rollout unsupported, a second `index` reads nothing, `search` ranks the session holding both words first, `show` redacts a key, `import` creates a thread, `--json` is the bare output; samples in `artifacts/sessions-*.txt`.
20. `test/repl.test.ts` (steering): `/steer --now` on a parked turn prints `[steer sent now]`, then `[steer delivered (now)]` before `[steer applied (now)]` once `/approve` resumes it (`artifacts/repl-steer.txt`); typed-line parsing (`ReplInput.steerLine`) is `plugins/cli-repl/test/repl-input.test.ts`.
21. `test/generated.test.ts`: the schema-to-flags mapping (scalars, enums, `$ref`, nullable, repeated arrays, dotted objects, JSON fallback, the confirm opt-in), the plan (one command per exposed operation, overrides by path and `replaces`, reserved flag names, positional ids and their list operation, integer/number arguments converted and a non-number refused), the merged parse tree, which invocations need a current manifest; then a third-party `notes` plugin installed (isolated) into a temp home: a hand-written command writes no manifest, `--help` lists `notes`, `notes add --help` shows the flags from its Schema, a call with repeated, choice and dotted flags (`--json` deep-equal), `--input -` merged with flags, a positional id, a missing flag (2, `missing_required` naming `--text`), `notes remove` refused without `--yes` and called with it (`confirm: true`), completion of verbs, choices and ids from `notes.list`, `ops exposed` (every other exposed operation overridden by a command that names it), and `notes` gone from `--help` after `plugins disable`. Without the plugin-host change the help showed only `--input` (the isolated plugin's schema was empty).
22. `test/agent-modes.test.ts`: REPL `/plan`, a planning turn offered queries only, `/context`, `/plan approve` posting the plan and running the build turn (`artifacts/repl-plan.txt`); `notre context <thread>` (generated from the `agent.context` exposure render spec, `artifacts/context.txt`), `notre mode <thread> plan` (`artifacts/mode.txt`) and `notre usage --by thread` with the cache hit %.
23. `test/lifecycle.test.ts` (`artifacts/backup.txt`): `notre backup create` on a home with a thread, `backup preview --home <fresh>` writes nothing, `backup restore` refused without `--yes`, then restored, and `notre threads list` on the fresh home shows the thread.
24. `test/plugins-create.system.test.ts` (spawns vitest; `plugins/plugin-manager/artifacts/plugins-create.txt`): `notre plugins create notes-demo --activate` scaffolds, its test passes, it is installed, and `notre ops run notes-demo.hello` answers in the next process.
25. `test/upgrade.test.ts`: install-kind detection for a checkout, its bundle, npm (also run inside a checkout), pnpm, a Bun binary and nix; version order; `--run` names one runnable command per kind, spawns nothing without `--yes` and runs it with `--yes` (exit code and output kept). `test/upgrade.system.test.ts` (one rolldown build; `artifacts/upgrade.txt`): `--check` lists a migration the data misses as pending and promotes nothing, `notre upgrade --from <dist>` promotes through the LKG gate, a migration from a newer build makes `--check` say it would refuse and `notre upgrade` refuse (exit 5) with the `notre lkg rollback` hint.
26. `test/page-cli.system.test.ts` (real processes; `artifacts/page-cli.txt`, `artifacts/page-cli-refusal.txt`): the dev web app on ephemeral ports and a Chromium the test launched itself; a person clicks Pair WebMCP in the tab, then `notre page tools --remote-url <origin> --pairing <id>` lists the page actions and exposed operation tools that tab registered, never a decision (`page.approval.approve` is absent); `notre page call page.layout.open '{"kind":"settings"}'` adds the Settings panel in the real shell through the paired tab; `notre page call page.layout.reset` without `confirm` is refused (the page's own text, exit 1); after Revoke WebMCP, `notre page call page.state` fails and says the pairing was revoked. The pages the app serves are allowed by default (loopback), and `plugins/webmcp/test/webmcp.test.ts` covers the served-origin rule, the pairing channel and its refusals.

Recorded output (golden rule 9) lives in [`artifacts/`](artifacts): `threads-digest.txt`, `threads-messages.txt`, `identity.txt`, `watchtower-scan.txt`, `lkg.txt` (`test/lkg.system.test.ts`), `page-cli.txt` (`test/page-cli.system.test.ts`), with ids, paths and times replaced by placeholders. Refresh them with `NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/cli/test/w2-threads.test.ts apps/cli/test/identity.test.ts apps/cli/test/watchtower.test.ts`; a normal run never rewrites them. Sample:

```text
$ notre threads digest <thread>
# Write notes.md

`<thread>` · project <project> · created <time> · updated <time>

## Participants

- human:local: 1 message
- agent:agent:default: 3 messages

## Turns

1. seq 1–4 · human:local: "Write notes.md" → 1 tool call (fs.write) → "Wrote notes.md."

## Tools

| tool | calls | errors |
| --- | ---: | ---: |
| fs.write | 1 | 0 |

## Files touched

- notes.md (fs.write)

## State

- run `<run>`: completed
- 4 messages, last seq 4 by agent:agent:default at <time>
```

## Design decisions

1. **The CLI owns argv, the kernel owns everything else.** Each command is a `Command` handler that boots a profile and
   calls operations. `op run`/`op watch` only parse argv JSON and let the kernel decode with the operation's schema and
   encode with its output schema; `WireError` is rendered with its hint in one place (`src/errors.ts`).
2. **Three profiles, chosen per command.** Capability plugins cost module evaluation and boot time; one-shot commands
   that do not need them (and the registry listing) never import them.
3. **Lazy by module, not by convention.** `src/cli.ts` holds only flags/arguments/descriptions; handlers `import()` their
   command module, which `import()`s the profile when it needs capabilities. The bundle keeps those as chunks, and the
   system test asserts the entry has no provider code.
4. **Output is a service.** `Output.write/line` (stdout) and `Output.status` (stderr) let the tests collect a transcript
   while the binary writes to the real streams, and keep machine-readable results apart from diagnostics.
5. **Approvals are the runs plugin's, not the CLI's.** The CLI prompts, then calls `runs.approve`/`runs.reject`; the run
   journal records the answer and the resumed turn runs in this process. `--yes` is the only way to bypass an ask.
6. **One invocation per boot, as the configured participant.** The installation's `participant` (default
   `{ "id": "local", "kind": "human" }`), scoped to the project, via the runtime's `withLocalParticipant`: provenance,
   memory `project`, and approval-mode defaults all follow it. Server calls keep their token-derived participant.
7. **`serve` is always the runtime's server profile.** `--port` passes `ProfileOptions.server`, so the runtime owns the
   transport, its token resolution and the exposure groups (`exposureOf` over the audiences each operation declares); the CLI keeps no copy.
8. **Bun gets its own SQLite driver.** Detected at runtime, imported dynamically, bundled external so a Node artifact
   never evaluates `bun:sqlite`.
9. **`--workspace` configures the workspace built-in, it does not bypass it.** The flag reaches `cliRuntimeLayer` and
   becomes `workspacePlugin({ autoWorkspace: { projectRoot } })`; `threads.create` then composes the two operations.
   The command verifies the workspace exists afterwards and fails with a hint if the built-in is disabled, instead of
   running a turn in the project root. `notre workspaces list|integrate` load tools-core alongside workspace because
   the plugin contributes to `workspace.root`.
10. **Fleet and federation commands are transport clients, not local side doors.** The coordinator and the peer-facing
    HTTP app belong to `notre serve` (the runtime's server profile); a one-shot command connects to that process with the
    installation's own token, so there is exactly one coordinator, one identity and one key store per installation.
    `notre worker join` stays standalone: it parses flags, calls `@notrecode/fleet`'s `joinWorker` with Node's platform layers
    and writes `joined`/`lease`/`command` lines to stderr for scripts and tests.
11. **One command table, read by everything** (wave 0). `effect/cli` stays the parser (adopt, not build): the table
    supplies descriptions and positional completion, `CommandSpec.resolve` supplies the parsed shape, and a test keeps
    the two equal. Commands that are not operations (`guide`, `completions`, `serve`, `worker join`, the registry
    listing) are `local` entries with the action written down.
12. **Settings are read from argv before parsing.** `--json`/`--quiet`/`--no-color` are declared as `effect/cli` global
    settings (accepted anywhere, listed in help) and also pre-scanned in `settingsFromArgs`, because a parse error must
    already know whether to print the envelope. The `CliSettings` reference carries them to every command.
13. **Parse errors are `CliFailure`s.** A custom `Presenter` writes help/version through `Output`; `runCli` maps
    `CliError.ShowHelp` without errors to success and with errors to `CliFailure` (`usageCodes`), so one renderer and
    one exit-code table serve both.
14. **One turn driver** (`src/turn.ts`) for `chat`, `-p` and the REPL: `agent.run { wait: false }` (run id known at
    once), `runs.watch` until the run rests, `decide` for approvals (`approve | reject | park`), `TurnFinished` to flush
    deltas, and a detached driver so an interrupt cancels the run at a boundary.
15. **stream-json is the wire form of `agent.events` + `runs.watch`**, not a new vocabulary: one line per event with
    the event's own fields, Claude's names only where the meaning is the same (`system`/`init`, `session_id`, `result`
    with `subtype`, `is_error`, `num_turns`, `usage`, `total_cost_usd`).
16. **The REPL renders operations, it owns no state** a second process could not see: the session is a thread id, an
    agent, a model and the last run id. Approvals park (they never block on a prompt), so `/approve` and
    `notre runs approve` are the same act.
17. **No new dependency.** The line editor is ~120 lines over `Terminal.readInput`; `--json-schema` uses
    `SchemaRepresentation.fromJsonSchemaDocument`; completion uses `CommandSpec`.
18. **`threads digest` is a read composition, derived without a model** (plan 13 open question 3): `threads.get`, every
    `messages.list` page (at most 20 × 500, then `truncated`) and the newest `runs.list` entry feed a pure function
    (`plugins/runs/src/cli/thread-digest.ts`). Turns open at each non-agent message; files are the `path`/`file_path`/`filePath`/`paths`
    fields of tool inputs; attention lines are fixed heuristics (parked, paused, failed run; calls without a result;
    failed calls or a call repeated 3× in the last turn; an unanswered message), each naming the command that acts on it.
19. **`threads tail` polls storage as well as watching.** On a file home `messages.watch` already carries what another
    `notre` (or `notre serve`) posts (the `sqlite` event backend; `test/events-cross-process.system.test.ts`); the tail
    still merges a `messages.list` read after the last printed seq every `--poll-ms` (default 1000), so an installation
    that sets `events.backend: in-process` loses nothing, and prints each seq once.
20. **`threads steer`/`interrupt` act on the thread's active `agent.turn`** (`runs.list` with the active states) and
    refuse with exit 4 when none runs, instead of letting `agent.steer` start a new turn in a one-shot process that
    would exit under it.
21. **Exposure is the command table** (gap P-9/P-13, golden rule 3). Generated commands are `effect/cli` commands built
    from `tools.list` at startup (adopt the parser, build the mapping); hand-written commands override explicitly (same
    path naming the operation, or `replaces`). The manifest cache is keyed by file stats, not by a generation id,
    because a one-shot command must decide staleness without booting a kernel.

## Open

1. **No `--participant` flag.** The installation's `participant` sets who commands run as; per-command impersonation (or
   an agent participant for scripted runs) needs a flag and a scope override.
2. **`notre ops` lists contracts, not the live registry**: hot plugins and config-enabled built-ins are not reflected. A
   `--live` flag (boot the profile, list `kernel.operations`) is wave 3 in plan 13. `ops list --plugin` needs the same.
3. **`--dry-run` and `--timeout` are not wired** (plan 13 wave 0 lists them): the kernel has no non-executing mode, and a
   per-command timeout needs a resumable hint per command. `--format human|json|jsonl` is not added (`--json` covers it).
4. **`--input-format stream-json`, `--max-budget-usd`, `--fork-session`, `--no-session-persistence`** are not
   implemented (plan 13 §3.4 marks them `CANDIDATE`; `threads.fork` now exists, so `--fork-session` is the next cheap one).
5. **`--json-schema` is prompt-level, not model-level**: there is no structured-output contract in `models.invoke`, so
   the schema is an instruction and a decode, not constrained decoding.
6. **Raw-mode REPL keys are verified by the reducer test, not a pseudo-terminal**: the in-process and system REPL tests
   use line mode. A PTY harness (e.g. `script -q`) would cover Ctrl-C at the prompt and during a turn end to end.
7. **Ctrl-C bound**: if a run does not reach a terminal state within 10 s of `agent.interrupt` (a hung tool), the CLI
   exits 130 anyway and the run stays `running` until the next boot's `runs.recover`. Before the detached-driver change
   the system test hit this whenever the interrupt landed while `runs.approve` drove the run; after it, 2 failures in
   the first 3 runs under heavy load, then 0 in the next 14. The remaining cause is not established (a candidate: the
   interrupt cutting the scripted model call inside the approved driver).
8. **`NOTRE_URL` is not exported** (it needs the server profile's address in the tools plugin), and the context prefix is a
   shell `export` line, because `shell.run` has no environment seam (see below).
9. **`!cmd` runs as the human** through `shell.run` (exempt from asks), with the tool's output limits; it is not an
   interactive terminal (no stdin, no TTY).
10. **Plugin warnings, `serve --port`, `plugins history`, fleet commands needing a running server, Bun verified by hand**:
    unchanged from before (see git history of this README for the details).
11. **`notre chat` is kept** next to `notre -p`; it predates the headless mode and its tests pin its behavior. It could
    become an alias (`notre -p --resume <id>`).
12. **`notre ps` starts the process supervisor.** `processes.list` ensures the supervisor (a detached Node process under
    `<home>/processes`) on first use, so a read command leaves a daemon behind; `notre ops run processes.shutdown
    '{"confirm":true}'` stops it. An attach-only list belongs in the processes plugin.
13. **Only the Node bundle and a compiled binary start the supervisor, and each re-enters its own entry.** Neither has
    `plugins/processes/src/supervisor/daemon.ts` on disk, so both re-enter themselves as `__supervisor --home
    <home>` (processes Open 1), and `plugins/processes/src/supervisor/entry.ts` reads that from the running script. Both are
    proven: [`test/bundle-processes.system.test.ts`](test/bundle-processes.system.test.ts) copies the bundle out of the
    checkout, starts a supervisor, runs and stops a process through it and leaves none behind, and
    [`test/build-targets.system.test.ts`](test/build-targets.system.test.ts) does the same from a compiled `notre`. A copy
    that runs its script some other way (or a JS install shipping no `.mjs` entry) still passes
    `processesPlugin({ command })`.
14. **A trusted project with a broken `.notrecode/config.json` blocks every command**, `notre trust revoke` included: the
    runtime reads the file at boot and the error names it, so the recovery is fixing the file (which then reads as
    `changed` until it is trusted again).
15. **125 oxlint warnings** (`pnpm exec oxlint apps/cli`, 2026-11-24) remain (mostly `no-conditional-empty-object-spread`, which the optional operation-input
    spreads follow; many pre-existing); 0 errors.
16. **`notre decisions` lists every process's verdicts.** The runtime's ring is `sqlDecisionRing`
    (`plugins/observability/src/decisions-sql.ts`): verdicts go to the `decisions` table too, so a one-shot `notre decisions`
    shows what `notre serve` or the REPL recorded (`test/w2.test.ts`). A `decisions.watch` stream is still not added.
17. **`notre models use <id>` is not added.** A model is chosen per turn (`--model`, `/model`); a persisted default is config
    (`plugins.builtin.agent-loop.config.modelRoute`, Use for new threads, or an agent's `model`):
    `notre config set agent-loop.modelRoute '{"model":"<id>","account":null,"effort":null}'`.
18. **`threads.digest` is not an operation yet**, so agents, MCP clients and the web palette do not get it (golden rule 3).
    The pure derivation in `plugins/runs/src/cli/thread-digest.ts` is ready to become a `threads.digest` query
    whose attention heuristics plugins can extend; token/context use, jj revisions and goal/todos (dshx's digest) need
    `usage.report` by thread and `workspaces.status` composed in.
19. **`messages.watch` crosses processes only through the event bus**: a `:memory:` home or `events.backend:
    in-process` keeps it local, and `threads tail` covers that with its poll.
20. **`notre identity` shows the installation's federation key, not a per-participant one**: `identities.ensure` creates a
    key, so a read command does not call it.
21. **The darwin assets are cross-compiled on Linux, never run on macOS in CI.** `build-targets.system.test.ts` proves the
    host's own target boots, and an arm64 Mac ran `notre-darwin-arm64 --version` by hand (2026-11-26), but the first real
    macOS runner job (a `macos-14` matrix leg) is what would catch a target-specific regression, and nothing yet proves
    `notre-darwin-x64` beyond Rosetta on that same Mac.

## Runtime / kernel changes wanted (not made)

1. **Operation contracts for `runs.drive` / `runs.body`** are not exported from `@notrecode/runs`, so `notre ops` cannot list
   them (they are internal by design; a public `runsInternal` namespace or a `hidden` flag would make the choice
   explicit).
2. **A per-command participant override** (`--participant`, scope flags) so the same installation can act as another
   identity for one call; the config seam exists, the flag does not.
3. **A `shell.run` environment seam** (tools-core): an `env` input field or a `ShellEnvironment` contribution, so
   context variables are set as environment, not as an `export` prefix wrapped around the command.
4. **A structured-output field on `models.invoke`** (JSON Schema → provider response format) so `--json-schema` can be
   enforced by the model, not only checked after the fact.
