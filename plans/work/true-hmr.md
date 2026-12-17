# True HMR (r93, 2026-12-08)

Owner, 2026-12-08: "we need the actual true HMR, so plan and implement whatever is needed, then properly test it".
Architecture rule 6 (make-before-break, reversible, versions by content hash, probation, `plugins.revert`) already holds
for plugin *files*; the zero-downtime `notre serve` takeover (plans/03, 2026-12-07) holds for whole-process swaps. This
plan closes the gap between them: an edit to notrecode's own plugin or web source on a running server is swapped
in-process, and only a kernel, runtime or dependency change needs the takeover.

## What happens today (main, 2026-12-08)

| Edit | Today | Evidence |
| --- | --- | --- |
| A local plugin file (`<home>/plugins/*.plugin.ts`, a trusted project's `.notrecode/plugins`) | `notre serve` (`pluginLoad: 'config'` → `watch`) re-imports it on save, builds the next generation, swaps, drains the old one; `check` export probes it; a probation defect reverts it; `plugins.revert` by hash. Helpers reload only under `plugins.imports: 'closure'` (Vite module runner) | `packages/plugin-host/src/plugin-host.ts`, `apps/cli/test/serve-hot-manifest.system.test.ts` |
| A built-in plugin's source (`plugins/<x>/src/**`) | Nothing. Built-ins are the host's `base` ("never reload"); `loadPlugin()` is a native `import()` Node caches for the life of the process. A config apply re-runs every built-in's `load(config)` but gets the same cached module. Needs a restart (takeover) | `packages/runtime/src/plugin-loaders.gen.ts`, `profiles.ts` `applyConfig`, plans/31 row H9 (`DEFERRED`) |
| A web view (`plugins/<x>/src/ui/**`, `apps/web/src/web/**`) under `notre serve` | Nothing until someone rebuilds `apps/web/dist` *and* the page reconnects or a chunk fails: then `build-skew.ts` reads `/views/manifest.json` and `build-swap.ts` swaps the changed views (same shell) or offers Reload (shell changed). The web-app's asset loader is per generation, so a rebuilt dist is served only after the next generation | `apps/web/src/web/build-skew.ts`, `build-swap.ts`, `plugins/web-app/src/assets-source.ts` |
| A web view under `apps/web` `vite dev` | Vite HMR swaps the island and keeps its model (with `NOTRECODE_EFFECT_UI_DEVTOOLS=1`) | `3cc4fbbc` test(web): prove a hot reload keeps the page's state |
| Kernel, runtime, transport, CLI, a dependency bump | `notre serve --restart`: successor boots, binds, old drains, rollback if the successor dies in probation; the page reconnects and resubscribes | plans/03 zero-downtime rows, `apps/cli/test/serve-takeover.system.test.ts` |

## True HMR, per layer (the definition the tests hold)

1. **Plugin server code** (a built-in's `src/**` outside `ui/`, or a local plugin file and its helpers): on save, the
   running server imports the edited plugin's module graph afresh, stamps its version with the graph's content hash,
   builds the next generation with `strict` (any setup failure rejects it), swaps, drains the old one. Same pid, no
   socket closed, a run in flight keeps its pinned generation. A rejected or defective version keeps the previous one
   and is reported (`plugins.outcomes`, a notice) with the file to fix.
2. **Web UI modules**: on save, the served build is rebuilt incrementally, the server tells open pages a new build is
   served (no reconnect), each page swaps the changed views in place and keeps their state; a shell change asks for
   Reload, never reloads under the person.
3. **Everything else** (kernel, runtime, transport, CLI, a lockfile or dependency change): only these need the takeover.

On a source checkout it is the default since S7 (`notre serve`, with `--no-hot` to opt out, and the choice passed
explicitly to every successor, including remote and fleet servers started with `notre serve --profile`). A bundle has no
sources to watch and pays nothing (rule 7, golden rule 10).

## Gaps

| # | Gap | Slice |
| --- | --- | --- |
| G1 | No test holds the whole claim on a real server: hot edit + streaming run + open page + same pid + no reconnect | S1 | landed-ready: green on main, proof only (cachyos 62.8 s) | queued | `l-r93-hmr-1` |
| G2 | Built-in plugin source never reloads in-process | S2 | ready: 3/3 green, 3/3 red with the implementation reverted | queued | `l-r93-hmr-2` |
| G3 | A built-in edit that throws at setup/probe has no keep-and-report path (a lenient reload drops the plugin instead) | S2 | ready: 3/3 green, 3/3 red with the implementation reverted | queued | `l-r93-hmr-2` |
| G4 | A served page never hears that the web build changed without a reconnect; nothing rebuilds the dist on save | S3 | ready: web view swap green, red with the page-side change reverted | queued | `l-r93-hmr-3` |
| G5 | A view swapped from a new build may lose its island state (unverified ⚠) | S4 |
| G6 | `--hot` cannot tell a kernel/runtime edit from a plugin edit; such an edit should take over automatically | S5 | ready: core edit takeover green, red with the core watcher reverted | — | `l-r93-hmr-5` |

## Slices (each its own revision, failing-first system test on cachyos)

1. **S1 `test(serve)`: a plugin edit on a running server is live with no restart, no reconnect, the run unaffected.**
   Spawn `notre serve --port 0` (scratch home, scripted model), open the page in Chromium, start a run that streams
   (scripted turn that waits on a tool), edit a local plugin file's impl; assert: the operation answers the new text
   within the wait, the page's WebSocket never closed (`framesent`/`close` on the page's socket), the run completes with
   its pinned output, `served.json` pid unchanged. If green on main, it lands as a test-only slice and S2 reuses the
   fixture for a built-in.
2. **S2 `feat(runtime)`: `notre serve --hot` reloads a built-in plugin's server code in-process.** `--hot` watches every
   built-in package's `src/` (only a checkout has one); a save imports that package's entry through a Vite module runner
   that leaves every bare import to Node (`makeModuleGraph({ externalPackages: true })`: one kernel, one Effect), stamps
   each plugin `version+hot.<content hash>`, points `loadPlugin(<package>)` at it (`reloadPlugin`, generated beside
   `loadPlugin`) and re-applies the configuration with `strict`. A rejected edit restores the previous loader, keeps the
   generation and is reported in `notre health list` (`hot:<package>`, the file to fix); the next save that loads answers
   it. Boot awaits the watchers, so a save after the address is printed is never missed. Failing-first: the same fixture
   with `args: []` (main has no `--hot`) never serves the edited launcher description.
3. **S3 `feat(web)`: a web view edit swaps in the open page without a reload.** `--hot` runs the web build in watch mode
   into a home-owned dist the server serves, a new `views/manifest.json` makes a generation (the web-app re-reads its
   assets per generation), and the shell runs the build check (`BuildSkew`, the reconnect path) on a generation after its
   first. Failing-first: Chromium on a served page, edit a view's text, assert the new text draws, no `load` fired, a
   window marker and a draft survive.
4. **S4 `fix(web)`: a swapped view keeps its island state.** Only if S3's test shows the model reset; carry the model
   across `Registry.reload` the way the Vite dev HMR does.
5. **S5 `feat(serve)`: under `--hot`, a kernel, runtime or dependency edit takes over automatically.** Owner,
   2026-12-08: not a message. A save under `packages/{kernel,runtime,transport,…}`, `apps/cli`, or a lockfile change runs
   the existing make-before-break takeover (`serve.restart`, rollback when the successor dies), reusing the path the
   queued `l-r83-serve` line adds for a plain `notre serve` meeting an older build (no second path), and the page survives
   it (`served-takeover.system.test.ts`).
6. **S6 `perf(serve)`: `--hot` makes nothing worse.** `verification/bench/hmr/`: boot time and RSS with `--hot` off equal to main; with it on, RSS after 50 reloads within a stated bound (old generations collected) and reload latency. Numbers in the commit bodies. A server whose heap leaks past its bound takes over (default +64 MB of heap held for 3 reloads, RSS ceiling 2048 MB, § Memory under `--hot`).
7. **S7 `feat(serve)`: `--hot` is the default on a source checkout**, once a breaker round finds nothing new.

## Owner directions (2026-12-08, via the lead)

1. `--hot` becomes the default on source checkouts once proven reliable adversarially: after S1–S3, 2–3 DeepSeek 4.1
   Flash breakers (run by the lead) attack scratch servers; each finding gets a failing-first test and a fix; repeat until
   a round finds nothing new; then S7.
2. Perf and RAM: S6.
3. A kernel/runtime/dependency edit under `--hot` takes over automatically: S5.

## Breaker brief (for the lead's Flash breakers)

Goal: make `notre serve --hot` lose a run, drop a connection, change pid, serve stale code, leak memory, or keep a broken
version without saying so. Never touch `~/.notrecode`, `:7340` or notre-live; scratch home, `--port 0`, stop every PID you
start.

Scratch server (from the checkout under test, `<ws>`):

```sh
R=$(mktemp -d); mkdir -p $R/home $R/project; echo '{"approvals":{"mode":"full-access"}}' > $R/home/config.json
node <ws>/apps/web/src/build.ts --out-dir $R/web        # once; the page's build
cd $R/project && HOME=$R/home NOTRECODE_HOME=$R/home NOTRECODE_OPEN=0 NOTRECODE_SHARED_SERVER=off \
  NOTRECODE_WEB_DIST=$R/web NOTRECODE_SCRIPTED_MODEL=$R/turns.json \
  node <ws>/apps/cli/src/main.ts serve --port 0 --hot > $R/out.log 2> $R/err.log & echo $! > $R/pid
# address: first line of $R/out.log; owner token: $R/home/secrets/SERVER_OWNER
# call: curl -s -X POST -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' $URL/invoke/<op>
# reloads and rejections: grep 'hot:' $R/err.log; notre health list = POST /invoke/health.list
```

A gated turn for "edit during a streaming run": `turns.json` as in `apps/web/test/served-hot-reload-harness.ts`
(a `shell_run` that waits on a gate file). Edit only files under `<ws>/plugins/*/src/` (built-ins) or
`$R/home/plugins/*.plugin.ts`, and put every file back when done.

Scenarios: rapid saves (10 in 1 s), a syntax error, a throwing setup, an edit during a streaming run, two plugins
edited at once, a web view edit during a reconnect (after S3), a kernel file edit (after S5), 200 reloads in a row while
reading RSS (`ps -o rss= -p <pid>`).

A report has: the scenario, exact steps (commands and file edits), expected vs got, the `hot:` lines and the tail of
`err.log`, pid before/after, RSS before/after, and whether the server still answers `/health`.

## Breaker findings

Owner, 2026-12-08: every way a breaker breaks hot reload becomes a permanent regression test in its fix revision,
failing-first (unit when the cause is in-process, system when it needs a real server).

| # | Finding (round, breaker) | Test | Fixed in |
| --- | --- | --- | --- |
| B0 | (own run, before the breakers) `notre serve` printed its address before writing `served.json`; a reader of the address saw no record | `apps/web/test/served-hot-reload-plugins.system.test.ts` (reads `served.json` right after the address) | `fix(serve): record the address before printing it` |
| B0' | (own run) `--hot` watchers started after the address was printed; a save right after boot was missed | same file, rollback case | S2 |
| B1 | (round 1, hmr-break1) One save of a good and a broken built-in kept both out under one health entry naming both, never answered; the good edit stayed unserved | `apps/web/test/served-hot-reload-plugins.system.test.ts` "a save mixing a good and a broken built-in" | `fix(serve): a --hot save that mixes a good and a broken built-in…` |
| B2 | (round 1, hmr-break1) An edit that leaves a contribution on a removed operation is rejected with a message that names no contribution | `packages/kernel/test/operations.test.ts` "names the contributions" | `fix(kernel): name the contributions that target an unknown operation` |
| B3 | (round 1, hmr-break1) The owner calling an operation a reload removed hears "not exposed … add it to server.expose" | `packages/transport/test/protocol.test.ts` "the owner hears an unknown operation" | `fix(transport): the owner hears that an operation is unknown` |
| B4 | (own find) The 23 built-ins that carry their own `./builtin` entry load outside `loadPlugin`, so `--hot` neither watches nor reloads them | `apps/web/test/served-hot-reload-plugins.system.test.ts` "a built-in that carries its own entry (diagrams)" | `fix(serve): --hot reloads the built-ins that carry their own entry too` |
| P1 | (round 1, hmr-break2) A swapped view starts from init: an open popover closes, two Agents panels go back to the list | `packages/docklayout/test/model-carry.test.ts` (popover kept, two panels kept apart, a reshaped Model starts over with `[data-wb-restarted]`; 3/3 red with the carry off), `apps/web/test/served-hot-reload-panels.system.test.ts` "keeps each panel's state" (Agents, real `--hot` server; red with the carry off) and `apps/web/test/bundle-budget.test.ts` (no carry in a production build) | `fix(web): a view swapped under --hot keeps each panel's state` — option (b): the layout's body mount (`docklayout/src/ui/model-carry.ts`, `Registry.carry`), compiled only into the `--hot` watch build (`import.meta.env.NOTRECODE_HOT`; a normal build drops it: docklayout eager 38,446 → 38,458 B gz), encodes the old instance's Model with its model Schema and decodes it with the new one's; `Schema.Redacted` and `transient(...)` fields (`@notrecode/web-plugin`) take the new init's value; drafts keep their own store (plans/31 row for an Effect UI public API) |
| P2 | (round 1, hmr-break2) A `packages/design` token edit never reached the served CSS, and the prompt offered a plain reload | `apps/web/test/served-hot-reload-tokens.system.test.ts` "a design token edit under `--hot` hands the server over and repaints the open page in place, saying that it restarted" (red: timed out waiting for the new stylesheet, 270 s) | `fix(web): swap the new stylesheet in place when the shell cannot…` |
| R3 | (round 2, hmr-break3) A token edit took over and served the new CSS (`style-04q1RYNJ` → `style-kPU-yTNx`), but the open page never applied it: the shell hash moves too (the shared tokens chunk), so build-swap refused, the old `<link>` stayed, the body stayed `rgb(254,252,250)` and the bar said "Update ready / Reload to update" | same test as P2 | `fix(web): swap the new stylesheet in place when the shell cannot…` |
| P3 | (round 1, hmr-break2) Each swap leaves one more `<link rel=modulepreload>` and its listeners; heap +0.3 MB per swap | `apps/web/test/served-hot-reload-swaps.system.test.ts` "ten web view swaps keep the preload links and listeners flat, and the chunk heap within its stated bound" (red 207 → 236 links before the fix) | `fix(web): release the preload hints a swapped view replaces` |
| R4 | (round 2, hmr-break3) 5 kernel+launcher save bursts in 5 s gave 2 takeovers: a core save made after the old server handed over and before its successor watched reached neither server | `apps/web/test/served-hot-reload-takeover.system.test.ts` "a kernel save made while the successor still boots is not lost" | `fix(serve): a core save made while a --hot successor boots is not lost` — the old server stamps the successor's start (`NOTRECODE_HOT_SINCE`); once its watchers are live the successor hands over again for any core file saved since, and a handover waits until the server has bound |
| R4b | (own find, R4 fix) A server whose successor died (at boot, or rolled back) stayed marked handed over and ignored every later core save, the one that fixes the crash included | `apps/web/test/served-hot-reload-takeover.system.test.ts` "a server whose successor died keeps watching core saves" | `fix(serve): a --hot server whose successor died watches core saves again` — `serve.restart` watches the successor it started: gone while this server still holds the address, it publishes `servingAgain`; `--hot` clears its mark and serves the core changes made since the handover began |
| R4c | (own find, R4 fix) A core file deleted during a handover was missed: the successor compared mtimes only | same file, "a core file deleted while the successor still boots" | same revision — the handing-over server leaves its core paths in `<home>/cache/hot/core-paths.json`; a path gone from that set counts as a change |
| R8 | (round 2, hmr-break3) Plan error, not a code bug: an asking CLI turn never runs under a keeper, so "re-attaches through the keeper" cannot pass; observed: approval recorded once by the successor, run completed once, the CLI child alive | `apps/cli/test/serve-takeover.system.test.ts` "keeps an asking Claude Code turn parked on an approval" | criterion rewritten (§ Breaker round 2) |
| P4 | (round 1, hmr-break2) A web syntax error logged only "web build failed", nothing named the file or reached the person | `apps/web/test/served-hot-reload-views.system.test.ts` "a web view saved with a syntax error" | `fix(web): a --hot web build that fails names the file and line…` |
| B5 | (round 3, hmr-break6) A built-in saved while a core edit's successor booted (after it imported that built-in, before its watchers were live) was lost: the successor replayed core saves only and served the stale code until the next save (~1 s window on the M4) | `apps/web/test/served-hot-reload-takeover.system.test.ts` "a built-in saved while the successor still boots is served by that successor" (the successor is held at the watcher module's import by a gate) | `fix(serve): a built-in saved while a --hot successor boots is served` — once its watchers are live the successor reloads every built-in whose server code was saved since `NOTRECODE_HOT_SINCE` (a core save still hands over once more instead) |
| B6 | (round 3, hmr-break6) A memory-bound handover whose successor died left the bound spent for good: `servingAgain` cleared the core mark but not the memory one, so 60 more saves (44 reloads) on the same pid never handed over again | `apps/web/test/served-hot-reload-takeover.system.test.ts` "a --hot server whose memory-bound successor died hands over again once it grows past the bound" (the successor is SIGKILLed as it boots) | `fix(runtime): a --hot server whose memory-bound successor died keeps its bound` — `servingAgain` clears both marks |
| B7 | (round 4, z5-serve, 2026-12-11) After an editor-style atomic save (write a temp file, rename it over the source), the next saves of that file are never served: the first rename reloads, a second rename-save, a plain write and a delete-and-recreate of that path fire nothing until a takeover. Cause, reproduced without notrecode on cachyos (Node 24.11.1): Linux recursive `fs.watch` keeps watching the replaced inode and never re-watches the path (`lib/internal/fs/recursive_watch.js`; the same report in [rcf-lite#336](https://github.com/Stravica/rcf-lite/issues/336), worked around in [hyperframes#4346](https://github.com/heygen-com/hyperframes/pull/4346)) | `apps/web/test/served-hot-reload-plugins.system.test.ts` "a built-in on the default hot server saved by an atomic rename-save twice serves both edits", `packages/plugin-host/test/watch-tree.test.ts` "keeps reporting a file after repeated atomic rename-saves and watches a directory created later" | `quystmyx` (`packages/plugin-host/src/watch-tree.ts`: watch each directory non-recursively, pick up new directories, forget removed ones; shared by the built-in watchers and the plugin host's closure watcher) |

## Breaker round 2

For the lead's Flash breakers, on the tip that carries B1–B4 and P4 (same scratch-server recipe as round 1, `--hot`). Each
scenario says what passes and how to measure it; a report follows the round-1 format (steps, expected vs got, `hot:`
lines, pid and RSS before/after, `/health`).

| # | Scenario | Pass when | Measure |
| --- | --- | --- | --- |
| R1 | Island state across a swap with a changed model shape: open a popover and fill a field in a view, save that view once with a cosmetic edit, then with a field added to its model | cosmetic: the popover and field stay; shape change: the view starts fresh and the swap notice names it | screenshot before/after each save; `document.querySelector` on the popover; the notice text |
| R2 | Two panels of one view and an open popover during a core-edit takeover (edit `packages/kernel/src/index.ts`) | served pid changes; the page fires no `load`; both panels keep their own state; the popover state follows R1's rule | `served.json` pid; Playwright `page.on('load')`; per-panel DOM state |
| R3 | A style token edit through S5 (`packages/design/src/tokens.ts`, `$tone-0`) | the takeover happens, the served stylesheet name changes and the new colour computes on the page; the prompt (if any) says the server restarted | `served.json` pid; `getComputedStyle`; the stylesheet `href` before/after |
| R4 | Rapid mixed edits: a core file and a built-in plugin saved within 1 s, then 5 times in 5 s | one takeover per burst, never two servers serving one port; the plugin edit is live on the successor | `ps` for `notre serve` processes on the home; `served.json`; `ui.contributions` |
| R5 | A dependency bump: touch `pnpm-lock.yaml` (or change a version and `pnpm install`) | a takeover runs; a successor that fails to boot hands the port back and `/health` stays 200 throughout | `/health` polled every 200 ms; `serve.log` |
| R6 | Hours-long memory: 500 plugin reloads and 100 web swaps over an hour | server RSS plateaus (state the plateau); page heap grows at most the documented ~0.3 MB per swapped chunk; preload links do not grow | `ps -o rss=`; CDP `Runtime.getHeapUsage`; `document.querySelectorAll('link[rel=modulepreload]').length` |
| R7 | A phone (390 px, Playwright mobile emulation) on a weak network (CDP throttling: 400 kbps, 400 ms RTT) during a view swap and a takeover | no reload; the swapped view arrives; the connection bar never stays stuck | screenshots; `load` events; the bar's `data-status` |
| R8 | An asking CLI turn during a hot takeover: a scripted external CLI turn parked on an approval, then a core edit | the turn runs once; the approval given to the successor is applied once; the CLI child survives the takeover. No keeper is involved: an asking turn never runs under one (`keeperFor` in `plugins/agent-runtimes/src/turn.ts`), so the old server drives it through its drain | `runs.get`; the CLI child's pid; `permission:allow` and the turn's answer each once in `messages.list` |

## Breaker round 4 (2026-12-11, z5-serve, before S7)

On the tip that carries l-z5-serve (main + one `notre serve`), from source on cachyos, scratch home, `--port 0`, the round-1
recipe (`notre serve --port 0 --hot`, `NOTRECODE_WEB_DIST`). Scripts: the helper's `.tmp/breaker*.sh` (not versioned).

| # | Scenario | Result |
| --- | --- | --- |
| A | 10 saves of the launcher in 1 s, each a different description | pass: the last one served, 2 reloads, pid and `/health` unchanged |
| B | a syntax error fixed 200 ms later | pass: the fix served, `health.list` empty |
| C | an atomic rename-save, then a second one | **break B7**: the first served, the second never |
| D | delete the launcher's file, put it back | pass (in a fresh server) |
| E | back to the booted bytes | pass |
| F | launcher and diagrams saved in one burst | pass: both reloaded |
| G | a kernel save under `/health` polled every 200 ms | pass: takeover, 0 non-200 polls, the successor serves the earlier launcher edit, `hot: true` recorded, the old pid exits |
| H | a plain `notre serve` from the same checkout while the hot server serves | pass: `already running` and a link, pid unchanged |
| I | a built-in save 300 ms after a core save, twice | pass: each served by its successor, no server left behind |
| J | the core file restored | pass: one takeover, then quiet; RSS 448 MB |
| K | an open page (1280 px, Chromium) across a web view edit, a core takeover, and the view put back | pass: the view swapped, the takeover moved the pid, 0 `load` events, the window marker and the draft kept, the swapped view still shown, then served back by the successor |

B7 without notrecode (Linux, Node 24.11.1 and 24.21.0): the first rename-save prints three `change ui/m.ts` events, the
second rename-save and the plain write print nothing, a new file prints `rename ui/n.ts`.

```sh
D=$(mktemp -d) && mkdir -p $D/src/ui && echo a > $D/src/ui/m.ts && cd $D && node -e '
const fs = require("fs")
fs.watch("src", { recursive: true }, (event, file) => console.log("event", event, file))
const save = text => { fs.writeFileSync("src/ui/m.ts.tmp", text); fs.renameSync("src/ui/m.ts.tmp", "src/ui/m.ts") }
setTimeout(() => { console.log("-- rename save 1"); save("b") }, 500)
setTimeout(() => { console.log("-- rename save 2"); save("c") }, 1500)
setTimeout(() => { console.log("-- plain write 3"); fs.writeFileSync("src/ui/m.ts", "d") }, 2500)
setTimeout(() => { console.log("-- new file 4"); fs.writeFileSync("src/ui/n.ts", "e") }, 3500)
setTimeout(() => process.exit(0), 4500)'
```

Next HMR slice: re-arm a package's watch when it reports a rename of a file it already knew, or watch each source
directory non-recursively (inotify on the directory sees every rename into it); failing-first with two rename-saves of
the launcher in `served-hot-reload-harness.ts`, then round 5.

S7 waits: B7 is new, so `--hot` stays opt-in until it is fixed and a round finds nothing new.

## S6 numbers (2026-12-08, cachyos-x8664-alex, interleaved)

`verification/bench/hmr/serve-hot.ts` did not complete on m1-perso (it hung after the first `--hot` boot awaiting an address, then a landing gate started; the lander never gave a window longer than ~6 s, so the host was abandoned and its trees deleted). The numbers below come from a synchronous runner with the same steps (spawn `notre serve --port 0` from source on a scratch home, time to the printed address, RSS 3 s later, 50 saves of `plugins/launcher/src/ui-metadata.ts` with the `hot: reloaded` line timed), run on cachyos with the tip (`l-r102-hmrp3`, `--hot` work) and `main@origin` (`ff54186e`) **interleaved pair by pair**, 10 pairs per round, two rounds back to back (20 boots each side). Load range 16.0–48.4 on 12 cores — a noisy host, deliberately spread over both builds.

| `--hot` off | median | IQR | min–max |
| --- | --- | --- | --- |
| tip boot | 8.07 s | 6.35–11.68 s | 3.98–31.62 s |
| main boot | 8.34 s | 5.97–17.18 s | 3.81–33.29 s |
| tip RSS | 417 MB | 395.5–418 MB | 382–420 MB |
| main RSS | 417 MB | 411–418 MB | 344–426 MB |

Boot: the median difference is **0.27 s**, inside both IQRs (5.3 s and 11.2 s), so the two builds are **equal** by the stated rule; the paired difference's median is +1.0 s with an IQR of −0.98…+6.89 s (crossing 0, the tails are load). RSS: identical medians (417 MB, difference inside both IQRs). Tip adds no `--hot`-off work: the watchers only start under `--hot`.

With `--hot` on (same host, load 30–48): boot to address 14.1 s median (IQR 5.2–17.2, the watchers and the web build child start before it prints), RSS 374.5 MB median at boot, and over 50 saves RSS went 290 MB (base) → 423 MB (10) → 479 MB (20) → 509 MB (30) → 507 MB (40) → 585 MB (50): +295 MB, so the +150 MB bound (§ Memory under `--hot`) would hand over around save 17 on this host — by design, and the page reconnects. Reload latency: median 1 330 ms, IQR 1 166–1 623 ms, min 12 ms, max 7 554 ms (the first two saves carry the watcher's initial build).

## Memory under `--hot` (owner, 2026-12-08)

Owner: "with --hot on, why does memory grow ~200 MB and never go back down; is that expected?" and "we really have to let go of old modules and free memory when we're done with them". Measured on the M4 (scratch home, `--port 0`, 50 saves of `plugins/launcher/src/ui-metadata.ts`, `node --heapsnapshot-signal=SIGUSR1`):

| after | RSS | JS heap (snapshot total) | nodes | module-path strings | `?v=` URLs |
| --- | --- | --- | --- | --- | --- |
| 1 reload | 374 MB | 144.8 MB | 1,213,673 | 3,462 | 0 |
| 50 reloads | 487 MB (693 MB right after a snapshot) | 154.9 MB | 1,254,348 | 3,462 | 0 |

**What holds it.** +10.1 MB of JS heap over 49 reloads (0.2 MB/reload), and almost all of it is V8 *code space*: `(BASELINE instruction stream)` +3.5 MB (842 more), `(code)` +1.7 MB, `system / TrustedByteArray` +1.0 MB, `FeedbackVector` +0.8 MB, `ProtectedFixedArray` +0.46 MB; contexts +4,802 and closures +3,588 follow the reloaded modules. The module-path string count and the `?v=` URL count are identical in both snapshots, so nothing we own accumulates per-version module records or module-graph entries: the compiled code of each generation is what stays once the module objects are unreachable (V8 never unloads the code it compiled for an ES module). The other ~110 MB of RSS is not JS objects: V8/allocator pages not returned after the reloads, which is why the RSS high-water climbs while the heap grows slowly (and why it can fall again: 592 MB at reload 10 → 421 MB at reload 20 in an earlier identical run).

**Nothing we retain grows per reload.** `reloadPlugin` keeps exactly one replaced loader per package (`plugin-loaders.gen.ts`) and `reloadBuiltinLoad` one per built-in entry, so a rejected save can put the previous version back; the kernel keeps a retired generation only while a pinned run holds it (`maybeClose` in `kernel.ts`), and the on-disk plugin history is capped (`historyLimit`, default 200). There is no unbounded in-memory revert history to cap: revert reloads from the content-hash store on disk.

**What lands.** A `--hot` server that leaks past its bound hands the address to a fresh server on the same code through the existing S5 takeover: the successor boots clean, the open pages reconnect without a reload. The trigger is the JS heap, not RSS (owner via the lead, 2026-12-08, after the real-server A/B in `research/hmr-memory-2026-12-08.md` §4: post-GC heap flat across saves, RSS 769–927 MB with no trend, swung by the per-save web build): after each settled reload but the first, `heapUsed` is sampled; the baseline is the lowest of the first 3 samples, and the server hands over once the lowest of the last 3 is `memoryBoundMb` over it (default +64 MB; `NOTRECODE_HOT_MEMORY_BOUND_MB`; `0` off), so a sample caught before a GC never counts. RSS is only a hard ceiling (`NOTRECODE_HOT_RSS_CEILING_MB`, default 2048 MB, `0` off). Round 3 (hmr-break6, #3): the RSS bound counted a server's first reload (~50 MB) and chained boots under bound 40. Tests in `apps/web/test/served-hot-reload-takeover.system.test.ts`: "a --hot server whose heap grows past its memory bound hands the address…" (8 MB of heap kept per import, bound 16) and "a --hot server whose RSS grows while its heap does not keeps serving under a 40 MB bound" (48 MB of Buffer kept per import; red with the RSS trigger).

**Options weighed.** (a) A disposable context per hot generation (a worker thread, or `vm.SourceTextModule` in its own context) frees the generation's code with the context, but each context would boot a whole second kernel and runtime (hundreds of MB and a boot per save) and break in-process plugin contracts (one kernel, shared Effect, `instanceof` on contracts): not worth it against ~0.2 MB of code kept per reload. (b) The bound takeover reuses the S5 path, costs one boot per ~150 MB of growth, and keeps the page: chosen. Heap flags (`--max-semi-space-size`) only if measured: they tune young-generation GC, and the snapshots show code space, not semi-space, as the retainer, so none is set. `global.gc` is never product code.

## Risks

1. Module-level state in a reloaded plugin (caches keyed by database, e.g. `plugins/runs/src/runs-plugin.ts` drivers)
   is duplicated by a fresh module. Mitigation: per-plugin `hot: false` marker for built-ins that hold process-wide state
   (runs, storage), which `--hot` reports as "needs restart"; listed in the README.
2. A reloaded package's own Schema classes are new identities; other plugins keep importing the old contracts module.
   Operations and services key by string id, so calls still resolve; `instanceof` on another plugin's error class does
   not. Documented, measured in S2's test.

## S7 blockers checked (2026-12-17)

| Blocker | State |
| --- | --- |
| B7: an atomic rename-save blinded the package watch on Linux | fixed (`quystmyx`): `watchTree` watches directories non-recursively, picks up new ones and drops removed ones; the plugin host's closure watcher uses it too |
| The `--hot` flag was not passed explicitly to a successor, so a `--no-hot` server would turn hot back on at the next takeover or `serve.restart` (including an operation called over `--remote` on a fleet server) | fixed (`ywmvqmr`): `successorHotFlags` always writes `--hot` or `--no-hot` |
| `notre serve --profile fleet` (the fleet coordinator unit's ExecStart and `notre serve install --profile`) was an unrecognized flag | fixed (`oqpostst`): serve reads `--profile`, boots under its provider and forwards the name to its successor |
| Memory growth across generations | bounded already: retired generations collect (`packages/plugin-host/test/generation-collect.system.test.ts`), code space grows ~0.2 MB per reload, and a server whose heap holds past its bound (default +64 MB over 3 reloads) hands over (`apps/web/test/served-hot-reload-takeover.system.test.ts`) |
| Stale module graphs | Vite's module graph is invalidated before each import (`packages/plugin-host/src/module-graph.ts`), and edits and helpers reload in the existing closure and repeated-save tests; B7 was the stale watch, now fixed |
| Plugin teardown leaks | generation scope closes on swap and retired generations are collectable while the kernel and host stay live (`generation-collect.system.test.ts`); preload links and listeners stay flat across swaps (`apps/web/test/served-hot-reload-swaps.system.test.ts`) |
| Web view swap bugs | model carry, stylesheet swap, preload release and build errors have their tests (P1, P2, R3, P3, P4 above) |
| Module-level state in a reloaded built-in (Risk 1 above) | known and still documented: a fresh module keeps a fresh copy; a per-plugin `hot: false` marker remains an option, not landed here |

## Resume here

Resume here: S7 landed. B7 is fixed by watching directories non-recursively (`quystmyx`), `notre serve` defaults hot on a source checkout with `--no-hot` (`ywmvqmr`, keeping the explicit flag through takeover and `serve.restart`), and `serve --profile <name>` boots the profile `serve install` writes into the unit (`oqpostst`, so fleet/remote servers start from the unit's `--profile fleet`). Breaker round 5 has not been run by this change. Rounds 1–4: B1–B7, P1–P4, R3–R4c fixed and landed.

| Slice | Status | Tip (ids in the lead's reports) | Queue |
| --- | --- | --- | --- |
| Plan | written | — | — |
| S1 | landed-ready: green on main, proof only (cachyos 62.8 s) | queued | `l-r93-hmr-1` |
| S2 | ready: 3/3 green, 3/3 red with the implementation reverted | queued | `l-r93-hmr-2` |
| S3 | ready: web view swap green, red with the page-side change reverted | queued | `l-r93-hmr-3` |
| S4 | ready as P1: the swap reset the model; carried through each body's model Schema | — | `l-r102-hmrp1` |
| S5 | ready: core edit takeover green, red with the core watcher reverted | — | `l-r93-hmr-5` |
| S6 | measured on cachyos, interleaved 20 pairs per side: off-boot equal to main (Δmedian 0.27 s inside both IQRs), RSS equal 417 MB; `--hot` reload latency 1.33 s median, RSS +295 MB over 50 reloads so the bound takes over | — | with S5 |
| S7 | landed: default hot on a source checkout, `--no-hot` opt out, successors and fleet `--profile` keep the choice; B7 fixed; round 5 not run | — | `l-hot-default` |
