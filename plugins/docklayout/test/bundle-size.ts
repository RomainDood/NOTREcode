import { css } from '@notrecode/design'
import { Effect } from 'effect'
import { build } from 'vite'
import { yumcssExtractVite } from 'yumcss/vite'

/** Calls that only build a value, so unused schemas drop out of a chunk (the same list as apps/web's build). */
const pureCalls = [
  'Schema.Struct',
  'Schema.TaggedStruct',
  'Schema.TaggedError',
  'Schema.Union',
  'Schema.Literal',
  'Schema.Literals',
  'Schema.Array',
  'Schema.NonEmptyArray',
  'Schema.Record',
  'Schema.NullOr',
  'Schema.optionalKey',
  'Schema.Json',
  'Schema.Unknown',
  'Schema.fromJsonString',
  'Schema.suspend',
  'defineOperation',
]

/**
 * What the layout adds to a page, gzip: what the shell's entry carries (the registry, the store, the layout part and its
 * view) and the lazy chunks fetched on first use (the key map, the DOM reads, the preset calls). Dependencies are
 * external, as they are in the shell's `vendor` chunk; a build entry imports exactly what a shell imports at boot.
 *
 * History: on Foldkit the eager declaration was 4 860 B gz and the lazy body 17 106 B gz (2026-11-27), 21 966 B gz
 * together. The Effect UI layout draws on the first frame, so the body is no longer split from the declaration:
 * measured 2026-11-29 with `node plugins/docklayout/test/print-bundle-size.ts` (this Mac, Node 24.11), eager 20 352 B
 * gz; the budget is that plus ~2 %. Until 2026-11-30 `@effect/ui` missed the external pattern and the chunk imported it
 * by its absolute pnpm path, so the number grew with the checkout path (20 803 B gz on wsl-box, 20 818 on this Mac); with the
 * bare specifier it is 20 677 B gz on wsl-box (Node 24.11).
 *
 * 2026-12-02: the resize subscription has to read the phone breakpoint when the event fires instead of a captured
 * Model (b77073f3c), which costs 4 B gz: measured 20 798 B before it and 20 804 B after with the script above on this Mac
 * and wsl-box. A `phoneNow()` helper that shares the query with the media subscription measured 20 821 B, so the inline read
 * is the trim; the budget is the measurement plus ~0.2 %.
 *
 * 2026-12-03: slot `replace` claims (d8c4c8db55) settle on the first frame, so they cannot load lazily: 20 780 B before
 * it, 21 324 B after (+544 B, `resolveSlot` with its diagnostics), and ba99ef1215 added 18 B (21 342 B), measured per
 * commit with the script above on this Mac (Node 24.11). The view now draws through `orderSlot`, which settles the claims
 * without the diagnostics, so `resolveSlot` drops out of the chunk: 21 059 B. A claim settler with no diagnostics at all
 * measured 20 975 B, so the settling itself is the unavoidable ~180 B; the budget is the measurement plus ~0.2 %.
 *
 * 2026-12-03: an icon left of every group and sidebar menu entry, as DSH's pane menu draws (owner round 3): 21 059 B
 * before, 21 343 B with each icon its own nine-atom mask class, 21 285 B (+226 B) with the mask shape shared and each
 * icon keyed by its action (no lookup table), measured with the script above on this Mac (Node 24.11). The menu draws on
 * the first frame with the group header, so it cannot load lazily; the budget is the measurement plus ~0.2 %.
 *
 * 2026-12-03: a thread row dragged from the list into the dock (owner round 4): 21 284 → 21 651 B (+367 B), the external
 * drag source in the same gesture machine as tabs (its press, the drop that opens the panel, the floating title). It
 * runs on every pointer press, so it cannot load lazily; the budget is the measurement plus ~0.2 %.
 *
 * 2026-12-03: a side area's top bar (`dockTop`, DSH's sidebar head over the rail and the list): 21 651 → 21 797 B, the
 * column wrapper and the hide button moving into the bar. Drawn with the dock on the first frame.
 *
 * 2026-12-03: DSH's tab strip (owner round 4): a + after every strip and under every rail, pinned tabs first, Close
 * others / to the right, the tab menu's keys (right click, Shift+F10, the Menu key) and the host's title field: 21 797 →
 * 22 567 B. Trimmed first (one + style, close others and right as one message, a shorter pin glyph: +1 193 → +770). All
 * of it draws or answers on the first frame.
 *
 * 2026-12-03: the folded left area keeps its top bar at its open width over the stage, and the top-left group's strip
 * starts after it (owner round 6, DSH's folded head): about 22 600 → 22 844 B. Drawn with the dock on the first frame.
 *
 * 2026-12-03: an island's OpenPanel may ask for a split beside its group (DSH's "Open beside", round 6's F3): 22 932 B.
 *
 * 2026-12-03: W0, a plugin's panel declares its params, instance key and placement, a body names its own title, and the
 * registry holds contributed page commands: 22 950 → 23 152 B, all read when a panel opens or the palette lists.
 *
 * 2026-12-03: a body's OpenPanel may replace its own panel (the new tab's launcher): 23 267 B.
 *
 * 2026-12-03: a kind's count pill on its rail item, its tab and its phone switcher item (owner round 9, DSH's Inbox
 * pill): 23 267 → 23 519 B (+252 B), measured with the script above on this Mac (Node 24.11). The pill's look is one
 * prebuilt class from `@notrecode/web-plugin/count-badge`: joining an imported style object inside `css.class` defeats the
 * extractor and ships the whole preset (28 475 B). Rail items draw on the first frame, so it cannot load lazily; the
 * budget is the measurement plus ~0.2 %.
 *
 * 2026-12-04: rail folders (owner round 11, K5): 23 551 → 27 449 B (+3 898 B), measured with the script above on this
 * Mac (Node 24.11). A folder tile draws with the rail (its stacked icons, its summed count), a drop on an item's centre
 * folds on release (`placeInFolder`, the dock's folders kept tidy as tabs leave), the rail's edits apply in the update
 * (`rail-ops.ts`) and the document's folders and hidden views decode and validate with it. The folder and `+` popovers'
 * contents are a lazy chunk (`src/ui/rail-popovers.ts`, 1 832 B gz) that takes the Message constructors from the view;
 * the budget is the measurement plus ~0.2 %.
 *
 * 2026-12-04: two groups stacked in a side area (owner round 7, G1): 27 449 → 28 805 B (+1 356 B), measured with the
 * script above on this Mac (Node 24.11): the view's stacked panes, their splitter and the second rail list (+650 B),
 * the operations and the document's `stack` (+550 B), the splitter's gesture in the update (+156 B). A stored stacked
 * dock draws on the first frame, so none of it can load lazily; the budget is the measurement plus ~0.2 %.
 *
 * 2026-12-04: Settings sections as a contribution of their own (G6): 28 860 → 28 900 B, measured 28 879 B (+19 B over the
 * budget, +74 B over 28 805) with the script above on this Mac: the registry keeps each plugin's `SettingsSection` beside
 * its body (`ui/body.ts`, `ui/sources.ts`). Registration runs when the page reads `ui.contributions`, so it cannot be lazy.
 *
 * 2026-12-04: a busy tab's spinner (`busy` input, owner round 12, r12-img3) and the failed bodies retried on reconnect
 * (`RetriedBodies`): 28 879 → 29 037 B (+158 B), measured with the script above on this Mac (Node 24.11). The tab draws on
 * the first frame and the retry answers the shell's first reconnect, so neither can load lazily; the budget is the
 * measurement plus ~0.2 %.
 */
