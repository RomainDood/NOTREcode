# NOTREcode web: design language

The rules every view follows. Values live in [`packages/design/src/preset.ts`](../../packages/design/src/preset.ts)
(`@notrecode/design`); a value this file names and the preset disagree on is a bug in one of them. Skills that apply
these rules: `unslop` (passes, signs of slop), `emil-design-eng` and `review-animations` (motion), `mobile-native`
(phone), `break-ui` (worst-case data), `learn-taste` (adding a rule here). Provenance:
[.agents/skills/adopt-from-reference/references/ui-skills.md](../../.agents/skills/adopt-from-reference/references/ui-skills.md).

Provenance of the page, pane and state rules: [dshfiles PR 271](https://github.com/astahmer/dshfiles/pull/271) (pinned
head `5a2e93e31d7c`), adapted to the tokens here. The values are DSH's own (owner, round 4): the default theme paints
dshfiles' neutral tones, indigo accent, status trios, elevation and density text sizes
(`plugins/@dshfiles/ui-styles/src/theme.generated.css`, `plugins/@dshfiles/plugin-ui/src/styles.css`), and Settings
keeps its geometry (see "Panels").

## Direction

1. **Product.** A harness where a developer runs, steers, approves and reviews coding agents, thread by thread.
2. **Character.** Exact, calm, mechanical. The agent's work is loud; the chrome is quiet.
3. **World.** A layout at night: instrument readouts, a ledger of runs, keycaps.
4. **Moments.** The timeline's code, diffs and tool rows (what the agent actually did), and the approval card (the one
   place the user must act). These get the craft: monospace, line numbers, status in color. Nothing else does.
5. **Signature.** Keycaps. Every shortcut is shown as a small `Kbd` cap (⌘K, Enter, Esc), and run state is a single
   status dot that only moves while the run is live.

## Principles

1. **Quiet chrome, rich content.** Surfaces, borders and text come from one neutral tone ramp; color means something
   (accent = selection/focus/primary-next, green = done, amber = waiting on you, red = failed).
2. **One accent, used rarely.** Indigo marks focus, the selected row, links, unread counts and switches. Primary
   buttons are the inverse fill (near-black on light, off-white on dark), not the accent.
3. **Hierarchy from size and color, not weight.** 400 and 500; 600 only for a view title.
4. **Sentence case.** No uppercase tracked labels, no trailing periods on labels and buttons, no exclamation marks.
5. **Every state exists.** Hover, focus-visible, active, disabled, loading, empty, error. Errors say how to recover.
6. **Keyboard first, phone always.** Every action reachable by keyboard with a visible ring; every target 44 px on a
   phone.
7. **No motion on keyboard actions.** The palette, picker and menus open instantly; only pointer-opened sheets and
   the drawer move.
8. **Four jobs for colour, and accent is none of them.** Attention (how urgent), result (how it ended), identity
   (whose it is), data (what the numbers are). Accent marks focus, selection and "primary next" only, so it never reports
   an outcome; warning marks attention, never selection: a warning-colored selected row says two contradicting things
   at once. "Jobs for colour" below is the whole assignment.
9. **A state is a glyph and a label, colour only reinforces it.** Every run state and every alert carries a shape and
   a word: check = done, cross = failed, diamond = waiting on you, dot = unseen result, ring = working. A row whose
   only cue is a tint fails a colour-blind reader and a greyscale screenshot; a status word is never truncated to a
   bare dot when a label fits.
10. **One title, one action.** A view draws its name once: a panel does not restate its tab, a card does not restate
    the page, and a section does not restate the view (the `h1` stays for screen readers either way). A surface has at
    most one primary action; its destructive action comes last and separated by a divider, never beside Send. The same
    holds for every fact: a step, a count, a folder or a search field appears once per surface. Showing a fact twice was
    the visual councils' most frequent fix (the plan step and "2 to land" twice, Workspace repeating Folder, two search
    fields on one phone page).
