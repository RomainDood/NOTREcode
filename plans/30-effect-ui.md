# 30 — Effect UI: the web UI migrates (strangler); the TUI keeps our renderer

Status (user, 2026-11-26; evidence in §1):

| Decision                                                                                 | Tag                                                                 |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| The web UI is Effect UI (`@effect/ui`, `@effect/ui-kit`), as a plugin                    | `DECIDED`                                                           |
| Migration is strangler-style; an Effect UI view inside a Foldkit page is an island       | `DECIDED` as the transition                                         |
| End state: the whole web shell is Effect UI, Foldkit removed                             | `DECIDED` (phase 4)                                                 |
| Plugin UI API: a `Module` body exports an Effect UI component                            | `DECIDED` (phase 2, built)                                          |
| During phases 2–3 a plugin reload may blank a dock panel body until the next one is live | `DECIDED` (owner, 2026-11-29), make-before-break returns in phase 4 |
| The TUI keeps our renderer (own cell-grid renderer on `effect/Terminal`)                 | `DECIDED` (2026-11-26, spike)                                       |
| Effect UI's own terminal target (OpenTUI)                                                | `REJECTED` (2026-11-26, final)                                      |
| Effect UI components on our own `Canvas` renderer (`Host`)                               | `CANDIDATE`, three gates (§6)                                       |
| The plugin UI API has one version; no backward compatibility before the first release    | `DECIDED` (owner, 2026-11-30)                                       |
| Shared components declare kit examples beside them; the `ui-kit` panel lists them        | `DECIDED` 2026-12-06 (owner round 41, plugins/ui-kit/README.md)     |

Islands are transitional, not the destination: each phase moves one view, and phase 4 replaces the shell root, so the
end state is a full Effect UI shell. The TUI question is settled for now: the 2026-11-26 spike measured both terminals,
OpenTUI is `REJECTED` for good, our renderer is `DECIDED`, and Effect UI components on our own `Canvas` renderer stay
`CANDIDATE` until all three gates in §6 hold.

**A reload may blank a panel body until phases 2–3 are done** (`DECIDED`, owner, 2026-11-29). A hosted body's State, its
DOM and its Effect UI root belong to the generation that mounted them, so a plugin reload can swap the body before the
next one is live: the panel draws nothing until it is. That is accepted while the shell itself is still Foldkit, because
the alternative — keeping the old body drawn while the new generation's body is built, validated and then swapped — is
the work of phase 4's shell root, done twice, in the seam phase 4 deletes. The end state must not have it: phase 4's
root swap is make-before-break (build and validate the next generation, swap, drain the old one, AGENTS.md architecture
rule 6), and it is where a reload keeps every panel drawn.

Resume here: phase 4 landed 2026-11-29 — the page boots the Effect UI shell root; on 2026-11-30 Foldkit left the repository and the plugin UI API kept one version (owner's pre-release rule). Before it: chunks A–D, F, G, H and every phase-1 leaf panel landed 2026-11-26/27 (dependency, button classes, the
island bridge, Usage, Plugins, Budgets, Traces, Settings › General, Settings › Plugins, the Backlog board, the first-run
card). Phase 1's list in §2 is complete. Phase 2 (the plugin UI API) landed 2026-11-29 to its own short plan,
the retired effect-ui-module-v2 plan: a `Module` body answers with an Effect UI component. Phase 3 opened 2026-11-28
with its lowest-risk view, the sidebar's thread list (`views/thread-list-component.ts`), landed as 3a: `44148b63` (the
shell channel that carries the shell's own facts to any island), `97aeb93d` (the island itself) and `95bc3164` (its URL
state); 3c (Settings › Triggers) landed 2026-11-29. Phase 3b's first view, the command palette, moved 2026-11-29
(`views/palette-component.ts`: query, rows, keys, search hits and generated forms are the body's own; the shell keeps
whether it is open and the seed a command gives it, and a reseed remounts the body by revision). The composer moved
next (`views/composer-component.ts`: field, keys, controls, tray and the mention, shared-draft and starter hosts; the
thread view keeps the draft, files and run that `page.composer.*` read, and publishes them on the tab's own channel,
`views/composer-facts.ts`, where the composer drops late echoes of its own typing). Phase 2b moved the first-party
timeline and header slot bodies to Effect UI modules (agent-loop, artifacts, project-checks, agent-plan, agent-presets, presence). The
timeline moved next (`views/timeline-component.ts`, rows on `views/timeline-facts.ts`, Markdown in
`views/markdown-view.ts`): its slots draw each module's component as a keyed lazy child of the timeline root
(`effect-ui/slot-items.ts`), never a second root, which would not receive its clicks. Chunk E is done: the TUI decision is recorded in `apps/tui/README.md`
§Framework and was verified there on 2026-11-29.

## 1. Decision and evidence

What Effect UI is (read from the upstream repository at commit `4d6d7ec`, cloned shallow; MIT):