/*
 * 2026-12-04: the rail polish (owner round 12, M5): a rail icon's × (Hide from rail), the ⌘/Ctrl-drag copy in the drop
 * (`placed`, the gesture's `copy`, `ChangedDragCopy`, the copy cursor and the ghost's +), the rail popovers' outside-press
 * subscription and a sidebar group's new tab opening the rail list: 29 037 → 29 909 B (+872 B), measured with the script
 * above on this Mac (Node 24.11). The × draws on the first frame and the drop runs in the first drag, so they cannot load
 * lazily; the copy-key reading lives in the lazy `dom.ts`, the outside-press test and the phone sheet's rail sections in
 * the lazy `rail-popovers.ts` (that move took it from 30 011). The budget is the measurement plus ~0.1 %.
 */
/*
 * 2026-12-04: Linux measures this chunk higher than this Mac, and CircleCI's unit job runs on Linux: build-box (Node 24.21)
 * measured 29 988 B for 7e790d648 (this Mac 29 940), so the 29 950 set from this Mac failed there. The budget is the Linux
 * measurement plus ~0.2 %.
 */
/*
 * 2026-12-04: the phone switcher's compact tabs (dogfood 2026-12-04 #12): a tab not shown draws its icon only and keeps
 * its name as its label, only the shown one has its ×, and the shown one's name gives way to an ellipsis instead of the
 * strip cutting a tab at its edge: 29 943 → 30 012 B (+69 B) on this Mac (Node 24, bundle-budget test), so about 30 060 B
 * on Linux by the +48 B the entry above measured there. The switcher is the phone's first frame, so it cannot load
 * lazily. The budget is the Linux estimate plus ~0.3 %.
 */