11. **Unknown is not empty.** Four states, four sentences: not read yet, reading, read-and-nothing, failed. A blank
    box means nothing and no one can tell which of the four it was. The mapping is in "Components" and every one of
    the four offers one recovery. Stale is not failed: a read the server refuses for this person, or one that is only
    old, keeps the last value it had marked as stale (or hides the row), never a red error line, unless the person can
    act on it. The layout has the same rule: no box, column or popover row drawn empty and no label without its value;
    fill it or do not draw it (an empty Context column and Token usage labels with no values each scored as broken).
12. **One line per row, the rest folds.** Row meta never wraps: it ends in an ellipsis with the full value in the tip;
    controls end on the row's right edge; descriptions stop at 72ch; a decided, resolved or applied item folds to one
    line with a way back to it.
13. **One grid per view.** Cards of one list share one geometry; an item with no picture is a compact icon card, not an
    empty frame (mixed card shapes scored lowest however they were drawn).
14. **The action names its result.** "Send 2", "to" before a destination picker, "Reverted <key> to <value>", Restore
    rather than a bare Revert or Undo.
15. **One container level** (owner, 2026-12-11: "so many cards in cards"). A view draws at most one bordered or
    filled surface around a piece of content; what sits inside it is grouped by space and hairlines, never by another
    box. Options are rows, not tiles; a field inside a surface draws the surface's own hairline and darkens only while it
    has the caret (the Ask card); a list is rows
    between hairlines with no frame around them; sections are a heading and space. Linear's issue view, Zed's panels
    and DSH's jj panel are the reference: count the boxes around any word, and the answer is one or zero.

## Type

Interface family Geist, mono Geist Mono for code, ids and counts: DSH's pair, self-hosted (`src/web/fonts`, 29 + 23 KB
latin variable woff2, Geist preloaded, `font-display: optional` so the text never reflows; council 2026-12-06). Other scripts fall back to
the system face. Form controls inherit the page's face (preset globals), never the browser's 13.33 px system font.