1. `@effect/ui` (core, host-agnostic: `Component`, `Command.Service`, `Subscription`, `Query`, `Router`, `Feature`,
   `Mount`, `Component.lazy`, `h.keepAlive`), `@effect/ui/html` (DOM host, SSR, hydration, Markdown), `@effect/ui-kit`
   (≈50 unstyled headless components: Dialog, Tabs, Menu, Select, Combobox, Toast, VirtualList…), `@effect/ui-devtools`
   (message log overlay, time travel, Node MCP server, WebMCP, a Vite plugin that keeps component state across reloads),
   `@effect/ui-opentui` (terminal). Elm architecture with Schemas for props/Model/messages/events; it names itself a
   Foldkit successor (ports Foldkit's examples, keeps Foldkit's naming rules, LLMS.md "differs from Foldkit in five
   places"). Authors: tim-smart (Effect core) and devinjameson (Foldkit's author).
2. Maturity: repository created 2026-11-15, 273 commits, 114 stars, version `0.0.0`, **not on npm**; snapshots only
   from `https://pkg.pr.new/Effect-TS/ui/@effect/<pkg>@<sha>`. Peer `effect ^4.1.4`: our pinned 4.1.7 works (4.1.5 at planning time; see `pnpm-workspace.yaml` and the PoC's
   typecheck and tests below). Every package of the snapshot is pinned by one sha in `pnpm-workspace.yaml`; an upgrade is
   its own commit with the PoC tests as canary. If the host disappears, vendor the MIT tarballs (documented fallback).
3. Testing: `Story` (update only, Commands as data, end check fails on unacknowledged effects — stricter than Foldkit's),
   `Scene`/`HtmlScene` (happy-dom, roles, clicks, `resolve`, `emitted`), `Play` (whole app), `TestHost`.

Measured during planning (Apple M-series, machine under load; commands run in the planner's scratch workspace):

| Check                                              | Command                                        | Result                                                                   |
| -------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------ |
| Usage port typechecks on effect 4.1.5              | `npx tsrs --noEmit -p <poc tsconfig>`          | 0 errors                                                                 |
| Usage Scene/Story tests                            | `pnpm exec vitest run <poc usage scene test>`  | 4/4 pass, 23 ms                                                          |
| …can fail                                          | same, after `ClickedStartThread: $ => $.model` | 1 failed / 3 passed                                                      |
| TUI sidebar FFI-free tests (Node 24)               | `pnpm exec vitest run <poc tui sidebar test>`  | 2/2 pass                                                                 |
| Bundle: transport + one `usage.report` call, no UI | `node <poc verification/bench/bundle-size.ts>` | 172 581 B / 56 772 B gz                                                  |
| Bundle: Usage on Foldkit + Foldkit Plus            | same                                           | 518 010 B / 174 332 B gz                                                 |
| Bundle: Usage on Effect UI                         | same                                           | 302 098 B / 102 248 B gz                                                 |
| ⇒ framework cost over baseline                     |                                                | Foldkit+Plus **+117.6 kB gz**, Effect UI **+45.5 kB gz** (−72 kB, −61 %) |
| TUI sidebar first frame, our renderer, Node 24     | `node <poc ours.mjs>` ×5                       | 40–65 ms (median 51); 7.3 kB JS                                          |
| TUI sidebar first frame, Effect UI + OpenTUI, Bun  | `bun <poc effect-ui.mjs>` ×5                   | 104–311 ms (median 265); 175 kB + 18 MB `@opentui/core` + 7 MB dylib     |
| same, Node 26.5.1 `--experimental-ffi`             | ×5                                             | 152–634 ms (median 199)                                                  |
| Peak memory / instructions                         | `/usr/bin/time -l` ×3                          | ours Node 15 MB / 0.40–0.53 G; OpenTUI Bun 31 MB / 0.75–0.84 G           |
| Full custom TUI today (context)                    | `node apps/tui/bench/startup.ts 5`             | firstFrame 372 ms, connected 1 664 ms (source mode, loaded machine)      |

Rendering correctness (frames from the PoC run): OpenTUI drew the sidebar right after `wrapMode: 'none'` (its default
wraps titles onto two rows); it truncates in the middle with ASCII `...` where ours ends with `…`; its search field
replaced the `/ ` prefix. All fixable, none better than ours. OpenTUI needs **Node ≥ 26.4 with `--experimental-ffi` or
Bun**: our pin is Node 24.11.1, `notre` ships a Node bundle, and prebuilt native libs exist only for
darwin/linux(glibc, musl)/win32 × x64/arm64 (no Android/Termux, no FreeBSD) — against golden rule 6 (runs anywhere) and
rule 10 (CLI budget: warm start < 50 ms). Code size: the Effect UI sidebar is 79 lines self-contained; ours is 52
sidebar lines on a 700-line in-repo renderer we already own and test.

Inventory of what moves today:

1. `apps/web/src/web`: 81 `.ts` files, 16 450 lines; 52 import Foldkit. `packages/docklayout`: 12 files import Foldkit
   (3 783 lines total). No plugin package imports Foldkit; plugins reach the page through `ui.contributions`
   (`Builtin` / `Module` / `Frame`, `packages/docklayout/src/ui/sources.ts`).
2. Foldkit Plus actually used: `foldkit-mixins-ui` `Button.view` (96 calls) and `Button.style`/`Recipes` (15, all in
   `ui/button.ts`), `Dialog` (2), `Tabs` (1); `foldkit-bundle` `Bundle` (22 files); `foldkit-surface` `Module`/`Surface`
   (3 files); `foldkit-mixins` Theme/AppStyle (`entry.ts`). `@foldkit/ui` dialog (1).
3. Public surface a migration changes: the `Module` plugin UI API (`pluginUiApi`, sources.ts:50–60 — hands plugins
   Foldkit's `defineView`, `defineMessageUnion`, `Command`, `Mount`, `hosted`); docs/guide/plugin-author.md §4. `Frame`
   (iframe + postMessage) is framework-free and does not change.

## 2. Migration order (strangler)

1. Phase 0 — groundwork (chunks A–C): Effect UI enters as a dependency pinned to one snapshot sha, never in the `vendor`
   chunk (its docs: a vendor group pulls lazy-only framework modules back into the initial load), and only through lazy
   chunks, so the page's initial budget does not grow during coexistence.
2. Phase 1 — leaf panels, one per chunk (D first, then the same recipe): Usage, Plugins, Budgets, Traces, Config, Plugin
   manager, Backlog body, Onboarding body — all landed. Each keeps its Foldkit `Bundle.lazy` declaration in
   `views/<name>.ts` (so `main.ts` is untouched) and its `-body.ts` view becomes one **island** (a Foldkit Mount that mounts
   the Effect UI component). The island reads what it needs through kernel operations itself; props stay small and stable.
   Two leaves keep props on purpose: the plugin manager takes the Plugins panel's install request, and the first-run card
   takes the checklist the page read, because the page's `#onboarding` element is what the layout and
   `first-view.system.test.ts` read (§7 items 11–12).
3. Phase 2 — plugin UI API: `Module` bodies export an Effect UI component. Shape and evidence in
   the retired effect-ui-module-v2 plan. Needs the "Plugin UI delivery" and
   "First-party plugin UI" rows of [09-decisions.md](09-decisions.md) updated when it lands.
4. Phase 3 — thread panel, timeline, composer, palette, thread list (owns `main.ts`, `views/thread-view.ts`,
   `thread-panel.ts`: blocked while another session edits them).
5. Phase 4 — shell root: `entry.ts` mounts an Effect UI root, docklayout's view moves, `foldkit-bundle`,
   `foldkit-surface`, `foldkit-mixins(-ui)`, `@foldkit/*` are removed and `foldkit` stayed only for a lazy plugin host until 4b. Done
   2026-11-29, measured: the entry went down (59 886 → 47 952 B gz) but the initial load went up (314 126 → 327 104),
   not the −70 kB §1 expected, because the dock layout draws on the first frame and Effect UI compresses less well
   than Foldkit; the measured cuts and the raise are in `apps/web/src/bundle-size.ts`.

What of Foldkit Plus stays: everything during coexistence (islands live inside a Foldkit page). After phase 4, nothing is
required: `Bundle`/`Bundle.lazy`/`withChild` → components, `Component.lazy`, `h.keepAlive`; `Surface`/`Module`
validation → Effect UI's Schema-typed props/messages/events; `Button`/`Dialog`/`Tabs` → `@effect/ui-kit` headless
components styled with YumCSS; the Button recipe styles → YumCSS classes in `apps/web/src/web/ui/` (chunk B). Keep a
Foldkit Plus piece only if a phase finds no ui-kit equivalent; record it here with the reason.

Risks:

1. API churn — 273 commits in 11 days; pin one sha, upgrade deliberately in its own commit with the PoC tests as canary.
2. Not on npm — pkg.pr.new URLs in the lockfile; integrity is pinned by pnpm, but offline installs need the store
   warmed; if pkg.pr.new disappears, vendor the tarballs (MIT).
3. Two runtimes in one page during coexistence — islands are separate Effect UI roots: no shared Model, events cross by
   callback; keep islands leaf-level.
4. HMR: our `viteHot` plugin (`apps/web/src/vite-hot.ts`) adds Vite's partial accept and the component accept footer by
   default in dev, using Effect UI's `hotOn` swap and state snapshot; `notre serve --hot` swaps rebuilt views and carries
   each instance's Model and scroll (`plugins/docklayout/src/ui/model-carry.ts`). The HMR budget in
   [03-harness.md](03-harness.md) is about server plugins, unaffected.
5. `Story` end checks are stricter: every Command/event must be acknowledged, so tests are longer but catch more.

## 3. Chunks

Rules for every chunk: work in your own workspace, then `pnpm install --offline --frozen-lockfile` (except chunk A, which
changes the lockfile); `node --run`, not `pnpm run`; the 2 s default test timeout (a load-induced timeout: rerun the file
alone before investigating); no `node:*` imports; phone 390 px / 44 px targets for anything drawn. **Never touch**
`apps/web/src/web/shell/shell-view.ts`, `plugins/threads/src/ui/thread-view-part.ts`, `apps/web/src/web/{errors,thread-panel}.ts`,
`apps/web/src/dev.ts`, `plugins/webmcp/src/driver.ts`, `.agents/skills/real-model-ui-qa`,
`plans/09-decisions.md` (lead-owned until the user approves a row), `AGENTS.md` (lead-owned).

Order: A first (dependency + lockfile). Then B and C in parallel. D after B and C land. E is independent of all.

### Chunk A — dependency, pin, vendor exclusion (landed 2026-11-26)

Files: `pnpm-workspace.yaml`, `apps/web/package.json`, `apps/web/src/vite-config.ts`,
`apps/web/test/bundle-budget.test.ts`, `pnpm-lock.yaml`.

1. `pnpm-workspace.yaml` catalog (after `'@foldkit/ui': 0.171.0`): `'@effect/ui': https://pkg.pr.new/Effect-TS/ui/@effect/ui@4d6d7ec`
   and the same for `@effect/ui-kit`, with the comment `# Effect UI is not on npm: one snapshot sha for all its
   packages, upgraded in its own commit (plans/30-effect-ui.md).`
2. `apps/web/package.json`: `"@effect/ui": "catalog:"`, `"@effect/ui-kit": "catalog:"`; devDependency `"happy-dom": "21.0.4"`.
   `pnpm install`. Check: `apps/web/node_modules/@effect/ui/dist/html/BrowserHost.js` exists.
3. `bundle-budget.test.ts`: assert no initial module matches `/\/node_modules\/@effect\/ui(-kit)?\//u`, message
   `'Effect UI loads only with a lazy island until the shell moves (plans/30-effect-ui.md)'`. Shown red by importing
   `@effect/ui/html` in `apps/web/src/web/entry.ts` and using an export (a bare import is tree-shaken: `sideEffects` is
   `[]`), then removed.
4. `vite-config.ts` `lazyOnly`: `'/@effect/ui/'`, `'/@effect/ui-kit/'`, with the comment `// Effect UI: never in vendor
   (its docs: a vendor group pulls lazy-only framework modules into the initial load).`
5. Done: `pnpm exec vitest run apps/web/test/bundle-budget.test.ts` passes; `node apps/web/src/bundle-size.ts` entry
   63 993 B gz and initial 242 191 B gz, identical before and after (the dependency is in no chunk).

### Chunk B — YumCSS button classes (executor 2)

Files: new button classes (now `packages/web-plugin/src/button-classes.ts`), `apps/web/test/styles.test.ts` (one case).

1. Read `ui/button.ts` (`ButtonStyles` from `Recipes.Button.style`) and `foldkit-mixins-ui/dist/recipes/button.js` for the
   recipe's values (`primary`, `solid`, `outline`, `ghost` × `sm`/`md`). Write `buttonClasses` as `css.class({...})` per
   variant with the same tokens, 44 px min height on `sm` and `md`, `pressable` composed in.
2. Failing-first: a `styles.test.ts` case that builds the app and asserts the stylesheet has a rule from
   `button-classes.ts` (import one class, check the sheet contains it). Fails before step 1's file exists.
3. Do not replace any existing `Button.view` call (that is each view's own chunk).
4. Done: `pnpm exec vitest run apps/web/test/styles.test.ts`.

### Chunk C — the island bridge (executor 3)

Files: new `apps/web/src/web/effect-ui/island.ts`, new `apps/web/test/island.test.ts`.

1. `mountIsland({ component, events, props, element, layer, onEvent })` (`events` = the component's own events Schema, so
   the payload stays typed — no `Schema.Unknown`): a scoped Effect that defines a host component `Island`
   (`Html.component({ name: 'Island', model: Schema.Struct({}), message: UiSchema.TaggedEnum({ Emitted: { event: events } }) })`)
   whose view renders the child `component(h, { props, onEmit: event => IslandMessage.Emitted({ event }) })` and whose
   update runs a `Command.make('ForwardIslandEvent', …)` calling `onEvent` (ends in `Command.asNoop`); mounts it with
   `BrowserHost.mountEffect(Island, {}, element, { head: false })` provided with `layer`.
2. `islandMount(name, load)`: a Foldkit `Mount.defineStream` (pattern: `views/draft-body.ts` `DraftEditor`, lines 86–105)
   whose `execute` awaits `pageClient` (kernel-client.ts), lazy-imports the component module, provides
   `Layer.succeed(KernelClient, client)`, runs `mountIsland` and offers each event to the Mount's queue. `island.ts`
   itself must only be reached by `import()` from a `-body.ts` file.
3. Failing-first `island.test.ts` (`// @vitest-environment happy-dom`): define a tiny Effect UI component with one button
   emitting `Pressed`; `mountIsland` into a `document.createElement('div')`, click the button, assert `onEvent` got
   `{ _tag: 'Pressed' }`; close the scope and assert the div is empty. Show red first (import error before `island.ts`,
   and once with `onEmit` not wired).
4. Done: `pnpm exec vitest run apps/web/test/island.test.ts`; `npx tsrs --noEmit -p tsconfig.json` clean for the file.

### Chunk D — first view: Settings › Usage on Effect UI (executor 1, after A–C)

Files: new `plugins/observability/src/ui/usage-parts.ts`, `plugins/observability/src/ui/usage-overview.ts`,
`plugins/observability/src/ui/usage-tabs.ts`, new `plugins/observability/test/ui-usage.effect.test.ts`, `apps/web/test/empty-states.scene.test.ts`
(usage case only).

1. Copy the planner's PoC `usage.ts` component (scratch, not versioned: `.tmp/plans/effect-ui-poc/src/usage.ts` in the
   shared checkout, removed with the batch) to `views/usage-component.ts`; fix imports to `../design/…`, `../errors.ts`,
   `../kernel-client.ts`; replace `primarySm` with chunk B's class. Replace the `titles` prop by a `threads.list` read in
   a `Query` or a second Command, so the island has no props (phase 1 rule). If the PoC copy is gone, the component is a
   `Query` over `usage.report` plus a start-thread button emitting `RequestedNewThread`.
2. Copy the PoC's usage Scene test to `test/usage.effect.test.ts` (import path → `../src/web/views/usage-component.ts`).
   Red first: run it before step 1 (module missing), then with the emit removed.
3. `usage-body.ts` view → `h.div([h.Id('usage-island'), h.OnMount(UsageIsland({}))], [])` where
   `UsageIsland = islandMount('UsageIsland', () => import('./usage-component.ts'))` (same `h.OnMount(Mount(args))` form as
   `draft-body.ts:289`); the component keeps `id="usage"` on its own section; `update` maps the island's
   `RequestedNewThread` to the existing `StartedThread` OutMessage. `usage.ts` keeps `Bundle.lazy` with an empty Model;
   drop `LoadUsage` and the `turns` subscription (they moved into the component). Keep every DOM id (`usage-by-thread`,
   `usage-by-model`, `usage-start-thread`, `usage-error`) so `test/usage-settings.system.test.ts` and
   `redesign.system.test.ts` keep working.
4. `empty-states.scene.test.ts`: the usage case can no longer see inside the island; move its assertions to
   `usage.effect.test.ts` and keep a Foldkit Scene asserting the `#usage-island` host renders.
5. Done: `pnpm exec vitest run apps/web/test/usage.effect.test.ts apps/web/test/empty-states.scene.test.ts
   apps/web/test/bundle-budget.test.ts`; `pnpm exec vitest run apps/web/test/usage-settings.system.test.ts`
   (Playwright, desktop + 390×844); `node apps/web/src/bundle-size.ts`: initial unchanged (±1 %), `usage-body` lazy chunk
   grows by Effect UI (record the number); `NOTRECODE_SCREENSHOTS=1` phone + desktop shots of Settings › Usage, empty and
   with rows.

### Chunk E — record the TUI decision (executor 2, any time)

Files: `apps/tui/README.md` (new section "Framework", 6 lines), a new bench README row if a bench README
exists. Content: the §1 TUI rows (first frame, footprint, runtime requirement) plus the 2026-11-26 spike numbers, and
"keep our renderer `DECIDED`, OpenTUI `REJECTED`, Effect UI components on our `Canvas` renderer `CANDIDATE` behind the
§6 gate". No code. Done: `node --run fmt:check`.

### Chunk F — second island: Settings › Plugins (landed 2026-11-26)

Files: new `plugins/plugin-manager/src/ui/plugin.ts`,
new `plugins/plugin-manager/test/manager-ui.effect.test.ts`,
`apps/web/test/empty-states.scene.test.ts` (plugins case only), `apps/web/artifacts/plugins-island-*.png`.

1. `plugins-component.ts`: Effect UI component over `plugins.history` (a `Command.Service`), `plugins.outcomes` and
   `client.generations` (two Subscriptions), and `plugins.revert` (a second `Command.Service`), with the page's
   `KernelClient` provided by the island. The component keeps the panel's section and every DOM id (`plugins`,
   `plugin-generation`, `generation-changes`, `restore-files`, `plugins-empty-block`, `plugins-empty`, `plugins-install`,
   `plugin-history`, `revert-<id>`, `plugin-outcome`, `plugins-error`), and emits `RequestedInstall`.
2. `plugins-body.ts` becomes `h.div([h.Id('plugins-island'), h.OnMount(PluginsIsland())], [])`; `plugins.ts` keeps
   `Bundle.lazy` with an empty Model, one `Install` message and the `while` placeholder that calls `load()` (the bundle
   sends no Message before its island exists, so `Bundle.lazy` alone would never load it).
3. `plugins.effect.test.ts` red first (module missing), then with the `ClickedInstall` emit removed
   (`1 failed / 3 passed`). `empty-states.scene.test.ts` keeps a Foldkit Scene on the host element and its Mount.
4. Done: `plugins.effect` 4/4, `empty-states.scene` 7/7, `plugins.system` 1/1; `node apps/web/src/bundle-size.ts`: entry
   63 806 → 62 972 B gz, initial 317 169 → 316 335 B gz, the island and Effect UI in a 36 919 B gz lazy `island` chunk;
   `NOTRECODE_SCREENSHOTS=1` shots of the panel with one and with two versions at 1280×800 and 390×844.
5. Trap found: a dev home always holds one active version entry (the boot writes it), so the panel's empty state is
   reachable only from a home that never loaded plugin files; the Scene test covers it, the screenshots show the list.

## 4. Progress

| Chunk | What                                                                                                  | State                                                                                           | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A     | Dependency, pin, vendor exclusion, budget test                                                        | done 2026-11-26                                                                                 | `vitest apps/web/test/bundle-budget.test.ts` 1/1; entry 63 993 / initial 242 191 B gz unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| B     | YumCSS button classes for the island components                                                       | done 2026-11-26                                                                                 | `packages/web-plugin/src/button-classes.ts`; `vitest apps/web/test/styles.test.ts` 5/5                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| C     | `effect-ui/island.ts` bridge + happy-dom test                                                         | done 2026-11-26                                                                                 | `vitest apps/web/test/island.test.ts` 1/1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D     | Settings › Usage as the first island                                                                  | done 2026-11-26                                                                                 | commit `65d861bc`; `usage.effect` 4/4, `usage-settings.system` pass; `apps/web/artifacts/usage-island-*`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| E     | TUI decision recorded in `apps/tui/README.md`                                                         | done 2026-11-29                                                                                 | `apps/tui/README.md` §Framework: first frame 51 ms against 265/199 ms, 15 MB against 31/50 MB, no native code                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| F     | Settings › Plugins (plugin file versions) as the 2nd island                                           | done 2026-11-26                                                                                 | `plugins.effect` 4/4, red first with the install emit removed; `empty-states.scene` 7/7; `plugins.system` pass; entry 63 806 → 62 972 B gz, initial 317 169 → 316 335 B gz, the 36 919 B gz `island` chunk loads lazily; `apps/web/artifacts/plugins-island-*`                                                                                                                                                                                                                                                                                               |
| G     | Settings › Budgets as the 3rd island (the header chip's statuses stay in the shell)                   | done 2026-11-27                                                                                 | commit `144a3961`; `budgets.effect` 4/4, red first (the component module did not exist yet); `empty-states.scene` 7/7; `budgets.system` pass; entry 64 977 → 64 864 B gz, initial 314 466 → 314 352 B gz, the 3 424 B gz `budgets-component` chunk loads lazily and `budgets-body` shrinks 2 577 → 753 B gz                                                                                                                                                                                                                                                  |
| H     | Settings › Traces as the 4th island                                                                   | done 2026-11-27                                                                                 | commit `14d66557`; `traces.effect` 4/4, red first; `empty-states.scene` 7/7; `traces.system` 1/1; `inspection-line` 2/2; entry 64 864 → 64 280 B gz, initial 314 352 → 313 092 B gz, the 4 577 B gz `traces-component` chunk loads lazily and `traces-body` is 679 B gz                                                                                                                                                                                                                                                                                      |
| I     | Settings › General (Config) as the 5th island                                                         | done 2026-11-27                                                                                 | commit `eb04a2a0`; `config.effect` 8/8 (red first, the module did not exist), the typed-control Scene cases moved into it; `config.system` pass; entry 64 264 → 63 935 B gz, initial 313 076 → 312 747 B gz, `config-body` 4 569 → 687 B gz and the 5 090 B gz `config-component` loads lazily                                                                                                                                                                                                                                                               |
| J     | The plugin manager as the 6th island (the Plugins panel's install request rides mount-time props)     | done 2026-11-27                                                                                 | commit `84321830`; `plugin-manager.effect` 9/9 (red first: 3 failed with the save command removed); `plugins.system`, `packs.system`, `plugin-grants.system` pass; the Foldkit `setting-fields.ts` and `settings-forms.scene` are deleted; entry 63 935 → 63 338 B gz, initial 312 747 → 312 150 B gz, `plugin-manager-body` 7 298 → 783 B gz and the 7 940 B gz `plugin-manager-component` loads lazily                                                                                                                                                     |
| K     | The Backlog board as the 7th island (drag and drop on the host's `draggable`/`dropTarget`)            | done 2026-11-27                                                                                 | commit `6ad14678`; `backlog.effect` 5/5 (red first: the module did not exist), its typed `backlog.scene` cases moved there; `empty-states.scene` 7/7; `backlog.system` timed out on main and here on the loaded machine (§7 item 11); entry 63 411 -> 62 985 B gz, initial 313 088 -> 312 518 B gz, `backlog-body` 4 367 -> 718 B gz and the 8 099 B gz `backlog-component` loads lazily                                                                                                                                                                     |
| L     | The first-run card as the 8th island (props in, dismissal out, `#onboarding` moved onto the host)     | done 2026-11-27                                                                                 | commit `235e3ee6`; `onboarding.effect` 8/8 (red first: the card had no props); `first-view.system` 2/2; entry 62 985 -> 63 154 B gz, initial 312 518 -> 312 746 B gz, `onboarding-body` 735 -> 1 110 B gz and the 3 981 B gz `onboarding-component` loads lazily                                                                                                                                                                                                                                                                                             |
| 2     | Plugin UI API: a `Module` body answers an Effect UI component                                         | done 2026-11-29; shape and evidence in the retired effect-ui-module-v2 plan                     | `plugin-module.effect` 2/2 (red first: the page's bridge module did not exist), `registry` 12/12; no `@effect/ui` module in an initial chunk                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 3a    | The sidebar's thread list as an island (rows, paging, search, unread badges, row menu, toast)         | done 2026-11-28                                                                                 | `thread-list.effect` 10/10 (red first: the component did not exist); `empty-states.scene` 7/7; `thread-row-actions.system` 2/2, `first-view`, `phone-drawer`, `live-streams`, `new-thread-tabs`, `notifications`, `redesign`, `phone-tabs`, `panel-single`, `toast-footer` pass; entry 64 811 → 63 478 B gz (budget 65 000, measured on `f94cdaac`), initial 238 862 B gz unchanged, `thread-list-body` 5 356 → 1 182 B gz and the 8 691 B gz `thread-list-component` loads lazily; `apps/web/artifacts/thread-list-island-{light,dark}-{desktop,phone}.png` |
| 3b    | Thread panel, timeline, composer, palette                                                             | done 2026-11-29 (the rest in the retired effect-ui-phase4 plan)                                 | every 3b row of the retired effect-ui-phase4 plan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 3c    | Settings › Triggers as an island (every trigger, its history, a confirmed switch)                     | done 2026-11-29                                                                                 | `triggers.effect` 4/4 (red first: the component module did not exist), `url-state-views` 14/14, `islands.system` 4/4 pass; entry 66 003 → 65 135 B gz (budget 66 000, unchanged), initial 318 166 B gz unchanged; the registry's load half moved to `effect-ui/island-loaders.ts` (a lazy chunk, pinned by `bundle-budget.test`), which is the 963 B gz the page got back                                                                                                                                                                                    |
| 3d    | Settings › Improve as an island (open proposals, their evidence and proof, review, a confirmed apply) | done 2026-11-29                                                                                 | `improve.effect` 6/6 (red first: `Failed to resolve import ../src/web/views/islands/improve-component.ts`); entry 64 374 B gz (budget 66 000, unchanged), the 4 967 B gz `improve-component` chunk loads lazily; `features.json`, a capture and a live click-through stay W15 in [plans/17](17-verification-debt.md)                                                                                                                                                                                                                                         |
| 4     | Shell root on Effect UI; Foldkit removed; budgets lowered                                             | done 2026-11-29: `entry.ts` mounts the root, Foldkit only in a lazy plugin host (removed in 4b) | entry 59 886 → 47 952 B gz (budget 66 000 → 48 700), initial 314 126 → 327 104 (320 000 → 333 400, reasons in `apps/web/src/bundle-size.ts`); `shell-root.effect` 6/6 with make-before-break and a plugin module in the root; `bundle-budget` 3/3                                                                                                                                                                                                                                                                                                            |
| 4b    | The Foldkit plugin host and `foldkit` removed; one plugin UI API (owner's pre-release rule)           | done 2026-11-30                                                                                 | initial 328 439 → 325 378 B gz (budget 333 400 → 331 900); `plugin-module.effect` and `shell-root.effect` refuse a module that does not answer `{ component, events }`; `bundle-budget` asserts no Foldkit module                                                                                                                                                                                                                                                                                                                                            |

Between A and chunks C–D the knip gate stayed red: `@effect/ui`, `@effect/ui-kit` and `happy-dom` were declared before
their first import, so it reported them unused (`apps/web dependencies 2 > 0`, `devDependencies 2 > 1`). Checked
2026-11-26: importing the two packages from a reachable file, and a test with the `// @vitest-environment happy-dom`
pragma, clear all three; the chunk A commit kept the cap and the gate untouched rather than raising it. D's first import
cleared it, and F took the `apps/web types` cap down one (9 → 8) after the shell's Model type went away. G and H took it down once more
(7 → 6), and the two old bodies' nested ternaries left the lint ratchet with them (`notrecode(no-deeply-nested-ternary)` 22 → 21, `antislop(no-known-value-widening)` 142 → 141).
Config and the plugin manager took two more down as their bodies left: `notrecode(no-deeply-nested-ternary)` 21 → 20 and
`antislop(no-conditional-empty-object-spread)` 512 → 508; removing the Foldkit `setting-fields.ts` left `apps/web files` at 0.
The Backlog island took `antislop(no-conditional-empty-object-spread)` 508 → 506, `antislop(no-unknown-parameters)` 173 → 172
and `notrecode(no-deeply-nested-ternary)` 20 → 19 with its Foldkit body, and one export (`apps/web exports` 20 → 19) with the
typed scene test it replaced.

Done criteria for the chunk batch (lead): `pnpm exec vitest run
apps/web/test/{bundle-budget,styles,island,usage.effect,empty-states.scene}.test.ts` all pass;
`usage-settings.system.test.ts` and `redesign.system.test.ts` pass at 1280×800 and 390×844 (no control < 44 px, no
sideways pan); `node apps/web/src/bundle-size.ts` entry ≤ 65 000, initial ≤ 320 000 B gz and no `@effect/ui` module in an
initial chunk; `pnpm run typecheck`, `pnpm run lint`, `node --run fmt:check`.

## 5. Approved changes (user, 2026-11-26)

1. `AGENTS.md` architecture rule 9 now says the web UI is Effect UI (islands during the migration), reusing
   `@effect/ui-kit` before framework code, YumCSS as before.
2. The dependency is the non-npm Effect UI snapshot pinned to commit `4d6d7ec` through pkg.pr.new; each upgrade is its own
   commit; vendoring the MIT tarballs is the documented fallback if the host disappears.
3. Tags: Foldkit → Effect UI `DECIDED` in this plan and in [09-decisions.md](09-decisions.md),
   [16-stack-review.md](16-stack-review.md), [02-kernel-plugins.md](02-kernel-plugins.md); the TUI keeps our renderer
   (`DECIDED`), OpenTUI is `REJECTED` for good, and Effect UI components on our own `Canvas` renderer are `CANDIDATE`
   behind the three gates in §6.

## 6. Open, for later

1. Spike done (2026-11-26, scratch plan `.tmp/plans/tui-renderer.md`, unversioned; a ~220-line prototype `Host` with
   no OpenTUI import, Node 24, no FFI): an Effect UI `Host` over our `Canvas`/`Paint` renders the same component source
   with frames identical to ours, at +17 % first-frame instructions (0.48 G against 0.41 G, median 45 ms against 26 ms)
   and +28 % per update (43.6–44.2 G against 34.1 G, peak 250–303 MB against 70 MB — unwindowed: the prototype builds
   200 keyed vnodes per update where our loop draws 37 rows). Ours stays `DECIDED`; OpenTUI is `REJECTED` for good
   (Node ≥ 26.4 `--experimental-ffi` or Bun, 0.96 G / 50 MB / median 199 ms first frame, no Tab traversal or escape
   contract). The `CANDIDATE` starts only when all three gates hold: (a) the web strangler reaches phase 3, so one
   component model across web and TUI pays off; (b) Effect UI is on npm or its API held for 4 weeks; (c) a windowed
   sidebar measures ≤ +15 % instructions per update and ≤ 2× our peak memory (today +28 % and 3.6× with the unwindowed
   caveat). Expected cost when the gate opens: host to parity ~1.2–1.8 k lines, then `apps/tui` (3.5 k lines) screen by
   screen behind a flag; the CLI startup budget is re-measured with the real `notre tui` bundle first.
2. Phase 2's plugin Module API shape (what the page hands an Effect UI module): decided and built in
   the retired effect-ui-module-v2 plan — the namespaces and the hosting supplied by the page; the
   module answers `{ component, events }` (docs/guide/plugin-author.md §4b).

Rows (2026-11-26 sweep; sources `.tmp/plans/effect-ui.md` and `.tmp/plans/tui-renderer.md`):

| Item                                                                   | Status    | Why                                                                                                | Source          | Date       |
| ---------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------- | --------------- | ---------- |
| Effect UI `Host` over our `Canvas`/`Paint` (the three gates in item 1) | CANDIDATE | +17 % first-frame instructions and +28 % per update today (3.6× peak memory); ours stays `DECIDED` | tui-renderer.md | 2026-11-26 |

## 7. Traps found while planning

1. `node apps/tui/bench/startup.ts N --bundle` fails on main: rolldown cannot load `@number0/iroh-darwin-arm64`'s `.node`
   (UNLOADABLE_DEPENDENCY). Pre-existing, not this plan's; source mode works.
2. Effect UI root components have no outward event channel: events reach a parent only through `onEmit`, hence the
   `Island` host component and a Command service in chunk C.
3. `HtmlLocator` has `role`, not `text`: text queries are `Locator.text` from `@effect/ui/testing`.
4. Foldkit Plus Button recipes are `NamedStyle` objects whose CSS the Foldkit theme injects at runtime; inside an island
   `ButtonStyles.x.pieces.button?.classes` works only while that stylesheet is in the page — use chunk B's classes.
5. Component props are fixed at mount for a root (`BrowserHost.mount(component, props, el)`); changing props means a
   remount, so islands read their data through operations instead of shell props.
6. OpenTUI text wraps by default (`wrapMode: 'none'` + `truncate: true` for one-line rows).
7. `sed -i` on this machine is GNU sed (no `''` argument).
8. `@effect/ui`'s `sideEffects` is `[]`, so a bare `import '@effect/ui/html'` is dropped by rolldown: to prove the budget
   assertion red, import an export and use it.
9. An island's props are fixed at mount, so anything the shell decides after the island mounted (the Plugins panel's empty
   list asking the plugin manager to open its install form) reaches it as the Mount's args, with the host element keyed on
   the value: the key is what makes the request land (`effect-ui/island.ts`, `args`; `plugin-manager-body.ts`).
10. `@effect/ui/html` has no SVG tags: an island cannot draw the shell's `icon()`, so the plugin manager's Install and Back
    controls keep their text labels only.
11. An island that draws a page-covering panel must draw nothing until its first read answers: the Backlog's host stayed in
    the layout while `backlog.list` was pending, and its empty board (a fixed layer, `[hidden]` and all) took the clicks of
    the first-run card on the same page. The answer that held was `hidden` on the Foldkit host element itself, which the
    style sheet cannot overrule, plus no board at all until the read lands.
12. A Foldkit `Mount` does not re-execute when the parent draws the same element again: the card's placement Mount ran
    once per key, and the shell's own re-render put `#onboarding` back in the page. Keying the host on the shell's report
    (`placed`) is what puts the placed element back, and it is also why a fold click cannot lose it.
13. An island cannot be handed a value the shell changes later: a root's props are fixed at mount, and a new mount throws
    away its rows, scroll and search. Facts that keep changing go through a channel instead
    (`effect-ui/shell-channel.ts`: a `SubscriptionRef` the shell publishes into once per draw, `current()` for `init`),
    which is what the thread list uses for the thread the shell shows and the threads other panels hold open.
14. The island host has to pass the box on: the thread list's root carries `flex: 1`, so `#thread-list-island` needed
    `display: flex; flex: 1; min-height: 0` itself, or the list drew its rows' height (a 200 px strip in a 700 px panel).
15. The toast's `rise` entry moves its box 8 px sideways, and a bounding-box assertion run in that window reads the
    animation, not the layout (394 px on a 390 px phone, on `main` too). Wait for `getAnimations()` to finish before
    measuring.