/*
 * 2026-12-04: R13-L, the root draws empty until the saved layout answers, so a refresh never paints the default
 * arrangement and swaps it for the restored one: one line in the view, 30 155 B on this Mac (bundle-budget test), about
 * 30 203 B on Linux by the +48 B above. The view is the first frame, so it cannot load lazily; a bare `section` was tried
 * first (no class, no attribute). The budget is the Linux estimate plus ~0.15 %.
 */
/*
 * 2026-12-04: a crowded phone switcher shows whole tabs only (R13-N item 3): the strip wraps a tab that does not fit
 * out of view, is drawn from the shown panel round (CSS order, so the document and the focus never move) and leaves one
 * icon tab of room: 30 155 → 30 206 B (+51 B) on top of R13-L on this Mac (Node 24, bundle-budget test), so about
 * 30 254 B on Linux by the +48 B measured there. The switcher is the phone's first frame, so it cannot load lazily; tried first, a reordered
 * list measured about the same and moved the focused node on a close. The budget is the Linux estimate plus ~0.15 %.
 */
/*
 * Raised 30 300 → 30 500 on 2026-12-04 (PP1, drag from anywhere), measured with
 * `node plugins/docklayout/test/print-bundle-size.ts`: eager 30 355 B. The new eager bytes are the two press sources
 * (a header grip and a tile marked `data-grip`), which must answer the first pointerdown; the drop-target reading and
 * the key map stay lazy (`dom.ts`, `keys.ts`, `preset-calls.ts`).
 */
/*
 * Lowered 30 500 → 30 480 on 2026-12-04 for the web polish batch (PP12, PP5, PP3, PP7, PP8a), measured with
 * `node plugins/docklayout/test/print-bundle-size.ts` on this Mac: main 30 357 B, PP12 through PP7 30 357, PP8a's plugin
 * view page seams 30 378 (+21).
 */
/*
 * Raised 30 480 → 30 540 on 2026-12-04 for the pointer press that ends on a buttonless move or a click (a Settings row's
 * click no longer leaves a press open): 30 378 → 30 443 B on this Mac. The listeners are the gesture's own, which run
 * while a press is pending, so they cannot load later.
 */
/*
 * Raised 30 540 → 30 640 on 2026-12-05 for the combined web-UX stack (r18-a, popover kit, secret picker, agent presets,
 * Plugins page): measured 30 539 B on this Mac at the stack tip, 1 B under, and the Linux lander reads ~50 B more. No new
 * module entered the eager chunk.
 */
/*
 * Raised 30 540 → 31 400 on 2026-12-05 for the bottom dock (the terminal's area): 30 492 → 31 349 B on this Mac. The
 * growth is the layout ops and schema every restored layout runs (Bottom target, toggle, resize, validity) and the
 * strip, edge and toggle the stage draws at boot whenever a saved layout has a bottom group; none of it can load later
 * without the first paint jumping.
 */
/*
 * Raised 30 540 → 30 640 on 2026-12-05 (owner round 21, items 3 and 8): the sidebar header's grip handle (the shared
 * `@notrecode/web-plugin/grip` glyph and grab cursor, split out of the icon set so the layout does not take every icon)
 * and the rail that tints as a drop target with a rail-wide drop column on an empty side: 30 492 → 30 579 B on this Mac
 * (`node plugins/docklayout/test/print-bundle-size.ts`), about 30 627 B on Linux by the +48 B above. Both draw in the
 * first frame or answer the first drag, so they cannot load lazily; a shorter grip SVG and dropping a dock-only class
 * were tried first.
 */