| Token (`--notre-text-*`) | Size | Use                                              |
| ------------------------ | ---- | ------------------------------------------------ |
| `3xs`                    | 11   | tiny meta in dense rows (never body)             |
| `2xs`, `xs`              | 12   | meta, counts, kbd, badges                        |
| `sm`                     | 13   | secondary text, tool rows, settings descriptions |
| `md`                     | 13   | controls, sidebar rows, card titles (DSH's UI)   |
| `base`                   | 14   | chat prose, body (DSH's prose)                   |
| `lg`                     | 18   | view titles in sheets                            |
| `xl`                     | 22   | empty-state and onboarding titles                |

Line heights `none 1`, `snug 1.35` (titles), `tight 1.5` (rows), `code 1.55`, `base 1.6` (prose). Tracking
`normal` everywhere under 16 px; `display -0.02em` only from 22 px. Numbers that change use `tabular-nums`.

A chat reply follows DSH's prose, measured from its stylesheets: bold at 600, not the browser's 700; headings 24 px
above and 8 px below so they group with what follows; lists indented 1.25 em with 4 px between items and muted
markers; inline code 0.9 em with 4 px of side padding, no border, and `box-decoration-break: clone` across a line end;
links in the accent at 500, no underline, a dotted one on hover. A phone reads prose at no less than 15 px.

## Spacing and density

A 4 px grid: tokens are 8 px steps with quarter steps (`0.5` = 4, `1` = 8, `1.5` = 12, `2` = 16, `2.5` = 20, `3` =
24, `4` = 32, `5` = 40, `6` = 48). Same thing, same size: one row height per list, one padding per card row.

| Density | Row | Padding | Where                                        |
| ------- | --- | ------- | -------------------------------------------- |
| Compact | 32  | 8 / 12  | sidebar rows, tool rows, menus               |
| Default | 36  | 12 / 16 | settings rows, palette rows                  |
| Touch   | 44  | 12 / 16 | every control on a phone (`phone` condition) |

Groups: 2–8 inside a group, 12–24 between groups, 32–48 between sections. Sidebar 264 wide; timeline column 768 max.

Measures: a page insets its content 24 px (12 px in the narrow case below), an 880 px list lane, and a 1200 px cap for
data (tables, diffs, a readout grid) that would otherwise stretch a number a screen away from its label. Prose keeps
its 65ch measure. A page wider than its lane centers the lane, it does not grow the rows.

"Narrow" is the pane's width, never the window's: a 360 px dock pane on a 1280 px desktop takes the 12 px inset, the
phone's density table row and the plain-word status, because that is the box it draws in. A layout that reads
`window.innerWidth` (or a `phone`/`wide` condition) to decide an inset is measuring the wrong box. Every pane body is an
inline-size container, so a view answers `paneTight` (< 22rem), `paneNarrow` (< 28rem) and `paneCompact` (< 42rem) for the box it is drawn in;
`test/dock-fit.system.test.ts` opens every launcher view in the left and right sidebars, a stacked half and the centre
and fails on a row past the pane's edge, a sentence wrapped into a column under 120 px or a squeezed field.

Sample: a dock with the thread list in a 360 px pane and the timeline in the rest. On the viewport rule the list would
take the desktop inset, the 880 px lane and 14 px rows, so every row's status word would truncate to a dot and its menu
would overlap the title. On the pane rule it reads as the phone does: 12 px inset, the Touch row, one overflow.

## Color

Semantic tokens only (`--notre-color-*`). Light is the base; dark follows `prefers-color-scheme` until the user picks a
scheme (`data-scheme` on `<html>`), and a built-in theme (`data-theme`: `warm`, `contrast`) repaints the same tokens in
both schemes. The table is the default theme (DSH's tones, `--dshx-tone-N` as sRGB); the others are in "Themes".

| Token                                                                                     | Light                                 | Dark                                  | Use                                              |
| ----------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------- | ------------------------------------------------ |
| `bg`                                                                                      | #fefcfa                               | #15120f                               | page                                             |
| `bg-sidebar`                                                                              | #f4f2f0                               | #1e1b19                               | sidebar (DSH's nav tone)                         |
| `bg-raised`                                                                               | #fefcfa                               | #23201d                               | cards, popovers, dialog                          |
| `bg-muted`                                                                                | #ebe9e7                               | #292623                               | inputs, chips, user bubble                       |
| `bg-code`                                                                                 | #f4f2f0                               | #1b1815                               | code and diff blocks                             |
| `bg-hover` / `bg-active`                                                                  | ink 6 / 8 %                           | ink 7 / 10 %                          | row hover / pressed or selected                  |
| `bg-inverse` / `fg-inverse`                                                               | #312d29 / #fefcfa                     | #dad7d3 / #15120f                     | primary button                                   |
| `border` / `border-strong`                                                                | #dedcda / #d6d4d2                     | #2f2c29 / #393633                     | hairlines / control outlines                     |
| `fg` / `fg-muted` / `fg-subtle`                                                           | #1b1a19 / #646362 / #6a6967           | #eae7e4 / #a7a4a1 / #94928f           | three text roles                                 |
| `accent` (+`-fg`, `-subtle`, `-ink`)                                                      | #3b5bd4                               | #839ffc                               | focus, selection, unread, links                  |
| `success` / `warning` / `danger` (+`-subtle`, `-ink`)                                     | #00792f / #805400 / #a83634           | #65c67d / #dca331 / #fa8880           | status                                           |
| `info` (+`-subtle`, `-ink`)                                                               | #0a6a82                               | #5cc4dc                               | a note, a hint: neither selection nor an outcome |
| `kind-thread` / `kind-message` / `kind-backlog` / `kind-file`                             | #006384 / #664787 / #834510 / #5c5c00 | #7acae9 / #cbafed / #ebaf86 / #c1c37e | a palette row's glyph, one per object kind       |
| `kind-thread-subtle` / `kind-message-subtle` / `kind-backlog-subtle` / `kind-file-subtle` | #c2dfeb / #ded4ec / #ecd4c4 / #dadcc1 | #143643 / #372c44 / #432b1b / #333417 | the plate under that glyph                       |
| `focus`                                                                                   | accent                                | accent                                | focus ring                                       |

In light a card or popover is the page's own tone, as in DSH: its hairline and elevation separate it. In dark DSH lifts
the popover to tone 2, and `bg-muted` takes tone 3 so a chip inside a popover still shows.

Every text role reaches 4.5:1 on every surface it sits on (`fg-subtle` on `bg-muted` is the floor, 4.5 light / 4.9
dark). Proof: `packages/design/test/preset.test.ts` checks every text role on its surfaces, the focus ring at 3:1 and
that this table matches the preset; `test/redesign.system.test.ts` reads every visible text element's computed color
against its painted background, in both schemes.

### Jobs for colour

Four jobs, one owner each. Accent is not a fifth job: it belongs to focus, selection and "primary next", so it never
reports an outcome and never marks attention.

| Job       | Shown by                                                                                                                                                                           | Never                                                   |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| attention | `warning` glyph + word for a run parked on you, a degraded resource, a stale read                                                                                                  | accent, or a tint alone                                 |
| result    | `success` for done, `danger` for failed, `fg-subtle` for cancelled                                                                                                                 | a status the run has not reached yet                    |
| identity  | the plate of a palette row's glyph, one hue per object kind (`kind-thread`, `kind-message`, `kind-backlog`, `kind-file`); a thread's own mark where a view shows one (its initial) | the status color of an unrelated run, an `agent-*` slot |
| data      | `fg` / `fg-muted` figures in mono with `tabular-nums`; `bg-code` for a diff                                                                                                        | `success` / `danger` for a number that is not a result  |

`warning` is attention, not selection: a selected row is a wash and an accent edge, never amber, and "needs you" is the
diamond beside it. `success` / `danger` are outcomes and appear where something ended (a run, a step, a check), not on
a control the user is about to press.

### Themes

| Theme      | Neutrals                                 | Accent            | For                                                     |
| ---------- | ---------------------------------------- | ----------------- | ------------------------------------------------------- |
| `default`  | DSH's tones (the table above)            | indigo            | everyone                                                |
| `warm`     | stone (light) / umber (dark), same steps | clay (terracotta) | long sessions on a warmer screen (dshfiles' paper look) |
| `contrast` | pure white / black, borders at full ink  | deep cobalt       | low vision, bright rooms: text reaches 7:1, not 4.5:1   |

Status colors stay the default's (inks deepened in `contrast`). Every theme passes the same contrast checks
(`packages/design/test/preset.test.ts` loops over every theme and scheme), and `test/theme-tokens.test.ts` keeps raw
color literals out of the web app.

## Radius and elevation

Radii, a flat scale (owner, 2026-12-11: "that border radius really looks cheap; get rid of it everywhere"; round 11
had already cut DSH's 12 px): `xs 2` (kbd, badges), `sm 3` (rows, chips), `md 4` (buttons, inputs, every control),
`lg 6` (popovers, menus), `xl 6` (dialog, sheet, composer): nothing is rounder than 6, and a section, a list or a
settings group has no corner because it has no frame (principle 15). `full` is for dots, count badges and toggles only,
never a chip or a button. Nested radius = outer − padding, never below 2.

Elevation, DSH's steps: `raised` (s1: composer, raised cards), `popover` (s2: menus, picker), `palette` (s3: palette,
dialog), `control` (none: a bordered control at rest has no shadow). On dark each step adds DSH's 1 px top highlight.

## Motion

| Token                       | Value                           | Use                                     |
| --------------------------- | ------------------------------- | --------------------------------------- |
| `--notre-duration-fast`     | 120 ms                          | hover, press, toggles                   |
| `--notre-duration-base`     | 160 ms                          | popovers, tooltips, menu from a pointer |
| `--notre-duration-moderate` | 200 ms                          | tab indicator, chevrons                 |
| `--notre-duration-slow`     | 280 ms                          | drawer, sheets                          |
| `--notre-duration-shimmer`  | 2000 ms                         | the working text sweep                  |
| `--notre-ease-out`          | cubic-bezier(0.23, 1, 0.32, 1)  | everything entering                     |
| `--notre-ease-in-out`       | cubic-bezier(0.77, 0, 0.175, 1) | on-screen movement                      |
| `--notre-ease-drawer`       | cubic-bezier(0.32, 0.72, 0, 1)  | drawer, sheets                          |
| `--notre-ease-hover`        | ease                            | color changes                           |

1. Transition named properties only (`background-color, color, border-color, transform, opacity`); never `all`,
   never width/height/top/left.
2. Press: a fill or colour shift on `:active`, no transform, as Linear does: every button and `role="button"` lays the
   `bg-active` wash over its own fill, one step darker on a ghost or raised control and a filled one's fill one step
   deeper; 32 px × 0.98 moved 0.6 px and read as nothing (lead, 2026-12-06).
   Enter: opacity + 4 px rise from `scale(0.98)`, never `scale(0)`. Exit faster than enter.
3. No animation on the palette, picker or anything opened by a key. Live state may pulse opacity or sweep its words
   (`textShimmer`); nothing else loops.
4. Reduced motion: transforms drop, opacity fades stay (`base.css`).

## Iconography

One line set ([icons.ts](../../packages/web-plugin/src/icons.ts), `@notrecode/web-plugin/icons` for plugin islands), 16 px, stroke 1.5, `currentColor` in the text role of its row (usually
`fg-subtle`). Icon box is the same width in every row; 8 px to the label. No emoji in the interface. A category that
needs color gets a status dot, not a colored icon.

## Components

The primitives live in [`packages/web-plugin/src/parts.ts`](../../packages/web-plugin/src/parts.ts) and render on the gallery page (`/?gallery`). Each has these
states; a view that needs another variant adds it there, not inline.

| Component               | Variants                                                                                                                                                                                                                                                                                                          | States                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Button                  | primary (inverse), secondary (raised + hairline), ghost, danger, icon; sizes xs 24 / sm 28 / md 32, 44 on a phone                                                                                                                                                                                                 | hover, focus-visible ring, pressed fill shift, disabled 50 %, busy (label kept, `aria-busy`)                                                            |
| Input, textarea, select | 32 px (`panelClasses.input`), `bg-raised` + the 3:1 `field-edge`, `md` radius, label `sm` muted 6 px above; an input a view leaves unstyled gets the same look from the preset; 16 px text on a phone (no zoom)                                                                                                   | placeholder `fg-subtle`, focus: a 2 px ring drawn over the border (GitHub Primer), invalid (`danger` border + message below), disabled                  |
| Checkbox / switch       | checkbox: the preset draws every native checkbox as a 16 px box, `field-edge` and `sm` radius, `control-on` with its check, as DSH draws it (a dash when mixed) — the label row (`panelClasses.check`) is the 32 px (44 phone) target; switch (settings): `role=switch` button, 32 × 18 track in `accent` when on | checked, mixed, focus, disabled                                                                                                                         |
| Menu / popover          | `bg-raised`, `popover` elevation, `lg` radius, rows 32 (44 phone)                                                                                                                                                                                                                                                 | highlighted row `bg-active`, checked mark, disabled                                                                                                     |
| Dialog / sheet          | `@effect/ui-kit` Dialog, or `dialogClasses` (`@notrecode/web-plugin/dialog-chrome`) for a view's own sheet: `lg` radius, 20 px inside (16 phone, a bottom sheet), title 14/600, palette elevation; its Close is always `closeButton`, a 28 px ghost × (44 touch), never a word                                    | open, leaving, Escape, focus trapped and returned                                                                                                       |
| Segmented               | `PanelParts.segmented`: a `bg-muted` track, 2 px inset, the pick raised (`bg-raised` + `raised` in light, `bg-active` in dark); never separate bordered buttons tinted in the accent                                                                                                                              | hover, picked, focus                                                                                                                                    |
| QR code                 | `qrView` (`@notrecode/web-plugin/qr`, encoded by `qr-encode` on demand): SVG-mask modules, a whole number of pixels each (≥ 4), a 4-module quiet zone, dark on a light plate in both schemes                                                                                                                      | —                                                                                                                                                       |
| Tabs                    | `role=tablist` buttons; underline indicator in `fg`, labels `fg-muted` → `fg`                                                                                                                                                                                                                                     | hover, selected, focus                                                                                                                                  |
| Toast                   | bottom-right (bottom-center on a phone), `bg-inverse`                                                                                                                                                                                                                                                             | enter/exit 200 ms, pause on hover                                                                                                                       |
| Badge / chip            | neutral, accent, success, warning, danger; 20 tall, `xs` text                                                                                                                                                                                                                                                     | —                                                                                                                                                       |
| Kbd                     | mono `xs`, `bg-muted`, hairline, 2 radius                                                                                                                                                                                                                                                                         | —                                                                                                                                                       |
| Card                    | a cell, not a box: a hairline above it, 16 px of space (12 phone), no frame and no fill (`panelClasses.card`); a list is rows between hairlines with no frame (`panelClasses.list`)                                                                                                                               | tone stripe for approval/review (left border in status)                                                                                                 |
| List row                | 32 / 36 / 44 rows; icon box, label, meta right                                                                                                                                                                                                                                                                    | hover, selected (`bg-active` + `fg` + one non-colour cue: a 2 px `accent` edge or a leading mark, never the tint alone), focus ring inset, unread badge |
| Code block              | `bg-code`, hairline, `md` radius, mono 13, horizontal scroll, copy button                                                                                                                                                                                                                                         | —                                                                                                                                                       |
| Diff                    | line numbers `fg-subtle`, `+` lines `success-subtle`, `-` lines `danger-subtle`, comment button per line                                                                                                                                                                                                          | selected line                                                                                                                                           |
| Markdown                | prose 14/1.6, 65ch measure, headings 1.2em 600, inline code `bg-muted`                                                                                                                                                                                                                                            | streaming caret                                                                                                                                         |
| Page                    | 24 px page inset (12 narrow), one `viewTitle` and no second visual title inside it; at most one primary action, the destructive one last after a divider                                                                                                                                                          | —                                                                                                                                                       |
| State mark              | an 8 px glyph and a label: check (done, `fg-subtle`), cross (failed, `danger`), diamond (needs you, `warning`), dot (unseen result, `success`), ring (working, `accent`, the only one that moves)                                                                                                                 | a bare color with no shape, or a shape with no word                                                                                                     |
| Empty / loading / error | one title (`md` 500), one line, one action; loading is a skeleton row, not a spinner wall; error in `danger-subtle` with the recovery                                                                                                                                                                             | —                                                                                                                                                       |
| Four states             | unknown: the word, its `fg-subtle` mark and a Retry, never a blank box or a `0`; `PanelParts.unknown`; loading: `PanelParts.loading` with `aria-busy`; empty: `PanelParts.empty`; failure: `PanelParts.error` with its `recovery` (`@notrecode/web-plugin/panel`)                                                 | unknown, loading, empty, failure                                                                                                                        |
| Tooltip                 | the shell's tip (`data-tip`, `data-tip-side`) everywhere: a rail item names itself there since its label truncates; a native `title` is refused (`apps/web/test/native-title-guard.test.ts`)                                                                                                                      | hover after 300 ms, the next one at once while moving between tips (DSH's Radix provider, Linear), focus at once                                        |
| Readout                 | the context ring beside Send (DSH's): a 16 px ring in a 32 px square, the share in its title; the popover above it reads "N% of context used", ~used / window, a stacked bar and the System prompt / Tool definitions / Messages legend, then when compaction runs                                                | low (fg-muted), high (warning), full (danger)                                                                                                           |
| Model chip              | ghost control in the composer row: model name in `sm` + "· effort" + chevron, truncates at 240 px (112 on a phone); opens the picker above the card                                                                                                                                                               | hover, open (`bg-active`)                                                                                                                               |
| Composer card           | DSH's card: attachments, the growing draft, one control row (`thread.composer.start`: attach, Plan, plugins; `thread.composer.end`: model, ring, Send); `xl` radius, one focus ring that follows the draft                                                                                                        | idle, busy (Stop / Steer / now), disabled Send                                                                                                          |

The four states are four sentences, and only one of them may say "nothing here". Loading is not empty: `PanelParts.loading`
draws the shape of the rows that are coming. Failure is not empty either: a failed read is `PanelParts.error` in
`danger-subtle` with its recovery, because an empty box would hide the failure behind plausible quiet.

Sample: a pane opened before its first read has answered draws the unknown state — the label `Unknown`, the `fg-subtle`
dot and a `Retry` — since an empty state there would claim the thread has no runs when nobody has looked yet.

Sample: `runs.list` failing draws a `PanelParts.error` in `danger-subtle` reading "Could not read the runs" with the
recovery "Check the kernel is running, then Retry" and one `Retry` button; the pane keeps its header and title, and the
same read retried from the palette shows the same sentence, so the surface is never a dead end.

## Timeline

A thread's timeline sits as close as dshfiles' chat: 12 px around a reply and between flow items, 28 px above a
person's message so each turn starts visibly, tool and thought rows at a 24 px line pitch, and the live "Working for"
line in `xs`. An earlier reply's hover-only actions take no height on a wide pointer screen; on touch they stay visible
with 44 px targets. dshfiles' 4 px between rows was not copied: our timeline mixes chips, receipts and cards that need
more air.

A burst of commands never flashes rows in and out: a running call joins its burst's group from the first call (same
group key until the last settles), and the group's head names the current step ("Run <command> · Ran 2 commands") with
a pulsing icon. A command's tip holds at most 3 lines or 240 characters. `test/timeline-burst.system.test.ts` drives
the real page through a burst. Not built yet: a minimum time a label stays (about 400 ms) and a "+N lines" label for a
heredoc.

## Small add-flows

A short task tied to one control (at most three steps, reversible, nothing destructive) opens in a popover anchored on
that control, never a centred modal; a modal only pauses the app for a decision, and never sits over typed input. Add
a machine and Clone a repository follow it: a ← in their header returns to the picker they came from with the draft
kept, Escape and a press outside keep the draft too, and Connect runs in the background while the picker's chip reads
"Connecting box…", then picks the machine or reads "Retry box". A newly paired computer that cannot open the
composer's folder clears it and offers Choose folder. On a phone the popover is a bottom sheet whose action stays
reachable with the keyboard open.

## Panels

1. **The tab names the panel.** On a wide screen a panel's header does not repeat its tab's title (the `h1` stays for
   screen readers); a phone shows one panel and no strip, so the title is drawn there.
2. **A panel header is a toolbar row**: the panel's actions sit at the end, run state last; 44 px tall (52 on a phone),
   no hairline under it (the tab strip already separates). A thread's model, effort and context live in its composer
   card, as in DSH, never in the header.
3. **Every thread tab is the same view**: what differs between two tabs is their state, never their chrome.
4. **The sidebars are areas, not chrome.** A rail item is a panel of the dock (icon over a short label, 64 px rail,
   48 px items); the list beside it is the shown panel with a 44 px header (title, its menu, hide). Nothing is pinned to
   a sidebar: what the shell puts there by default (Threads, Usage, Traces) moves like any tab, and every drag has a
   menu path. The app's own controls (Settings, theme, Install, Board, connection) sit at the rail's foot.
5. **A slot owns its targets.** The shell's slot containers give plugin controls 32 px on a pointer and 44 px on touch or
   a phone, so a plugin's small status button is still a target.
6. **A pane, not the viewport.** A panel measures its own box: the inset, the lane cap, the density row and the title
   wrapping are the pane's width ("Measures"), because two panes side by side on a 1280 px screen are both narrow. One
   rule per pane, not a breakpoint per view; a panel that reads the window is measuring someone else's box.
7. **Settings is the regression control, not a target.** Its grouped, filterable rows keep their geometry, categories
   and control order; a change here that moves a Settings row is a bug in the change, not a restyle. The same holds for
   the documented variants of the primitives: extend the gallery row, never restyle one view in place.
8. **A sheet holds the scroll.** A view's own sheet (a confirm card, a filters sheet) scrolls inside itself, caps its
   height in viewport units (`min(90dvh, …)`: a percentage measures the page it sits in — as tall as the list — and caps
   nothing) and sets `overscroll-behavior: contain`; while it decides something it marks itself `data-scroll-lock`, which
   stops the pane behind it (`plugins/docklayout`, dock body and phone body) from scrolling at all.

Sample: on a 1280 px viewport, a 360 px thread-list pane would take the desktop inset and 14 px rows under a viewport
rule, truncating each status word to a dot and letting the row menu overlap the title; measuring the pane, it takes the
12 px inset, the 44 px row and the one overflow menu instead, exactly as on a 390 px phone.

## Phone

1. `phone` condition = ≤ 767 px. One layout area at a time: the switcher lists every panel (the sidebars' first); the
   app's controls are a menu drawer from the left on the drawer curve; backdrop `backdrop`.
2. 44 px for every control (`phoneTargets`), 16 px input text, safe-area padding on the composer and sheets.
3. Sheets are bottom sheets, full width; menus become full-width lists.
4. No horizontal page overflow: long ids, paths and code scroll inside their own block; a copyable command scrolls on
   its own line instead of breaking mid-JSON, and form fields take their own line on a phone.
5. Hover only where a pointer hovers: `_hover`, `_groupHover` and `_peerHover` are `@media (hover: hover)` in the
   preset, so a tapped row never keeps a tint (plans/17 WB6); write `_hover`, never a raw `:hover` selector
   (`test/styles.test.ts` fails on one). `_hover` composes `&::before` into `::before:is(:hover)`, which never
   matches, so a pseudo-element's own hover writes `&:hover::before` under the `hoverable` condition (the same
   `@media (hover: hover)`). Press feedback is `:active` and works on touch; controls revealed on hover
   (a tab's close button) are always shown under `touch` or `phone`.
6. Installed (PWA): theme color per scheme (`#f4f2f0` / `#1e1b19`, the sidebar surfaces), keycap icon, standalone display.
7. A panel header wraps on a phone: the drawer button and the title on the first row, the panel's controls on the
   second. One row could not hold both, so the title truncated to a stub and the model chip collapsed to a sliver
   (`test/thread-header.system.test.ts` measures both).
8. The page inset narrows to 12 px and the list lane fills the pane, so the phone numbers and a 360 px dock pane's
   numbers are the same numbers ("Measures"): the phone is the narrow case, not a third layout.
9. One way back, one primary action: the leading slot holds a single Back (or Cancel), and a view never offers a second
   Cancel in its footer or a Back that closes a sheet instead of the view it names.
10. The results start above the fold. Search, segments, a layout row, notes and chips stacked over a list fold into one
    search and one Display menu (Linear's) so the first row sits within about 250 px of the top on a 390 px phone; it sat
    at 470 px in Discover before.

## Adding a rule

Run `learn-taste` at the end of a session that corrected the UI; a rule lands here with its why, and a rule a check can
enforce lands as a check (`test/styles.test.ts`, `test/theme-tokens.test.ts`, `test/redesign.system.test.ts`,
`test/control-radius.test.ts` for radii and pills, `test/sentence-case-guard.test.ts` for uppercase labels and weights
above 600).