/*
 * 31 400 → 31 270 on 2026-12-05 for the combined r20 line (the bottom dock, the rail drop zones and grip, and the rail's
 * popovers on the kit's Popover, measured apart above): 31 171 B on this Mac at the line's tip
 * (`node plugins/docklayout/test/print-bundle-size.ts`), ~100 B above for the Linux lander.
 */
/*
 * Raised 30 640 → 30 740 on 2026-12-05 for the preview panel (owner r21 item 9): a body keeps its own params
 * (`IslandEvents.ParamsChanged`) and a kind that `retargets` merges an opener's params and counts the reopen. Measured
 * with `node plugins/docklayout/test/print-bundle-size.ts` and the bundle-budget test on this Mac: main 30 539 B, this
 * change 30 674 B (+135 B; +240 B before the title and params events shared one decode and the open path one branch).
 * Both run on every open and every body event, so they cannot load lazily. The budget is the Linux estimate (+~50 B)
 * plus ~0.05 %.
 */
/*
 * 31 270 → 31 460 on 2026-12-05 for the combined r20–r21 PoC line (the preview panel's own params and kind retarget,
 * measured apart above, on the r20 line's layout): 31 363 B on this Mac at the line's tip
 * (`node plugins/docklayout/test/print-bundle-size.ts`), ~100 B above for the Linux lander.
 */
/*
 * 31 460 → 31 590 on 2026-12-05 for slot items' `when` (`slotWhenHolds` from `@notrecode/runtime-contracts/slot-when`):
 * a slot leaves out an item whose `when` does not hold before its body loads, so the check runs on every slot render
 * and cannot load lazily. Measured at main cf65a58c: 31 430 B on this Mac, 31 489 B on Linux (build-box, the larger);
 * the budget is the Linux number plus ~100 B.
 */
/*
 * 31 590 → 31 760 on 2026-12-05 for panel names (owner round 28 #4): the registry's `rename` and `declaredTitle`,
 * which every kind read goes through, and the sidebar header drawing the host's title field. Both run on the first
 * render, so neither can load lazily. Measured on this Mac at the line's tip: 31 636 B (the last line measured Linux
 * ~59 B above this Mac); the budget is that estimate plus ~65 B.
 */
/*
 * 31 760 → 31 740 on 2026-12-05: owner round 28's five lines stacked measure 31 583 B on this Mac at the line's tip;
 * Linux (build-box) reads ~59 B above this Mac, so the budget is that estimate plus ~100 B.
 */
/*
 * 31 740 → 32 120 on 2026-12-05 for panel header actions (owner round 29 #1, a demo awaiting approval): the strip, the
 * sidebar bar and the phone row draw a kind's declared actions and fold the rest into their ⋯, on the first render, so
 * none of it can load lazily. Measured on this Mac: 31 606 B before, 31 976 B after (+370 B); the budget is that plus
 * Linux's ~59 B and ~85 B.
 */
/*
 * 32 120 → 32 300 on 2026-12-05 for the title-row layout of panel header actions (owner round 29, the mix of both
 * layouts): the cluster on the view's own title row in the main area and on a phone, picked by where the panel sits,
 * drawn on the first render. The phone row's copy it replaces is gone. Measured on this Mac with
 * `node plugins/docklayout/test/print-bundle-size.ts`: 32 036 → 32 235 B gz (+199); the budget is that plus ~65 B.
 */
/*
 * 32 300 → 33 990 on 2026-12-05 for owner round 31's rail line, measured per revision on this Mac with
 * `node plugins/docklayout/test/print-bundle-size.ts` from 32 235 B: the folder's mixed badge +208, the rail leaving out
 * a view that cannot open +43, the reorder inside an open folder +235, the folder's picked icon +187 and the rail's top
 * and foot sections +984 (33 887 B at the tip). Each draws on the first render or runs in the synchronous update (a
 * drop, a rail edit), so none loads lazily; the budget is the tip plus Linux's ~59 B and ~45 B.
 */
/*
 * 31 740 → 31 890 on 2026-12-05: the hooks/MCP/marketplace line and round 29's lines stacked measure 31 728 B on this Mac
 * against main@origin xpokwstu's 31 658 (the phone tab switcher's long-press menu and the calmer tips' rail attribute run
 * on the first render). Linux (build-box) reads ~59 B above this Mac, so the budget is that estimate plus ~100 B.
 */
/*
 * 33 990 → 34 080 on 2026-12-05 for the integrated stack on top of round 31's rail line:
 * `node plugins/docklayout/test/print-bundle-size.ts` measures 33 949 B on this Mac. The phone tab menu bindings and
 * panel header actions draw on the first frame; their menu contents remain lazy. ~100 B over the lander's estimate
 * (this Mac + ~30 B).
 */
/*
 * 34 080 → 34 330 on 2026-12-05 for panel views kept alive across moves (`h.keepAlive` with an 8-view LRU in the
 * view): `node plugins/docklayout/test/print-bundle-size.ts` measures 34 199 B on this Mac against 33 950 on its parent.
 * Trimmed from 34 308 by keeping one key list instead of side maps; it runs on the first draw of a panel body, so it
 * cannot load later. ~100 B over the lander's estimate (this Mac + ~30 B).
 */
/*
 * 34 330 → 34 460 on 2026-12-05 for Open another in a tab (owner round 32): the `openCopy` group action in the synchronous
 * update and its entry in the group and sidebar ⋯ menus, which the layout draws itself. `node
 * plugins/docklayout/test/print-bundle-size.ts` measures 34 206 B on its parent and 34 367 B after (+161; trimmed from
 * +241 by sharing the menu entry and the drop's copy rule, and reusing the strip's `+` glyph). ~95 B over this Mac for Linux.
 */
/*
 * 34 460 → 34 570 on 2026-12-06 for owner round 33 #1 (closing the view a sidebar shows shows nothing in its place):
 * `Layouts.closePanel` folds the dock or merges the stacked half, in the synchronous update every channel runs, so it
 * cannot load later. `node plugins/docklayout/test/print-bundle-size.ts` measures 34 370 B on its parent and 34 471 B
 * after (+101, trimmed from +177 by reusing `activatePanel`); ~100 B over this Mac for Linux.
 */
/*
 * 34 570 → 34 660 on 2026-12-06 for owner round 33 #3 (a layout menu placed in the window: flip, shift, scroll): the
 * `PlaceMenu` mount every layout menu carries and its hiding rule; the placement itself is in the lazy `dom.ts`.
 * `node plugins/docklayout/test/print-bundle-size.ts` measures 34 470 B on its parent and 34 552 B after (+82); ~100 B
 * over this Mac for Linux.
 */
/*
 * 34 660 → 34 730 on 2026-12-06 for owner round 33 #4 (a status chip goes to the open panel it asks for): one branch in
 * the synchronous update. `node plugins/docklayout/test/print-bundle-size.ts` measures 34 552 B on its parent and
 * 34 626 B after (+74); ~100 B over this Mac for Linux.
 */
/*
 * 34 730 → 34 800 on 2026-12-06 for owner round 33 #10 (menus name their keys, Linear's): the menu entry's printing rule
 * and the mount loading the key table with the DOM reads; the labels come from the lazy `keys.ts`. `node
 * plugins/docklayout/test/print-bundle-size.ts` measures 34 626 B on its parent and 34 696 B after (+70); ~100 B over
 * this Mac for Linux.
 */
/*
 * 34 800 → 35 050 on 2026-12-06 for owner round 33 #19 (named layouts switched quickly): the shown layout's name in the
 * Model (applied, saved, reset), the save field starting on it, Ctrl+Alt+1…9 in the key listener and the switch by
 * place in `ApplyPreset`, all in the synchronous update or the first frame; the key table and its menu labels stay in
 * the lazy `keys.ts`. `node plugins/docklayout/test/print-bundle-size.ts` measures 34 703 B on its parent and 34 944 B
 * after (+241); ~100 B over this Mac for Linux.
 */
/*
 * 35 050 → 35 160 on 2026-12-06 rebasing round 33's dock line onto main@origin eb4637dc5 (the panels line's sidebar
 * header right-click menu, its Hide entry and the rail's Hidden section, in the first frame). `node
 * plugins/docklayout/test/print-bundle-size.ts` measures 35 027 B on the combined tip; ~100 B over this Mac + ~30 B for
 * the lander.
 */
/*
 * 35 160 → 37 320 on 2026-12-06 for the lead's review of round 33 (`node plugins/docklayout/test/print-bundle-size.ts`
 * on this Mac, per revision): switching layouts that keeps what you leave, with the status bar's layout chip, Revert,
 * Save as new, Rename and Delete (35 034 → 36 048); the bottom panel's Hide, Maximize, status item and alerts (→ 36 653);
 * the close question's prompts and its guard on every close (→ 37 087 once the question's dialog and its button styles
 * moved to the lazy `ui/close-prompt.ts`, which cut 700 B); the saved layouts' key labels (→ 37 214). All of it is in the synchronous
 * update or the first frame (the status bar draws at boot, every close runs the guard); ~100 B over this Mac for Linux.
 */
// 37 320 → 37 400 for additions A1–A2: the registry's menu entry and file opener maps; 37 331 B gz measured on build-box.
// 37 400 → 37 500 for a phone header's pinned items past its measured room folding into its menu (`fold.pinnedShown`,
// the hidden marker): 37 472 B gz measured on build-box.
// 38 700 → 38 800 on 2026-12-11 for the question card's waiting tab: the registry's ApprovalView map and its sources
// branch (~50 B) and the tab's still amber mark (36 B). `node plugins/docklayout/test/print-bundle-size.ts` measures
// 38 535 B on main@origin 52e03e3d and 38 621 B after (+86) on this Mac; folding the busy and waiting marks into one
// branch measured worse (38 633 B). ~100 B over this Mac for the lander.
export const layoutBudgets = { eagerGzipBytes: 39_600 } as const

const gzipBytes = (text: string) =>
  Effect.promise(() => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()).pipe(
    Effect.map(buffer => buffer.byteLength),
  )

/** The eager chunks gzipped as one text: in the shell they land in its entry chunk, compressed together. */
export const eagerGzip = (chunks: ReadonlyArray<{ readonly eager: boolean; readonly code: string }>) =>
  gzipBytes(
    chunks
      .filter(chunk => chunk.eager)
      .map(chunk => chunk.code)
      .join('\n'),
  )

export const measureLayout = Effect.fn('layout bundle measure')(function* (options: { readonly entry: string }) {
  const result = yield* Effect.promise(() =>
    build({
      configFile: false,
      logLevel: 'silent',
      // The shell's build folds every css() call into its stylesheet; without the extractor the preset would ship.
      plugins: [yumcssExtractVite(css)],
      // As the shell's build defines it outside `notre serve --hot`: the swap-time model carry is dropped.
      define: { 'import.meta.env.NOTRECODE_HOT': 'false' },
      build: {
        write: false,
        minify: true,
        lib: { entry: options.entry, formats: ['es'], fileName: 'eager' },
        rolldownOptions: {
          external: id => /^(effect|xstate|@effect\/[^/]+|yumcss)(\/|$)/.test(id) || id.includes('/node_modules/'),
          // @notrecode/design only builds values (the css instance and its preset); once every call is folded nothing reads it.
          treeshake: { manualPureFunctions: pureCalls, moduleSideEffects: id => !id.includes('/packages/design/') },
        },
      },
    }),
  )
  const outputs = Array.isArray(result) ? result : 'output' in result ? [result] : []
  const chunks = outputs.flatMap(output => output.output.flatMap(file => (file.type === 'chunk' ? [file] : [])))
  // Eager: the entry and every chunk it imports statically, as the browser fetches them before the first render.
  const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const eager = new Set<string>()
  const visit = (name: string): void => {
    if (eager.has(name)) return
    eager.add(name)
    for (const imported of byName.get(name)?.imports ?? []) visit(imported)
  }
  for (const chunk of chunks) if (chunk.isEntry) visit(chunk.fileName)
  return yield* Effect.forEach(chunks, chunk =>
    gzipBytes(chunk.code).pipe(
      Effect.map(gzip => ({
        fileName: chunk.fileName,
        eager: eager.has(chunk.fileName),
        bytes: chunk.code.length,
        gzipBytes: gzip,
        code: chunk.code,
        modules: Object.keys(chunk.modules).map(id => id.replace(/^.*\/plugins\/docklayout\//, '')),
      })),
    ),
  )
})
