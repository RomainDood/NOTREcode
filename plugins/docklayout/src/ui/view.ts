import { Component, Mount, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { grabHandle, gripGlyph } from '@notrecode/web-plugin/grip'
import { Effect, Layer, Option, Record, Schema } from 'effect'
import { Layouts } from '../layout/ops.ts'
import { Rail } from '../layout/rail.ts'
import { Rails } from '../layout/rail-ops.ts'
import {
  type Branch,
  dockSplitBounds,
  dockWidthBounds,
  type DropTarget,
  type Group,
  type Panel,
  type PresetShape,
  type RailFolder,
  type SplitNode,
} from '../layout/schema.ts'
import { orderSlot } from '../order.ts'
import { type Body, Bodies, type PanelKind, type Params, type Registry, slotItemKey } from './body.ts'
import { type GroupAction, LayoutMessage, type LayoutModel, layoutsMenu } from './model.ts'
import type { RailPopoverInputs } from './rail-popovers.ts'

/** A strip control's look: each button class adds its own size, since joined atomic classes must not set one property twice. */
const iconButtonBase = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flex: '0 0 auto',
  padding: 0,
  borderWidth: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg-subtle',
  font: 'inherit',
  fontSize: 'sm',
  lineHeight: 'none',
  cursor: 'pointer',
  transitionProperty: 'background-color, color, opacity',
  transitionDuration: 'fast',
  transitionTimingFunction: 'hover',
  _hover: { backgroundColor: 'bg-active', color: 'fg' },
  '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  '&:active': { transform: 'scale(0.96)' },
} as const

/** A dock's width handle: a 1 px line with a wider hit area, the accent under the pointer, while focused or dragged. */
const dockSplitterBase = {
  position: 'relative',
  flex: '0 0 1px',
  zIndex: 2,
  cursor: 'col-resize',
  outlineOffset: '0px',
  '&::after': { content: '""', position: 'absolute', inset: '0 -4px', touch: { inset: '0 -12px' } },
  _hover: { backgroundColor: 'accent' },
  '&:focus-visible, &[data-active="true"]': { backgroundColor: 'accent' },
} as const

const phoneBase = { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0 } as const

const switchListBase = { display: 'flex', flexWrap: 'wrap', flex: '1 1 auto', gap: 0.5, minWidth: 0, height: '44px', overflow: 'hidden' } as const

const styles = {
  root: css.class({
    position: 'relative',
    display: 'flex',
    width: '100%',
    height: '100%',
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
    backgroundColor: 'bg',
    color: 'fg',
    '&[data-gesture="dragging"]': { cursor: 'grabbing', userSelect: 'none' },
    // A ⌘- or Ctrl-drag copies (Finder's, Explorer's): the system's copy cursor says so before the drop.
    '&[data-gesture="dragging"][data-copy]': { cursor: 'copy' },
    // The drag's hand stays closed over whatever it crosses: a tab's or a row's own pointer cursor would flicker under it.
    '&[data-gesture="dragging"] *': { cursor: 'inherit !important' },
    '&[data-gesture="resizing"]': { userSelect: 'none' },
  }),
  branch: css.class({
    display: 'flex',
    flex: '1 1 0px',
    minWidth: 0,
    minHeight: 0,
    '&[data-orientation="column"]': { flexDirection: 'column' },
  }),
  child: css.class({ display: 'flex', minWidth: 0, minHeight: 0 }),
  splitterRow: css.class({
    position: 'relative',
    flex: '0 0 1px',
    backgroundColor: 'border',
    zIndex: 2,
    cursor: 'col-resize',
    // The resize is the layout's gesture, not the browser's pan: without it Blink claims a finger and cancels the pointer.
    touchAction: 'none',
    outlineOffset: '0px',
    '&::after': { content: '""', position: 'absolute', inset: '0 -4px', touch: { inset: '0 -12px' } },
    _hover: { backgroundColor: 'accent' },
    '&:focus-visible, &[data-active="true"]': { backgroundColor: 'accent' },
  }),
  splitterColumn: css.class({
    position: 'relative',
    flex: '0 0 1px',
    backgroundColor: 'border',
    zIndex: 2,
    cursor: 'row-resize',
    touchAction: 'none',
    outlineOffset: '0px',
    '&::after': { content: '""', position: 'absolute', inset: '-4px 0', touch: { inset: '-12px 0' } },
    _hover: { backgroundColor: 'accent' },
    '&:focus-visible, &[data-active="true"]': { backgroundColor: 'accent' },
  }),
  group: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 0px',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: 'bg',
    '&[data-wb-floating]': {
      position: 'absolute',
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border-strong',
      borderRadius: 'md',
      boxShadow: 'popover',
      zIndex: 10,
      overflow: 'hidden',
    },
    '&[data-maximized]': { position: 'absolute', inset: 0, zIndex: 5 },
  }),
  header: css.class({
    display: 'flex',
    alignItems: 'stretch',
    flex: '0 0 auto',
    minHeight: '36px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-sidebar',
    '[data-wb-floating] > &': { cursor: 'move' },
  }),
  // The strip's area: its tabs, then the `+` right after the last one; the rest of the header is a drop on the strip too.
  stripArea: css.class({ display: 'flex', alignItems: 'center', flex: '1 1 auto', minWidth: 0 }),
  strip: css.class({
    display: 'flex',
    alignSelf: 'stretch',
    flex: '0 1 auto',
    minWidth: 0,
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'none',
    '&::-webkit-scrollbar': { display: 'none' },
  }),
  tab: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: '0 0 auto',
    maxWidth: '240px',
    minHeight: '36px',
    paddingLeft: 1.5,
    paddingRight: 0.75,
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    // A finger on a tab drags it (a split, a dock); the browser must not pan the strip instead (plans/17 WB3, WB9).
    touchAction: 'none',
    outlineOffset: '-2px',
    transitionProperty: 'background-color, color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _hover: { backgroundColor: 'bg-hover', color: 'fg', '& [data-wb-close]': { opacity: 1 } },
    '&[aria-selected="true"]': { backgroundColor: 'bg', color: 'fg' },
    '&[aria-selected="true"] [data-wb-close]': { opacity: 1 },
    // The selected tab joins its panel: it covers the strip's bottom hairline.
    '&[aria-selected="true"]::after': { content: '""', position: 'absolute', insetInline: 0, bottom: '-1px', height: '1px', backgroundColor: 'bg' },
    // A preview tab (VS Code): its title is italic until double-click, typing or a new tab keeps it.
    '&[data-wb-preview]': { fontStyle: 'italic' },
    '&[data-focused="true"]::before': { content: '""', position: 'absolute', insetInline: 0, top: 0, height: '2px', backgroundColor: 'accent' },
    '&[data-insert="before"]::after': { content: '""', position: 'absolute', left: '-1px', top: 0, bottom: 0, width: '2px', backgroundColor: 'accent' },
    '&[data-insert="after"]::after': { content: '""', position: 'absolute', right: '-1px', top: 0, bottom: 0, width: '2px', backgroundColor: 'accent' },
    touch: { minHeight: '44px' },
  }),
  tabTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // A restored tab whose kind this device never saw, while the plugins' UI registers: a still bar where its name goes.
  titlePending: css.class({ display: 'inline-block', width: '32px', maxWidth: '100%', height: '8px', borderRadius: 'xs', backgroundColor: 'bg-muted' }),
  // A phone's tab that is not shown keeps its name as its label, not on screen (Chrome on Android,
  // Arc's compact strip): the strip holds every tab whole instead of a sliver of one at its edge (dogfood 2026-12-04 #12).
  hiddenTitle: css.class({ display: 'none' }),
  // The `+` after a strip's last tab (DSH's New tab): a 28 px square on the tabs' own centre line, or centred under a rail.
  newTab: css.class(iconButtonBase, { width: '28px', height: '28px', alignSelf: 'center', marginInline: 0.5, touch: { width: '44px', height: '44px' } }),
  icon: css.class({ display: 'inline-flex', flex: '0 0 auto', color: 'fg-subtle', fontSize: 'xs' }),
  // A panel waiting on the person (a question its run asked): the inbox's and the run card's amber mark, still.
  waiting: css.class({
    display: 'inline-grid',
    placeItems: 'center',
    flex: 'none',
    width: '16px',
    height: '16px',
    '&::before': { content: '""', width: '7px', height: '7px', borderRadius: 'round', backgroundColor: 'warning' },
  }),
  // A busy panel keeps its icon and wears a still accent ring at its corner (owner 2026-12-16: no spinner anywhere; an
  // editor's tab keeps its file icon too).
  busy: css.class({ position: 'relative' }),
  busyRing: css.class({
    position: 'absolute',
    right: '-3px',
    bottom: '-2px',
    boxSizing: 'border-box',
    width: '8px',
    height: '8px',
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'full',
    backgroundColor: 'bg',
    $raw: { boxShadow: '0 0 0 1.5px var(--notre-color-bg)' },
  }),
  glyph: css.class({ flex: 'none', width: '16px', height: '16px' }),
  glyphSmall: css.class({ flex: 'none', width: '14px', height: '14px' }),
  // A tab's close button shows on the selected tab and on hover, like an editor's; touch always shows it.
  close: css.class({ opacity: 0, '&:focus-visible': { opacity: 1 }, touch: { opacity: 1 } }),
  iconButton: css.class(iconButtonBase, {
    minWidth: '24px',
    minHeight: '24px',
    touch: { minWidth: '44px', minHeight: '44px' },
    phone: { minWidth: '44px', minHeight: '44px' },
  }),
  actions: css.class({ position: 'relative', display: 'flex', alignItems: 'center', gap: 0.25, paddingInline: 0.5, flex: '0 0 auto' }),
  // A panel action that cannot run now: dimmed in its place, its tip says why.
  actionDisabled: css.class({ opacity: 0.45, cursor: 'default' }),
  // Layout B: a zero-height band stuck to the body's top, so the view's actions sit on its own title row (the shared
  // panel page's inset, `@notrecode/web-plugin/panel`, which reserves their width) without pushing the view down.
  titleActions: css.class({ position: 'sticky', top: 0, zIndex: 2, height: 0, display: 'flex', justifyContent: 'flex-end', pointerEvents: 'none' }),
  titleActionsRow: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    marginTop: 3,
    marginRight: 3,
    pointerEvents: 'auto',
    height: 'fit-content',
    paneNarrow: { marginTop: 1.75, marginRight: 1.5 },
    phone: { marginTop: 1, marginRight: 1.5 },
    // Beside an xl title and inside the view, so the view's own 28 px control floor holds; 44 px on touch as everywhere.
    '& > button': {
      minWidth: '28px',
      minHeight: '28px',
      touch: { minWidth: '44px', minHeight: '44px' },
      phone: { minWidth: '44px', minHeight: '44px' },
    },
  }),
  menu: css.class({
    position: 'absolute',
    top: '100%',
    right: 0,
    zIndex: 30,
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    minWidth: '200px',
    maxHeight: 'calc(100vh - 16px)',
    overflowY: 'auto',
    // Until `PlaceMenu` placed it in the window it stays see-through and lets presses pass.
    '&:not([data-wb-placed])': { opacity: 0, pointerEvents: 'none' },
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
  }),
  menuItem: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { backgroundColor: 'bg-hover' },
    '&[aria-current="true"]': { color: 'accent-ink' },
    // A destructive entry (Delete a layout) reads in the danger ink, as Linear's and macOS menus mark one.
    '&[data-wb-danger]': { color: 'danger-ink' },
    // The key an entry's action runs (`KeyHints.labelMenu`), right-aligned and quiet as in Linear's menus.
    '&[data-wb-keys]::after': { content: 'attr(data-wb-keys)', marginLeft: 'auto', paddingLeft: 2, color: 'fg-subtle', fontSize: 'xs' },
    touch: { minHeight: '44px' },
    // A phone has no Ctrl+Alt to press: its menus leave the key hints out.
    phone: { minHeight: '44px', '&[data-wb-keys]::after': { display: 'none' } },
  }),
  contents: css.class({ display: 'contents' }),
  grow: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  /** A sidebar header's handle: the grip and the title, one press target for the tab drag. */
  dockHandle: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flex: 1, minWidth: 0 }),
  count: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  menuHeading: css.class({ margin: 0, paddingInline: 1, paddingTop: 1, paddingBottom: 0.5, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  presetForm: css.class({ display: 'flex', flexDirection: 'column', gap: 1, padding: 1, minWidth: '240px' }),
  presetFormActions: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 0.5 }),
  presetFormButton: css.class({
    minHeight: '28px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[type="submit"]': { backgroundColor: 'accent', borderColor: 'accent', color: 'bg' },
    '&:disabled': { opacity: 0.5, cursor: 'default' },
    touch: { minHeight: '44px' },
  }),
  /** The menu's check column: the shown layout's check, an empty place for the others, so the names line up (macOS). */
  presetCheck: css.class({ width: '14px', flex: 'none', color: 'accent-ink', fontSize: 'xs', textAlign: 'center' }),
  presetRow: css.class({ '&[aria-checked="true"] > [data-wb-preset-check]::before': { content: '"✓"' } }),
  /**
   * A saved layout's small map (JetBrains' layout previews, Arc's space icons): its frame, the docks it fills as strips
   * and its main area's groups as columns, so two layouts read apart before one is applied.
   */
  presetMap: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    boxSizing: 'border-box',
    width: '22px',
    height: '16px',
    $raw: { gap: '1px', padding: '1px' },
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'fg-subtle',
    borderRadius: 'xs',
  }),
  presetMapRow: css.class({ display: 'flex', flex: 1, minHeight: 0, $raw: { gap: '1px' } }),
  presetMapDock: css.class({ width: '4px', flex: 'none', backgroundColor: 'fg-subtle', $raw: { borderRadius: '1px' } }),
  presetMapMain: css.class({ flex: 1, backgroundColor: 'border-strong', $raw: { borderRadius: '1px' } }),
  presetMapBottom: css.class({ height: '4px', flex: 'none', backgroundColor: 'fg-subtle', $raw: { borderRadius: '1px' } }),
  statusItems: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  statusAnchor: css.class({ position: 'relative', display: 'flex' }),
  /** A hidden view's failure: a small danger dot that pulses three times, then stays (still when motion is reduced). */
  alertDot: css.class({
    width: '6px',
    height: '6px',
    borderRadius: 'full',
    backgroundColor: 'danger',
    animationName: 'pulse',
    animationDuration: 'slow',
    animationIterationCount: 3,
    '@media (prefers-reduced-motion: reduce)': { animationName: 'none' },
  }),
  /** A status bar item: one quiet 20 px line, as DSH's and VS Code's bars draw theirs. */
  statusChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    maxWidth: '200px',
    minHeight: '20px',
    paddingInline: 0.75,
    // DSH's 20 px status item: the button's own 1 px block padding around the bar's 1.6 line made it 21.2 px.
    paddingBlock: 0,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    lineHeight: 'none',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  presetInput: css.class({
    flex: 1,
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    touch: { minHeight: '44px', fontSize: 'base' },
  }),
  menuSeparated: css.class({ marginTop: 0.5, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', borderRadius: 0, paddingTop: 0.5 }),
  // The pane is the box its view measures (DESIGN.md, "A pane, not the viewport"): `paneNarrow` / `paneCompact` in a
  // view answer for this body, so a view docked in a sidebar or a stacked half lays out as narrow as it is drawn.
  // A view whose own sheet holds the scroll says so with `data-scroll-lock`: the pane behind it stops scrolling there
  // (a sticky confirm sheet is not the page it is deciding about), and the sheet's own scroll box keeps its scroll.
  body: css.class({
    position: 'relative',
    flex: '1 1 auto',
    minWidth: 0,
    minHeight: 0,
    overflow: 'auto',
    containerType: 'inline-size',
    '&:has([data-scroll-lock])': { overflowY: 'hidden' },
  }),
  overlay: css.class({
    position: 'absolute',
    zIndex: 20,
    pointerEvents: 'none',
    backgroundColor: 'accent-subtle',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'sm',
    opacity: 0.85,
  }),
  ghost: css.class({
    position: 'fixed',
    zIndex: 40,
    pointerEvents: 'none',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: 'sm',
    boxShadow: 'popover',
    transform: 'translate(12px, 12px)',
    '&[data-copy]': { display: 'inline-flex', alignItems: 'center', gap: 0.5 },
  }),
  // The copy drag's mark in the ghost, before its title: the `+` a file manager's copy cursor carries.
  ghostCopy: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '14px',
    height: '14px',
    borderRadius: 'xs',
    backgroundColor: 'accent',
    color: 'accent-fg',
    '& > span': { width: '12px', height: '12px' },
  }),
  placeholder: css.class({ padding: 2, color: 'fg-muted', fontSize: 'sm' }),
  empty: css.class({ display: 'flex', flex: '1 1 auto', alignItems: 'center', justifyContent: 'center', color: 'fg-subtle', fontSize: 'sm' }),
  notice: css.class({
    position: 'absolute',
    left: '8px',
    bottom: '8px',
    zIndex: 50,
    maxWidth: '480px',
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'sm',
  }),
  phone: css.class(phoneBase),
  // The folded switcher sits over the shown panel's own top bar: this is the box it is placed against.
  phoneFolded: css.class(phoneBase, { position: 'relative' }),
  switcher: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '0 0 auto',
    gap: 0.5,
    padding: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-sidebar',
  }),
  // A panel with its own top bar (a thread's header) has one bar: the switcher folds to that bar's end as
  // [tab icon] [×] [More panels], over the room the bar keeps for it (`phoneFolds`).
  switcherFolded: css.class({
    position: 'absolute',
    top: 0,
    right: '4px',
    zIndex: 3,
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    height: '52px',
    // Edit title draws its field in the tab's place: the switcher then spans the bar so the field has room.
    '&:has(> nav input)': { left: '4px', backgroundColor: 'bg' },
  }),
  // One 44 px row: a tab that does not fit wraps to a second row the strip clips, so no tab is ever cut in half.
  switchList: css.class(switchListBase),
  // Folded, only the shown tab stays, as its icon (the panel's bar names it): a long press on it opens the tab's menu
  // (Edit title, Pin, Close others), × closes it, More panels switches.
  switchListFolded: css.class(switchListBase, {
    '& > :not([data-selected="true"])': { display: 'none' },
    '& [data-wb-switch] > :not(:first-child)': { display: 'none' },
    '& > [data-selected="true"]:not(:has(input))': { minWidth: 0, backgroundColor: 'transparent', boxShadow: 'none' },
  }),
  switchItem: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '0 0 auto',
    borderRadius: 'md',
    // The shown tab gives way first, down to a readable width: its name ends in an ellipsis before the strip scrolls.
    // It leaves one icon tab's room beside it, so a crowded strip still shows a neighbour rather than only itself.
    '&[data-selected="true"]': { backgroundColor: 'bg', boxShadow: 'raised', flexShrink: 1, minWidth: '120px', maxWidth: 'calc(100% - 48px)' },
    '&[data-before="true"]': { order: 1 },
  }),
  switch: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    flex: '0 0 auto',
    maxWidth: '60vw',
    minHeight: '44px',
    paddingInline: 1.5,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    '&[aria-selected="true"]': { color: 'fg', flexShrink: 1, minWidth: 0 },
    '&[aria-selected="false"]': { justifyContent: 'center', minWidth: '44px', paddingInline: 0 },
  }),
  switchLead: css.class({ display: 'flex', alignItems: 'center', flex: '0 0 auto' }),
  // The phone switcher's + is a touch target like the switcher's tabs (the rail's own + is a 28 px desktop control).
  switchMore: css.class({ position: 'relative', '& [data-wb-rail-add]': { minWidth: '44px', minHeight: '44px' } }),
  // `relative`: a panel's frame fills the body it sits in (`sources.ts`), on a phone as in a group.
  phoneBody: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minHeight: 0,
    overflow: 'auto',
    containerType: 'inline-size',
    // The phone's pane takes the same `data-scroll-lock` hook as the dock body.
    '&:has([data-scroll-lock])': { overflowY: 'hidden' },
  }),
  zen: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minHeight: 0,
    overflow: 'auto',
    '&:has([data-scroll-lock])': { overflowY: 'hidden' },
  }),
  // Its own bar, in flow: an overlay in a corner would cover the shell's own controls there (the palette button).
  zenBar: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flex: '0 0 auto',
    paddingInline: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-sidebar',
  }),
  zenExit: css.class({ minWidth: '44px', minHeight: '44px' }),
  zenRoot: css.class({ flexDirection: 'column' }),
  slot: css.class({ display: 'contents' }),
  // The `⋯` of a budgeted slot (thread header, status bar): the menu's positioning box, next to the items it hides,
  // reaching 44 px targets on a phone.
  center: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', flex: '1 1 0px', minWidth: 0, minHeight: 0 }),
  stage: css.class({
    position: 'relative',
    display: 'flex',
    flex: '1 1 0px',
    minWidth: 0,
    minHeight: 0,
    // A maximized bottom panel takes the stage's room; the stage stays mounted under it, so its views keep their state.
    '[data-bottom-maximized] > &': { display: 'none' },
  }),
  /** VS Code's Panel: a pixel height under the stage, gone whole while hidden, the stage's room while maximized. */
  bottom: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    minHeight: 0,
    '&[data-collapsed="true"]': { display: 'none' },
    '&[data-maximized]': { flex: '1 1 0px' },
  }),
  rail: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 0.25,
    flex: '0 0 auto',
    // DSH's labelled rail (owner round 4): 60 px, border included.
    boxSizing: 'border-box',
    width: '60px',
    paddingBlock: 1,
    paddingInline: 0.5,
    backgroundColor: 'bg-sidebar',
    overflowY: 'auto',
    scrollbarWidth: 'none',
    '&[data-side="left"]': { borderRightWidth: '1px', borderRightStyle: 'solid', borderRightColor: 'border' },
    '&[data-side="right"]': { borderLeftWidth: '1px', borderLeftStyle: 'solid', borderLeftColor: 'border' },
    // A drag over any of it: the whole rail takes the drop (its insertion line says where), as VS Code's activity bar.
    '&[data-target="true"]': { backgroundColor: 'accent-subtle' },
  }),
  railItems: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  railItem: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.25,
    // Owner round 31: 56 px items were taller than DSH's labelled rail; 40 px, border-box, keeps icon and label close.
    boxSizing: 'border-box',
    minHeight: '40px',
    paddingBlock: 0.25,
    paddingInline: 0.25,
    borderRadius: 'md',
    color: 'fg-muted',
    fontSize: '3xs',
    lineHeight: 'snug',
    cursor: 'pointer',
    userSelect: 'none',
    // A finger on a rail item takes it back into the main area; the rail itself never pans.
    touchAction: 'none',
    outlineOffset: '-2px',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-selected="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    '&[data-insert="before"]::after': { content: '""', position: 'absolute', insetInline: '4px', top: '-2px', height: '2px', backgroundColor: 'accent' },
    '&[data-insert="after"]::after': { content: '""', position: 'absolute', insetInline: '4px', bottom: '-2px', height: '2px', backgroundColor: 'accent' },
    // A drag held over an item's centre folds into it (iOS): the item lights up instead of showing an insertion line.
    '&[data-fold-target="true"]': { backgroundColor: 'accent-subtle', color: 'fg', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  }),
  // A folder's tile: its first four views' icons at half size in a small square (an iOS folder on the rail).
  folderStack: css.class({
    display: 'grid',
    gridTemplateColumns: '8px 8px',
    gridAutoRows: '8px',
    gap: 0.25,
    boxSizing: 'border-box',
    width: '20px',
    height: '20px',
    padding: 'px',
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    color: 'inherit',
  }),
  folderMini: css.class({ width: '8px', height: '8px', overflow: 'visible', '& > span': { transform: 'scale(0.5)', transformOrigin: '0 0' } }),
  railIcon: css.class({ display: 'inline-flex', color: 'inherit', '& svg': { width: '18px', height: '18px' } }),
  // DSH's Inbox pill: over the icon's top right corner, so the label below keeps its width.
  railBadge: css.class({ position: 'absolute', top: '2px', left: 'calc(50% + 2px)' }),
  tabBadge: css.class({ marginInline: 0.5 }),
  railLabel: css.class({ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  railFoot: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 0.25,
    marginTop: 'auto',
    paddingTop: 1,
    borderRadius: 'md',
    // A view or a launcher dragged over the foot: the foot takes it (VS Code's activity bar sections).
    '&[data-target="true"]': { backgroundColor: 'accent-subtle', outlineWidth: '1px', outlineStyle: 'dashed', outlineColor: 'accent' },
  }),
  // A dock with a top bar (DSH's sidebar head): the bar across the rail and the list, then the two side by side.
  dockColumn: css.class({ display: 'flex', flexDirection: 'column', flex: '0 0 auto', minHeight: 0, backgroundColor: 'bg-sidebar' }),
  dockTop: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '0 0 auto',
    boxSizing: 'border-box',
    minHeight: '36px',
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: 'border',
    '&[data-folded]': { position: 'relative' },
    // DSH's sidebar has no right edge: its own fill against the stage's draws the line (owner round 11).
    '&[data-wb-dock-top="left"]:not([data-folded])': { borderRightWidth: 0 },
  }),
  dockRow: css.class({ display: 'flex', flex: '1 1 auto', minHeight: 0 }),
  dockList: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '0 0 auto',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: 'bg-sidebar',
  }),
  dockHeader: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: '0 0 auto',
    minHeight: '44px',
    paddingLeft: 2,
    paddingRight: 0.5,
    color: 'fg',
    fontSize: 'md',
    fontWeight: 'medium',
  }),
  /** A view on the shared panel page (`@notrecode/web-plugin/panel`) keeps a narrow inset here, and the dock's header is its title. */
  dockBody: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minWidth: 0,
    minHeight: 0,
    overflow: 'auto',
    containerType: 'inline-size',
    '& [data-panel-page]': { padding: 1.5 },
    '& [data-panel-header]': { display: 'none' },
  }),
  // One group of a dock's list; a stacked dock's two share its height by their stack's split.
  dockPane: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, backgroundColor: 'bg-sidebar' }),
  // The handle between a stacked dock's two groups: the width handle turned on its side.
  dockStackSplitter: css.class({
    position: 'relative',
    flex: '0 0 1px',
    zIndex: 2,
    cursor: 'row-resize',
    outlineOffset: '0px',
    backgroundColor: 'border',
    '&::after': { content: '""', position: 'absolute', inset: '-4px 0', touch: { inset: '-12px 0' } },
    _hover: { backgroundColor: 'accent' },
    '&:focus-visible, &[data-active="true"]': { backgroundColor: 'accent' },
  }),
  // The hairline between a stacked dock's two groups on its rail.
  railDivider: css.class({ flex: '0 0 1px', marginBlock: 0.5, marginInline: 1.5, backgroundColor: 'border' }),
  dockSplitter: css.class(dockSplitterBase, { backgroundColor: 'border' }),
  // The left sidebar's edge is its fill, as DSH's (owner round 11): the grip shows only under the pointer or the keyboard.
  dockSplitterLeft: css.class(dockSplitterBase, { backgroundColor: 'bg-sidebar' }),
  // An empty side's rail while something is dragged: as wide as a rail, so it is as easy to hit as the other side's.
  dockDrop: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    zIndex: 25,
    boxSizing: 'border-box',
    width: '60px',
    backgroundColor: 'bg-sidebar',
    borderWidth: 0,
    borderStyle: 'dashed',
    borderColor: 'accent',
    '&[data-side="left"]': { left: 0, borderRightWidth: '1px' },
    '&[data-side="right"]': { right: 0, borderLeftWidth: '1px' },
    '&[data-target="true"]': { backgroundColor: 'accent-subtle' },
  }),
}

const openCopy = { action: 'openCopy', title: 'Open another in a tab' } as const
/** The same again in a sidebar: its tab opens in the main area by its own name (Linear's Open in a new tab). */
const openTab = { action: 'openCopy', title: 'Open in a new tab' } as const

const groupActions: ReadonlyArray<{ readonly action: GroupAction; readonly title: string; readonly floating?: boolean }> = [
  openCopy,
  { action: 'splitRight', title: 'Split right' },
  { action: 'splitDown', title: 'Split down' },
  { action: 'float', title: 'Float', floating: false },
  { action: 'dock', title: 'Dock', floating: true },
  { action: 'maximize', title: 'Maximize', floating: false },
  { action: 'zen', title: 'Zen mode' },
  { action: 'close', title: 'Close group' },
  { action: 'toLeft', title: 'Move to left sidebar' },
  { action: 'toRight', title: 'Move to right sidebar' },
  { action: 'toBottom', title: 'Move to bottom panel' },
]

/** A dock's own menu: its tab opens again in the main area, goes back there, or to the other side. */
const dockActions = {
  left: [openTab, { action: 'toMain', title: 'Move to main area' }, { action: 'toRight', title: 'Move to right sidebar' }],
  right: [openTab, { action: 'toMain', title: 'Move to main area' }, { action: 'toLeft', title: 'Move to left sidebar' }],
} satisfies Record.ReadonlyRecord<'left' | 'right', ReadonlyArray<{ readonly action: GroupAction; readonly title: string }>>

const pathKey = (path: ReadonlyArray<number>) => path.join('.')

/** A phone's "More panels" menu: `tabs:phone` never collides with a group's `tabs:<group>` (group ids are `g<n>`). */
const phoneTabList = 'tabs:phone'

/** Where a dragged tab would be inserted relative to the tab at `position`: before it, after the last tab, or neither. */
const insertionAt = (options: { readonly target: DropTarget | null; readonly group: string; readonly position: number; readonly count: number }) => {
  const target = options.target
  if (target?._tag !== 'Tab' || target.group !== options.group) return undefined
  if (target.index === options.position) return 'before'
  if (target.index === options.count && options.position === options.count - 1) return 'after'
  return undefined
}

/** The half of a group a drop on its edge would give the new group. */
const overlayInsets = { left: '0 50% 0 0', right: '0 0 0 50%', top: '0 0 50% 0', bottom: '50% 0 0 0' } as const

/** The tab a key on a tab moves to, from the strip and the tab's index. */
/** A phone switcher item's element id: what its tab menu hangs from and gives the focus back to. */
const switchId = (panel: Pick<Panel, 'id'>) => `wb-switch-${panel.id}`

const tabNeighbour = (key: string, panels: ReadonlyArray<string>, index: number): string | undefined => {
  if (key === 'ArrowRight') return panels[index + 1]
  if (key === 'ArrowLeft') return panels[index - 1]
  if (key === 'Home') return panels[0]
  if (key === 'End') return panels.at(-1)
  return undefined
}

const maskBase = {
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

/**
 * The strip's own controls as CSS masks in the shell icon set's style (24-unit outlines, 1.75 stroke, `currentColor`):
 * `@effect/ui/html` has no SVG tags. The data URIs are written out because YumCSS folds each `css.class` at build time.
 */
const glyphs = {
  close: css.class(maskBase, {
    width: '14px',
    height: '14px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7l10 10'/%3E%3Cpath d='M17 7L7 17'/%3E%3C/svg%3E")`,
  }),
  tabs: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 10l5 5 5-5'/%3E%3C/svg%3E")`,
  }),
  split: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z'/%3E%3Cpath d='M12 4v16'/%3E%3C/svg%3E")`,
  }),
  more: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 12h.01'/%3E%3Cpath d='M12 12h.01'/%3E%3Cpath d='M18 12h.01'/%3E%3C/svg%3E")`,
  }),
  plus: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 5v14'/%3E%3Cpath d='M5 12h14'/%3E%3C/svg%3E")`,
  }),
  pin: css.class(maskBase, {
    width: '14px',
    height: '14px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 3h6M10 3v6l-3 4h10l-3-4V3M12 13v8'/%3E%3C/svg%3E")`,
  }),
  sidebar: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z'/%3E%3Cpath d='M9 4v16'/%3E%3C/svg%3E")`,
  }),
  // Lucide `panel-bottom`: the bottom panel's own toggle, as VS Code's layout controls draw it.
  panelBottom: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z'/%3E%3Cpath d='M3 15h18'/%3E%3C/svg%3E")`,
  }),
  // Lucide `maximize-2` / `minimize-2`: the bottom panel's Maximize and Restore (not a chevron, which reads as All tabs).
  maximize: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 3h6v6'/%3E%3Cpath d='M9 21H3v-6'/%3E%3Cpath d='M21 3l-7 7'/%3E%3Cpath d='M3 21l7-7'/%3E%3C/svg%3E")`,
  }),
  restore: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 14h6v6'/%3E%3Cpath d='M20 10h-6V4'/%3E%3Cpath d='M14 10l7-7'/%3E%3Cpath d='M3 21l7-7'/%3E%3C/svg%3E")`,
  }),
}

/**
 * The menus' entry icons, keyed by the group action they draw (`satisfies` below), left of each label as in DSH's pane menu: the Lucide outlines (ISC) DSH draws there
 * (`columns-2`, `rows-2`, `picture-in-picture-2`, `maximize-2`, `minimize-2`, `focus`, `x`, `panel-left`,
 * `panel-right`, `app-window`, `layout-template`, `rotate-ccw`), redrawn as masks in the strip's stroke.
 */
const menuGlyphs = {
  splitRight: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='18' x='3' y='3' rx='2'/%3E%3Cpath d='M12 3v18'/%3E%3C/svg%3E")`,
  }),
  splitDown: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='18' x='3' y='3' rx='2'/%3E%3Cpath d='M3 12h18'/%3E%3C/svg%3E")`,
  }),
  float: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 9V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4'/%3E%3Crect width='10' height='7' x='12' y='13' rx='2'/%3E%3C/svg%3E")`,
  }),
  maximize: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 3h6v6'/%3E%3Cpath d='M9 21H3v-6'/%3E%3Cpath d='M21 3l-7 7'/%3E%3Cpath d='M3 21l7-7'/%3E%3C/svg%3E")`,
  }),
  restore: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 14h6v6'/%3E%3Cpath d='M20 10h-6V4'/%3E%3Cpath d='M14 10l7-7'/%3E%3Cpath d='M3 21l7-7'/%3E%3C/svg%3E")`,
  }),
  zen: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='3'/%3E%3Cpath d='M3 7V5a2 2 0 0 1 2-2h2'/%3E%3Cpath d='M17 3h2a2 2 0 0 1 2 2v2'/%3E%3Cpath d='M21 17v2a2 2 0 0 1-2 2h-2'/%3E%3Cpath d='M7 21H5a2 2 0 0 1-2-2v-2'/%3E%3C/svg%3E")`,
  }),
  close: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M18 6L6 18'/%3E%3Cpath d='M6 6l12 12'/%3E%3C/svg%3E")`,
  }),
  toLeft: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='18' x='3' y='3' rx='2'/%3E%3Cpath d='M9 3v18'/%3E%3C/svg%3E")`,
  }),
  toRight: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='18' x='3' y='3' rx='2'/%3E%3Cpath d='M15 3v18'/%3E%3C/svg%3E")`,
  }),
  // Lucide's `panel-bottom` (ISC): the area under the stage.
  toBottom: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='18' x='3' y='3' rx='2'/%3E%3Cpath d='M3 15h18'/%3E%3C/svg%3E")`,
  }),
  toMain: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='2' y='4' width='20' height='16' rx='2'/%3E%3Cpath d='M10 4v4'/%3E%3Cpath d='M2 8h20'/%3E%3Cpath d='M6 4v4'/%3E%3C/svg%3E")`,
  }),
  // Dock puts a floating group back in the grid: the main area's window, as Move to main area draws it.
  dock: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='2' y='4' width='20' height='16' rx='2'/%3E%3Cpath d='M10 4v4'/%3E%3Cpath d='M2 8h20'/%3E%3Cpath d='M6 4v4'/%3E%3C/svg%3E")`,
  }),
  layout: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='7' x='3' y='3' rx='1'/%3E%3Crect width='9' height='7' x='3' y='14' rx='1'/%3E%3Crect width='5' height='7' x='16' y='14' rx='1'/%3E%3C/svg%3E")`,
  }),
  reset: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'/%3E%3Cpath d='M3 3v5h5'/%3E%3C/svg%3E")`,
  }),
  // Lucide's `undo-2`, `pencil` and `trash-2` (ISC): Revert to saved, Rename…, Delete.
  revert: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 14 4 9l5-5'/%3E%3Cpath d='M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11'/%3E%3C/svg%3E")`,
  }),
  rename: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z'/%3E%3C/svg%3E")`,
  }),
  remove: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 6h18'/%3E%3Cpath d='M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6'/%3E%3Cpath d='M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'/%3E%3C/svg%3E")`,
  }),
  // The strip's `+`: another of the same view.
  openCopy: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 5v14'/%3E%3Cpath d='M5 12h14'/%3E%3C/svg%3E")`,
  }),
  // Lucide's `folder-plus` (ISC): New folder.
  folder: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 10v6'/%3E%3Cpath d='M9 13h6'/%3E%3Cpath d='M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'/%3E%3C/svg%3E")`,
  }),
} satisfies Record.ReadonlyRecord<GroupAction | 'restore' | 'layout' | 'reset' | 'revert' | 'rename' | 'remove' | 'folder', string>

/** The shape every menu icon shares; each entry of `menuGlyphs` adds only its outline, so the page ships one copy. */
const menuGlyph = css.class(maskBase)

type MenuGlyph = keyof typeof menuGlyphs

/** What a hosted body still needs once the layout provided its params and its instance. */
type Hosted<R> = Exclude<R, IslandParams | IslandInstance>

/** A panel's params as an island reads them (`IslandParams`): ids and names, so a stored JSON value becomes its text. */
const paramsText = (params: Params): Record.ReadonlyRecord<string, string> =>
  Record.map(params, value => (typeof value === 'string' ? value : JSON.stringify(value)))

/** Asks for a body's code once its placeholder is on the page. */
const ShowBody = Mount.make('LayoutShowBody', { args: { key: Schema.String } }, (_node, { key }) => Effect.succeed(LayoutMessage.ShownBody({ key })))

/**
 * Names the keys beside a menu's entries and places it in the window by its button (flip, shift, size; owner round 33),
 * and lets the arrows step its entries, with the lazy key table, DOM reads and list keys.
 */
const PlaceMenu = Mount.make('LayoutPlaceMenu', { args: {} }, (node: HTMLElement) =>
  Effect.promise(() => Promise.all([import('../keys.ts'), import('../dom.ts'), import('@notrecode/web-plugin/list-keys')])).pipe(
    Effect.flatMap(([keys, dom, lists]) => {
      keys.KeyHints.labelMenu(node)
      dom.LayoutDom.placeMenu(node)
      return lists.ListKeys.navigate({ list: node, row: '[role="menuitem"]' })
    }),
    Effect.as(Component.noop),
  ),
)

/** The mount every layout menu carries, as a scene test acknowledges it once the menu opens. */
export class LayoutMenus {
  static readonly place = PlaceMenu
}

type RailPopoversModule = typeof import('./rail-popovers.ts').RailPopovers

/** The rail popovers' chunk, once fetched; `model.loaded` names it so the open popover draws again when it arrives. */
const railPopoversKey = 'docklayout:rail-popovers'
let railPopovers: RailPopoversModule | undefined

const loadedPopovers = (model: LayoutModel) => (model.loaded.includes(railPopoversKey) ? railPopovers : undefined)

const fetchRailPopovers = () =>
  import('./rail-popovers.ts').then(module => {
    railPopovers = module.RailPopovers
  })

const ShowRailPopovers = Mount.make('LayoutShowRailPopovers', { args: {} }, () =>
  Effect.promise(fetchRailPopovers).pipe(Effect.as(LayoutMessage.LoadedBody({ key: railPopoversKey }))),
)

/** The rail popovers' chunk as a scene test drives it: fetch it, then answer the mount that asks for it. */
export class RailPopoversChunk {
  static readonly key = railPopoversKey
  static readonly mount = ShowRailPopovers
  static readonly fetch = fetchRailPopovers
}

/** The close question's chunk, once fetched; `model.loaded` names it so the question draws when it arrives. */
const closePromptKey = 'docklayout:close-prompt'
let closePromptChunk: typeof import('./close-prompt.ts').ClosePrompt | undefined

const ShowClosePrompt = Mount.make('LayoutShowClosePrompt', { args: {} }, () =>
  Effect.promise(() =>
    import('./close-prompt.ts').then(module => {
      closePromptChunk = module.ClosePrompt
    }),
  ).pipe(Effect.as(LayoutMessage.LoadedBody({ key: closePromptKey }))),
)

/** Apple keyboards print modifiers as glyphs (`⌃⌥1`), others by name (`Ctrl+Alt+1`), as `KeyHints.label` does. */
const appleKeys = /mac|iphone|ipad/iu.test(`${navigator.platform} ${navigator.userAgent}`)

const isJson = Schema.is(Schema.Json)

/** A count to draw on a panel's tab and rail item, in its tone. */
export interface BadgeCount {
  readonly count: number
  readonly tone: 'accent' | 'danger'
}

/** One node the layout draws or is given: an element, a component, text, or nothing. */
export type LayoutChild<M, R = never> = View.Content<M, R> | string | null

/** The head a host draws over a side area: its bar, and the compact group a folded area opens the stage's strip with. */
export interface DockHeads<M, R = never> {
  /** The bar across the rail and the list (open), or the area's show button over the rail (folded). */
  readonly bar: LayoutChild<M, R> | null
  /** Folded only: Back, Forward, the places walked, New thread and the palette, leading the top-left tab strip. */
  readonly lead?: LayoutChild<M, R> | null
}

/**
 * One action a panel's view offers as a whole (VS Code's view title actions): the host reads them from the panel's kind,
 * the layout draws them in the frame round the panel. `icon` is a class the host's icon set paints; `disabled` says why
 * it cannot run now, and the button stays drawn so the bar never jumps.
 */
export interface PanelHeaderAction<M> {
  readonly id: string
  readonly title: string
  readonly icon: string | undefined
  readonly primary: boolean
  readonly disabled: string | undefined
  readonly message: M
}

/**
 * How many primary actions a bar draws before it folds the rest into its ⋯. Where the panel sits picks the bar, not a
 * setting (owner round 29, a mix of both layouts): in the main area and on a phone the view's own title row (B,
 * Linear's view header), in a sidebar, whose bar replaces the view's header, that bar (A, VS Code's view title).
 */
const actionBudget = { title: 3, dock: 2, phone: 2 } as const

/** What the shell gives the layout view (`ViewInputs` on Foldkit), typed for Effect UI; `wrap` lifts the layout's messages. */
export interface LayoutViewInputs<M, RV = never> {
  /** `status`: draw the layout's status bar items (the layout chip) instead of the layout, for the host's status bar. */
  readonly part?: 'status'
  /** The shown panel's own actions, from its kind; none draws nothing. */
  readonly panelActions?: (panel: Panel) => ReadonlyArray<PanelHeaderAction<M>>
  readonly wrap: (message: LayoutMessage) => M
  /**
   * Whether the strips end with a `+` that opens a new tab and the rails (a phone's switcher too) with Add to the sidebar
   * (default true): false for a host whose person may not open what they open, such as an invitation's guest, who may not
   * start a thread and whose ceiling refuses the views the list offers.
   */
  readonly newTab?: boolean
  /** The thread the page has focused (`''` when none): the rail `+` opens a thread view on it, as the palette does. */
  readonly focusedThreadId?: string | undefined
  /** Drawn instead of a tab's title when it answers one: the host's field that edits a title in place. */
  readonly tabLabel?: (panel: Panel) => LayoutChild<M, RV> | null | undefined
  /** Draws a panel whose kind has no body (the shell's own views). */
  readonly panelView?: (panel: Panel) => LayoutChild<M, RV>
  /**
   * Frames a panel whose kind carries a body (a plugin's view), so the shell draws its page column and the one width
   * handle around it: the kind declares how wide its page is (`PanelKind.pageColumn`) and nothing about the handle, as
   * golden rule 16 asks. Absent, a body draws as it always did.
   */
  readonly panelFrame?: (panel: Panel, kind: Pick<PanelKind, 'id' | 'pageColumn'>, body: LayoutChild<M, RV>) => LayoutChild<M, RV>
  /** A live title for a panel (a thread's current name); `undefined` falls back to the panel's own title, then its kind's. */
  readonly panelTitle?: (panel: Panel) => string | undefined
  /** How many things wait in a panel (its kind's `badge`), drawn as a pill on its rail item and its tab; none or 0 draws nothing. */
  readonly badge?: (panel: Panel) => BadgeCount | undefined
  /**
   * Why a panel cannot open (its plugin is gone), or `undefined` when it can: the rail stops drawing it, as VS Code drops
   * the view of an uninstalled extension; the host lists it elsewhere with the reason (Organize rail).
   */
  readonly unavailable?: (panel: Panel) => string | undefined
  /**
   * Whether the page's plugin UI has registered its panel kinds yet (`ShellModel.pluginsLoaded`): before it has, a kind
   * the registry does not know is still loading, not gone (owner round D8 item 4). Default true: a host whose registry is
   * final draws the missing-panel message at once.
   */
  readonly registryReady?: boolean
  /**
   * A kind's title and icon as this device last saw them registered: a restored tab or rail item whose kind has not
   * registered wears them instead of its raw kind id. A kind it does not know draws a quiet bar until the registry is ready.
   */
  readonly knownKind?: ((kind: string) => { readonly title: string; readonly icon?: string | undefined } | undefined) | undefined
  /**
   * The icons a rail folder may wear instead of the preview of its views (a folder keeps the name it picked): each name
   * and the icon class it draws. None declared, the open folder offers no picker.
   */
  readonly folderIcons?: ReadonlyArray<{ readonly name: string; readonly icon: string }>
  /** Whether a panel's work is running (a thread's turn): its tab keeps its icon and draws a still accent ring at its corner. */
  readonly busy?: (panel: Panel) => boolean
  /** What a panel waits on the person for ("Needs your answer"), or `undefined`: its tab draws the still amber mark instead. */
  readonly waiting?: (panel: Panel) => string | undefined
  /** On a phone, a control drawn before the panel switcher for the shown panel; `null` draws nothing. */
  readonly phoneLead?: (panel: Panel | undefined) => LayoutChild<M, RV> | null
  /**
   * On a phone, whether the shown panel draws its own top bar (a thread's header): the switcher then folds to that bar's
   * end as the shown tab's icon, its x and More panels, instead of a row of its own over it. The panel keeps the room.
   */
  readonly phoneFolds?: (panel: Panel | undefined) => boolean
  /**
   * On a phone, whether a folded switcher still draws its tab strip on that bar. A bar that names the panel itself (a
   * thread's title) needs no tab named a second time: the bar keeps More panels alone, which leaves its title the width
   * of the strip (`--wb-panel-bar-room`). Default yes: the tabs keep their strip.
   */
  readonly phoneStrip?: (panel: Panel | undefined) => boolean
  /** Drawn in the main area when it holds no panel (the shell's "New thread"); default a short line. */
  readonly emptyMain?: () => LayoutChild<M, RV>
  /** Drawn at the foot of a dock's rail (the shell's Settings button and connection dot on the left). */
  readonly railFoot?: (side: 'left' | 'right') => LayoutChild<M, RV> | null
  /**
   * Drawn at the end of the rail's top section, before its +: the host's foot items the person lifted there (`lifted`,
   * `Dock.lifted`, in order). A foot item the host draws is dragged with `Rails.launcherDrag` as its data type.
   */
  readonly railTop?: (side: 'left' | 'right', lifted: ReadonlyArray<string>) => LayoutChild<M, RV> | null
  /**
   * Drawn under the rail's +, before its foot (Discord's server column under its Home): the host's own list, such as
   * its projects, so the views and launchers above it can keep growing. `null` draws nothing.
   */
  readonly railBelowAdd?: (side: 'left' | 'right') => LayoutChild<M, RV> | null
  /**
   * A side area's head (DSH's sidebar head: collapse, back, forward, new thread, palette). Open, its `bar` sits across the
   * rail and the list. Folded, the `bar` keeps the cell over the rail and `lead` opens the stage's top-left tab strip, so
   * the tabs start right after a compact group instead of past the open area's width (owner r-y3).
   */
  readonly dockTop?: (side: 'left' | 'right', state: { readonly collapsed: boolean }) => DockHeads<M, RV> | null
  /** Draws one slot's items instead of the layout. */
  readonly slot?: {
    readonly name: string
    readonly input: Params
    /**
     * What the items' `when` reads beside `input`, never handed to their bodies: a change draws or drops the items whose
     * `when` it decides and keeps every other one mounted (the thread header's `context`: folding the column must not
     * mount the bar's chips again). Default none.
     */
    readonly when?: Params | undefined
    readonly key?: string
    /** Draw only this item (a settings section shown as its own tab); default every item in order. */
    readonly item?: string
    /** The line an item draws while its code loads (a Settings section); default nothing, so a chip never stretches its bar. */
    readonly loading?: string
    /**
     * A budget, a header bar's: how many items the slot draws before it folds the rest by rank, and which `part` to draw,
     * `shown` the items within it or `folded` the rest, for the host's own menu (the thread header's ⋯). A pinned item
     * (`SlotItem.pinned`) takes none of the budget and is shown while the bar has room for it: on a phone the host measures
     * how many fit (`pinnedShown`, by rank; default all) and the rest fold too, each staying mounted in a hidden `data-wb-slot-spilled`
     * marker in the bar, so its work goes on and the measure knows it. `placement` is where an item that declares none goes
     * (`SlotItem.placement`; default `bar`): a slot whose plugins default to its menu says `menu`, and a pinned item that
     * declares none stays in the bar. Default none: every item draws, and a row wraps.
     */
    readonly fold?:
      | {
          readonly wide: number
          readonly phone: number
          readonly part: 'shown' | 'folded'
          readonly pinnedShown?: number | undefined
          readonly placement?: 'bar' | 'menu' | undefined
        }
      | undefined
  }
}

/**
 * The layout part's view (`plans/30-effect-ui.md` §6), translated from the Foldkit `view.ts`: every id, role,
 * aria and `data-wb-*` attribute is kept. A kind's body is drawn as a child component with its params as
 * `IslandParams` and its panel id as `IslandInstance`, keyed by the panel, and its events come back as `BodyEmitted`.
 */
/**
 * The `h` the layout view is drawn with: a component's own `h` carries `keepAlive`, which keeps each panel's body alive
 * across moves and behind other tabs (`keptBodies`); an `h` without it (a slot region, a scene) mounts bodies as before.
 */
export type LayoutH<M> = Html.H<M> & {
  readonly keepAlive?: Component.KeepAliveHelpers<unknown, unknown, M, unknown, Html.H<M>>['keepAlive']
}

/** How many hidden panel views stay alive, least recently shown first out (a browser's few live background tabs). */
const keptBodies = 8

export const makeLayoutView = <R>(registry: Registry<R>) => {
  /** A menu's group actions for its shown `panel`: Open another in a tab only for a view that may open twice. */
  const offers = (panel: Panel | undefined) => (item: { readonly action: GroupAction }) =>
    item.action !== 'openCopy' || (panel !== undefined && Bodies.copiable(registry.kind(panel.kind), panel.params))
  /**
   * One provided component per body code, instance and params: a new one each draw would mount the body again. Keyed by
   * the component, not the body: a plugin reload loads a new body around the same bundled island, which must stay mounted.
   */
  const provided = new WeakMap<Body<R>['component'], Map<string, Component.Mountable<{}, unknown, Hosted<R>, never>>>()
  /** The panels the layout held at its last draw: what a body's `IslandInstance.live` answers from. */
  let held: LayoutModel['layout']['panels'] = {}
  const live = (panel: string) => Object.hasOwn(held, panel)
  /**
   * Keep-alive bookkeeping (`LayoutH`): each kept body's key (`<panel> <body code> <params>`, so a plugin reload's next
   * body or a retargeted panel is a new child and the one it replaces ends), newest drawn first, one per panel; and the
   * keys drawn for the layout model now (several draws of one model add up: the shell draws its slots with this view).
   */
  let recent: ReadonlyArray<string> = []
  let drawnFor: LayoutModel | undefined
  const drawn = new Set<string>()
  const bodyIds = new WeakMap<object, number>()
  let bodies = 0
  const panelOf = (key: string) => key.slice(0, key.indexOf(' '))
  const shown = (model: LayoutModel, key: string) => {
    if (drawnFor !== model) {
      drawnFor = model
      drawn.clear()
    }
    drawn.add(key)
    recent = [key, ...recent.filter(each => panelOf(each) !== panelOf(key) && live(panelOf(each)))]
  }
  /** Whether a body stays alive: drawn now, or among the newest hidden ones of open panels. */
  const keeps = (key: string) => {
    const rank = recent.filter(each => !drawn.has(each) && live(panelOf(each))).indexOf(key)
    return live(panelOf(key)) && (drawn.has(key) || (rank >= 0 && rank < keptBodies))
  }
  const componentOf = (body: Body<R>, key: string, instance: string, params: Params) => {
    const text = paramsText(params)
    const cacheKey = JSON.stringify([instance, text])
    const known = provided.get(body.component) ?? new Map<string, Component.Mountable<{}, unknown, Hosted<R>, never>>()
    provided.set(body.component, known)
    const cached = known.get(cacheKey)
    if (cached !== undefined) return cached
    const made = body.component.pipe(
      Component.provide([Layer.succeed(IslandParams, IslandParams.of(text)), Layer.succeed(IslandInstance, IslandInstance.of({ id: instance, live }))]),
    )
    const tracked =
      import.meta.env.NOTRECODE_HOT && registry.carry !== undefined ? registry.carry.track({ key, instance, component: body.component, made }) : made
    known.set(cacheKey, tracked)
    return tracked
  }

  return <M, RV = never>(h: LayoutH<M>, model: LayoutModel, inputs: LayoutViewInputs<M, RV>) => {
    held = model.layout.panels
    const wrap = inputs.wrap
    type Out = LayoutChild<M, Hosted<R> | RV>

    /** The kind as registered, else as this device last saw it. */
    const kindLook = (id: string) => registry.kind(id) ?? inputs.knownKind?.(id)
    /** `''` while nothing names the panel yet: the registry is loading and this device never saw its kind. */
    const titleOf = (panel: Panel) =>
      inputs.panelTitle?.(panel) ?? panel.title ?? kindLook(panel.kind)?.title ?? (inputs.registryReady === false ? '' : panel.kind)
    /** A title as drawn: a pending panel's is a quiet bar, never its raw kind id. */
    const shownTitle = (panel: Panel): Out => titleOf(panel) || h.span.class(styles.titlePending).attr('data-wb-title-pending', panel.id)

    const glyph = (name: keyof typeof glyphs) => h.span.class(glyphs[name]).attr('aria-hidden', 'true')

    /** A panel's count pill, read after the title (`Reviews 3`); nothing at 0. */
    const badgeOf = (panel: Panel, placement: 'rail' | 'tab'): Out => {
      const badge = inputs.badge?.(panel)
      if (badge === undefined || badge.count <= 0) return null
      return h.span
        .class(CountBadge.pill, placement === 'rail' ? styles.railBadge : styles.tabBadge)
        .attr('data-wb-badge', panel.id)
        .attr('data-tone', badge.tone)
        .children(CountBadge.text(badge.count))
    }

    const iconOf = (panel: Panel): Out => {
      const waiting = inputs.waiting?.(panel)
      if (waiting !== undefined)
        return h.span
          .class(styles.icon)
          .attr('data-wb-waiting', panel.id)
          .attr('role', 'img')
          .attr('aria-label', waiting)
          .children(h.span.class(styles.waiting))
      const icon = kindLook(panel.kind)?.icon
      if (inputs.busy?.(panel) === true)
        return h.span
          .class(styles.icon, styles.busy)
          .attr('data-wb-busy', panel.id)
          .attr('role', 'img')
          .attr('aria-label', 'Working')
          .children(icon !== undefined && h.span.class(icon), h.span.class(styles.busyRing).attr('data-wb-busy-ring', ''))
      return icon === undefined ? null : h.span.class(styles.icon).attr('aria-hidden', 'true').children(h.span.class(icon))
    }

    /** Pressing a control inside a tab or a header must not start the press of what holds it; it still focuses the group. */
    const focusOnly = (group: string) => () => wrap(model.layout.active === group ? LayoutMessage.FocusedElement() : LayoutMessage.FocusedGroup({ group }))

    /**
     * A body's view, a "loading" line that asks for its code once drawn, or what to do when it failed. A body whose
     * next version is loading, or failed to, stays drawn (make-before-break); the failure is said under it.
     */
    const hostedBody = (options: {
      readonly key: string
      readonly instance: string
      readonly input: Params
      readonly loading?: string | undefined
      /** A panel's body (not a slot item's): kept alive when `h` can keep it. */
      readonly panel?: boolean
    }): Out => {
      const body = model.loaded.includes(options.key) ? registry.loaded(options.key) : undefined
      const failure = model.failed[options.key]
      if (body === undefined && failure !== undefined)
        return h.p
          .class(styles.placeholder)
          .attr('role', 'alert')
          .children(`This view could not load (${failure}). Reload the page; if it keeps failing, disable the plugin that provides it.`)
      // A slot item (a chip in a bar) draws nothing while its code loads: a "Loading…" line would stretch its one-line bar.
      if (body === undefined && options.key.startsWith('slot:') && options.loading === undefined)
        return h.span.attr('data-wb-body-loading', options.key).onMount(ShowBody({ key: options.key }).pipe(Mount.map(wrap)))
      if (body === undefined)
        return h.p
          .class(styles.placeholder)
          .attr('data-wb-body-loading', options.key)
          .attr('aria-busy', 'true')
          .onMount(ShowBody({ key: options.key }).pipe(Mount.map(wrap)))
          .children(options.loading ?? 'Loading…')
      const encode = Schema.encodeUnknownOption(body.events)
      const component = componentOf(body, options.key, options.instance, options.input)
      // Given the `s` of an `h.keepAlive` block, the body is kept alive under `key`; given `h`, it is an ordinary child.
      const bodyOf = (target: View.HelperBase<M, unknown>, key: string) =>
        component(target, {
          key,
          props: {},
          onEmit: event =>
            wrap(
              LayoutMessage.BodyEmitted({
                instance: options.instance,
                body: options.key,
                event: Option.getOrNull(Option.filter(encode(event), isJson)),
              }),
            ),
        })
      const kept = () => {
        if (options.panel !== true || h.keepAlive === undefined) return undefined
        const id = bodyIds.get(body.component) ?? bodyIds.set(body.component, (bodies += 1)).get(body.component)
        const key = `${options.instance} ${id} ${JSON.stringify(paramsText(options.input))}`
        shown(model, key)
        // The predicate must read its argument's Model; the layout's own state is the one this view last drew from.
        return h.keepAlive(
          $ => $.model !== undefined && keeps($.key),
          s => bodyOf(s, key),
        )
      }
      const child = kept() ?? bodyOf(h, options.instance)
      return h.div.class(styles.contents).children(
        child,
        failure !== undefined
          ? h.p
              .class(styles.placeholder)
              .attr('role', 'status')
              .attr('data-wb-reload-failed', options.key)
              .children(`The updated view could not load (${failure}); the previous version stays. Reload the page to try again.`)
          : // The swap a `--hot` build makes kept the body but not its Model (`model-carry.ts`): say it started over.
            import.meta.env.NOTRECODE_HOT && registry.carry?.restarted(options.key, options.instance) === true
            ? h.p
                .class(styles.placeholder)
                .attr('role', 'status')
                .attr('data-wb-restarted', options.key)
                .children(
                  `${registry.kind(options.key)?.title ?? 'This view'} was updated and started over: what it showed before no longer fits the new version.`,
                )
            : null,
      )
    }

    const panelBody = (panel: Panel): Out => {
      const kind = registry.kind(panel.kind)
      if (kind === undefined && inputs.registryReady === false)
        // A restored layout draws before the plugins' UI registered their kinds: the panel is loading, not gone.
        return h.p
          .class(styles.placeholder)
          .attr('data-wb-panel-loading', panel.kind)
          .attr('aria-busy', 'true')
          .children(`Loading ${titleOf(panel) || 'view'}…`)
      if (kind === undefined)
        return h.p
          .class(styles.placeholder)
          .attr('role', 'alert')
          .children(`No plugin provides "${panel.kind}" panels any more. Close this tab, or install the plugin again to get it back.`)
      if (kind.body !== undefined) {
        const hosted = hostedBody({ key: kind.id, instance: panel.id, input: panel.params, panel: true })
        // SAFETY: the host's frame only nests the body it is handed — it draws a wrapper around it and returns it, so the
        // element's requirement parameters (the host's `RV` and the body's `R`) are the same at run time; TypeScript keeps
        // them apart because they are separate parameters of one element.
        return inputs.panelFrame === undefined ? hosted : (inputs.panelFrame(panel, kind, hosted as unknown as LayoutChild<M, RV>) as Out)
      }
      return inputs.panelView === undefined ? h.p.class(styles.placeholder).children(titleOf(panel)) : inputs.panelView(panel)
    }

    /**
     * A panel's body keyed by its id: switching tabs in one group must not hand one instance's DOM (and its input
     * handlers) to another, or typing in the second instance updates the first.
     */
    const keyedBody = (panel: Panel): Out => h.div.key(panel.id).class(styles.slot).children(panelBody(panel))

    /** A tab's own menu (`tab:<panel>`): the host draws it against the tab (`wb-tab-<panel>`), from `model.menu`. */
    const tabMenu = (panel: Panel) => wrap(LayoutMessage.ToggledMenu({ menu: `tab:${panel.id}` }))
    /** Whether the tab's own menu is open (`tab:<panel>`, or `tab:<panel>|<anchor>` when the host anchors it elsewhere). */
    const tabMenuOpen = (panel: Panel) => model.menu === `tab:${panel.id}` || (model.menu?.startsWith(`tab:${panel.id}|`) ?? false)
    /** Shift+F10 or the Menu key: the keyboard's right click. */
    /** A phone switcher item's tab menu, hung from the item itself (`tab:<panel>|<anchor>`, as the thread's ⋯ hangs it). */
    const switchMenu = (panel: Panel) => wrap(LayoutMessage.ToggledMenu({ menu: `tab:${panel.id}|${switchId(panel)}` }))

    const keyedMenu = (key: { readonly key: string; readonly shift: boolean }) => (key.shift && key.key === 'F10') || key.key === 'ContextMenu'

    /** The `+` after a strip's last tab (DSH's New tab), or under a rail's last item: a new tab in that group. */
    const newTabButton = (group: Group, rail: boolean): Out =>
      h.button
        .attr('type', 'button')
        .class(styles.newTab)
        .attr('data-wb-new-tab', group.id)
        .attr('aria-label', 'New tab')
        .attr('data-tip', 'New tab')
        .attr('data-tip-side', rail ? 'right' : 'bottom')
        .on('pointerdown', focusOnly(group.id))
        .on('click', wrap(LayoutMessage.RequestedNewTab({ group: group.id })))
        .children(glyph('plus'))

    const tab = (group: Group, panel: Panel): Out => {
      const title = titleOf(panel)
      const selected = group.active === panel.id
      const target = model.gesture.value === 'dragging' ? model.gesture.context.target : null
      const position = group.panels.indexOf(panel.id)
      const insert = insertionAt({ target, group: group.id, position, count: group.panels.length })
      return (
        h.div
          .key(panel.id)
          .attr('role', 'tab')
          .attr('id', `wb-tab-${panel.id}`)
          .attr('data-wb-tab', panel.id)
          .attr('data-wb-asks-close', model.prompts[panel.id] === undefined ? undefined : '')
          .attr('data-wb-asks-close', model.prompts[panel.id] === undefined ? undefined : '')
          .class(styles.tab)
          .attr('aria-selected', String(selected))
          .attr('data-focused', String(selected && model.layout.active === group.id))
          .attr('data-insert', insert)
          .attr('aria-controls', `wb-panel-${group.id}`)
          .attr('tabindex', selected ? '0' : '-1')
          // VS Code's and Chrome's tab hovercard: under the tab from its left edge, and only while the title is cut.
          .attr('data-tip', title)
          .attr('data-tip-when', 'cut')
          .attr('data-tip-side', 'bottom')
          .attr('data-tip-align', 'start')
          .attr('data-wb-pinned', panel.pinned === true ? '' : undefined)
          .attr('data-wb-preview', panel.preview === true ? '' : undefined)
          .attr('aria-haspopup', 'menu')
          .attr('aria-expanded', String(tabMenuOpen(panel)))
          .on('pointerdown', pointer =>
            wrap(LayoutMessage.PressedTab({ panel: panel.id, x: pointer.x, y: pointer.y, button: pointer.pointerType === 'mouse' ? pointer.button : 0 })),
          )
          .on('dblclick', wrap(LayoutMessage.KeptTab({ panel: panel.id })))
          // A right click opens the tab's own menu (DSH's), not the browser's.
          .on('contextmenu', () => tabMenu(panel), { preventDefault: true })
          .on(
            'keydown',
            key => {
              if (keyedMenu(key)) return tabMenu(panel)
              // A modified key is a layout command (Ctrl+Alt+Enter maximizes), answered by the document listener.
              if (key.ctrl || key.alt || key.meta) return undefined
              // A focused tab activates like a button: Enter or Space shows that panel, whatever tab came before it.
              if (key.key === 'Enter' || key.key === ' ') return wrap(LayoutMessage.ActivatedTab({ panel: panel.id }))
              const neighbour = tabNeighbour(key.key, group.panels, position)
              if (neighbour !== undefined) return wrap(LayoutMessage.ActivatedTab({ panel: neighbour }))
              if (key.key === 'Delete') return wrap(LayoutMessage.ClosedTab({ panel: panel.id }))
              return undefined
            },
            { preventDefault: true },
          )
          .children(
            iconOf(panel),
            inputs.tabLabel?.(panel) ?? h.span.class(styles.tabTitle).children(shownTitle(panel)),
            badgeOf(panel, 'tab'),
            // A pinned tab shows its pin where the close button was: Close tab in its menu still closes it.
            panel.pinned === true
              ? h.span.class(styles.icon).attr('data-wb-pin', panel.id).attr('aria-label', 'Pinned').children(glyph('pin'))
              : h.button
                  .attr('type', 'button')
                  .class(styles.iconButton, styles.close)
                  .attr('data-wb-close', panel.id)
                  .attr('tabindex', '-1')
                  .attr('aria-label', `Close ${title}`)
                  .on('pointerdown', focusOnly(group.id))
                  .on('click', wrap(LayoutMessage.ClosedTab({ panel: panel.id })))
                  .children(glyph('close')),
          )
      )
    }

    /** Where a drop on `group` would land; `dockSide` names the dock whose top or bottom half (`DockEdge`) it shows. */
    const overlayFor = (group: Group, dockSide?: 'left' | 'right'): Out => {
      const target = model.gesture.value === 'dragging' ? model.gesture.context.target : null
      if (target?._tag === 'DockEdge' && target.side === dockSide)
        return h.div.class(styles.overlay).attr('data-wb-overlay', target.edge).style({ inset: overlayInsets[target.edge] })
      if (target === null || (target._tag !== 'Center' && target._tag !== 'Edge') || target.group !== group.id) return null
      return h.div
        .class(styles.overlay)
        .attr('data-wb-overlay', target._tag === 'Center' ? 'center' : target.edge)
        .style({ inset: target._tag === 'Center' ? '0' : overlayInsets[target.edge] })
    }

    /** The shown panel's actions in one bar: the primaries within its budget drawn, the rest for its ⋯ menu. */
    const actionsOf = (panel: Panel | undefined, budget: number) => {
      const all = panel === undefined ? [] : (inputs.panelActions?.(panel) ?? [])
      const shown = all.filter(action => action.primary).slice(0, budget)
      return { shown, folded: all.filter(action => !shown.includes(action)) }
    }

    const actionButton = (action: PanelHeaderAction<M>): Out =>
      h.button
        .attr('type', 'button')
        .class(styles.iconButton, action.disabled !== undefined && styles.actionDisabled)
        .attr('data-wb-panel-action', action.id)
        .attr('aria-label', action.title)
        .attr('aria-disabled', action.disabled === undefined ? undefined : 'true')
        .attr('data-tip', action.disabled ?? action.title)
        .on('click', () => (action.disabled === undefined ? action.message : undefined))
        .children(action.icon === undefined ? glyph('more') : h.span.class(styles.glyph, action.icon).attr('aria-hidden', 'true'))

    const actionItems = (actions: ReadonlyArray<PanelHeaderAction<M>>): ReadonlyArray<Out> =>
      actions.map(action =>
        h.button
          .attr('type', 'button')
          .attr('role', 'menuitem')
          .class(styles.menuItem)
          .attr('data-wb-panel-action-item', action.id)
          .attr('aria-disabled', action.disabled === undefined ? undefined : 'true')
          .on('click', () => (action.disabled === undefined ? action.message : undefined))
          .children(
            h.span
              .class(styles.icon)
              .attr('aria-hidden', 'true')
              .children(action.icon !== undefined && h.span.class(action.icon)),
            action.title,
          ),
      )

    /**
     * Layout B: the shown view's actions on its own title row, with a ⋯ for the rest; the body it heads says how many
     * buttons the row keeps room for (`data-wb-title-room`, read by the shared panel header).
     */
    const titleActionsOf = (panel: Panel, budget: number) => {
      const actions = actionsOf(panel, budget)
      const slots = actions.shown.length + (actions.folded.length === 0 ? 0 : 1)
      const menuKey = `actions:${panel.id}`
      const view: Out =
        slots === 0
          ? null
          : h.div.class(styles.titleActions).children(
              h.div
                .class(styles.titleActionsRow)
                .attr('data-wb-title-actions', panel.id)
                .children(
                  actions.shown.map(actionButton),
                  actions.folded.length !== 0 &&
                    h.button
                      .attr('type', 'button')
                      .class(styles.iconButton)
                      .attr('aria-label', `More ${titleOf(panel)} actions`)
                      .attr('aria-haspopup', 'menu')
                      .attr('aria-expanded', String(model.menu === menuKey))
                      .attr('data-wb-menu', 'panel-actions')
                      .attr('data-tip', 'More actions')
                      .on('click', wrap(LayoutMessage.ToggledMenu({ menu: menuKey })))
                      .children(glyph('more')),
                  model.menu === menuKey &&
                    h.div
                      .attr('role', 'menu')
                      .class(styles.menu)
                      .onMount(PlaceMenu())
                      .attr('aria-label', `${titleOf(panel)} actions`)
                      .children(actionItems(actions.folded)),
                ),
            )
      return { view, room: slots === 0 ? undefined : String(slots) }
    }

    const menuIcon = (icon: MenuGlyph) => h.span.class(styles.icon, menuGlyph, menuGlyphs[icon]).attr('aria-hidden', 'true').attr('data-wb-menu-icon', icon)

    const menuItem = (options: {
      readonly label: string
      readonly message: LayoutMessage
      readonly data: readonly [string, string]
      readonly icon: MenuGlyph
    }) =>
      h.button
        .attr('type', 'button')
        .attr('role', 'menuitem')
        .class(styles.menuItem)
        .attr(options.data[0], options.data[1])
        .on('click', wrap(options.message))
        .children(menuIcon(options.icon), options.label)

    /** One `menuitem` per panel: a strip's every-tab list and a phone's "More panels" draw the same rows. */
    const tabItems = (panels: ReadonlyArray<Panel>, current: string): ReadonlyArray<Out> =>
      panels.map(panel =>
        h.button
          .attr('type', 'button')
          .attr('role', 'menuitem')
          .class(styles.menuItem)
          .attr('data-wb-tab-list-item', panel.id)
          .attr('aria-current', String(panel.id === current))
          .on('click', wrap(LayoutMessage.ActivatedTab({ panel: panel.id })))
          .children(titleOf(panel)),
      )

    /** The shown layout's map from the layout itself (fresh), another's from its saved summary; none when not described. */
    const shapeOf = (preset: (typeof model.presets)[number]): PresetShape | undefined => {
      if (preset.name !== model.preset) return preset.shape
      const docks = Layouts.docksOf(model.layout)
      const bottom = Layouts.bottomOf(model.layout)
      const filled = (dock: { readonly group: string | null; readonly collapsed: boolean }) => dock.group !== null && !dock.collapsed
      return { left: filled(docks.left), right: filled(docks.right), bottom: filled(bottom), main: Math.max(1, Layouts.mainGroups(model.layout).length) }
    }

    const presetMap = (shape: PresetShape | undefined) => {
      if (shape === undefined) return menuIcon('layout')
      const words = [shape.left ? 'left' : '', shape.right ? 'right' : '', shape.bottom ? 'bottom' : '', `main-${shape.main}`].filter(word => word !== '')
      return h.span
        .class(styles.presetMap)
        .attr('aria-hidden', 'true')
        .attr('data-wb-preset-map', words.join(' '))
        .children(
          h.span
            .class(styles.presetMapRow)
            .children(
              shape.left && h.span.class(styles.presetMapDock),
              ...Array.from({ length: Math.min(shape.main, 3) }, (_, index) => h.span.key(String(index)).class(styles.presetMapMain)),
              shape.right && h.span.class(styles.presetMapDock),
            ),
          shape.bottom && h.span.class(styles.presetMapBottom),
        )
    }

    /**
     * Saved layouts (`docklayout.presets.*`), in the group menu and the status bar's layout chip alike, as JetBrains'
     * Window › Layouts and VS Code's profile switcher order them (owner round 38, r38-img8): the layouts first, each
     * with its small map, the shown one checked, Ctrl+Alt+1…9 at the end; then what the shown layout can do, each entry
     * naming it; the default arrangement last. Naming a layout (Save as new layout…, Rename…) replaces the list with a
     * small form, asked for only then, as Linear renames in place.
     */
    const presetItems = (options: { readonly separated: boolean }): ReadonlyArray<Out> => {
      const shown = model.preset
      const form = model.presetForm === 'rename' && shown === null ? null : model.presetForm
      if (form !== null) {
        const renaming = form === 'rename'
        return [
          h.form
            .class(styles.presetForm, options.separated && styles.menuSeparated)
            .attr('aria-label', renaming ? `Rename “${shown ?? ''}”` : 'Save this arrangement as a new layout')
            .on('submit', wrap(LayoutMessage.SavedPreset()))
            .children(
              h.p
                .class(styles.menuHeading)
                .attr('id', 'wb-preset-form-title')
                .children(renaming ? `Rename “${shown ?? ''}”` : 'New layout'),
              h.input
                .attr('type', 'text')
                .class(styles.presetInput)
                .attr('placeholder', renaming ? 'Layout name' : 'Name, e.g. Review')
                .attr('aria-labelledby', 'wb-preset-form-title')
                .attr('data-wb-preset-name', renaming ? 'rename' : 'new')
                .value(model.presetName)
                .on('input', ({ value }) => wrap(LayoutMessage.TypedPresetName({ value })))
                .on('keydown', ({ key }) => (key === 'Escape' ? wrap(LayoutMessage.CancelledPresetForm()) : undefined)),
              h.div.class(styles.presetFormActions).children(
                h.button
                  .attr('type', 'button')
                  .class(styles.presetFormButton)
                  .attr('data-wb-preset-cancel', '')
                  .on('click', wrap(LayoutMessage.CancelledPresetForm()))
                  .children('Cancel'),
                h.button
                  .attr('type', 'submit')
                  .class(styles.presetFormButton)
                  .disabled(model.presetName.trim() === '')
                  .attr('data-wb-preset-save', '')
                  .children(renaming ? 'Rename' : 'Save'),
              ),
            ),
        ]
      }
      return [
        h.p
          .class(styles.menuHeading, options.separated && styles.menuSeparated)
          .attr('aria-hidden', 'true')
          .children('Layouts'),
        ...model.presets.map((preset, index) =>
          h.button
            .attr('type', 'button')
            .attr('role', 'menuitemradio')
            .class(styles.menuItem, styles.presetRow)
            .attr('data-wb-preset', preset.name)
            // Ctrl+Alt+1…9 by place, printed here: the list loads after the menu opened and labelled its other keys.
            .attr('data-wb-keys', index < 9 ? `${appleKeys ? '⌃⌥' : 'Ctrl+Alt+'}${index + 1}` : undefined)
            .attr('data-tip', `${preset.panels} panel${preset.panels === 1 ? '' : 's'}`)
            .attr('aria-checked', String(preset.name === shown))
            .on('click', wrap(LayoutMessage.ChosePreset({ name: preset.name })))
            .children(
              h.span.class(styles.presetCheck).attr('aria-hidden', 'true').attr('data-wb-preset-check', ''),
              presetMap(shapeOf(preset)),
              h.span.class(styles.grow).children(preset.name),
            ),
        ),
        h.div.class(styles.menuSeparated),
        menuItem({ label: 'Save as new layout…', message: LayoutMessage.NamingPreset(), data: ['data-wb-preset-new', ''], icon: 'openCopy' }),
        ...(shown === null
          ? []
          : [
              menuItem({ label: `Rename “${shown}”…`, message: LayoutMessage.RenamingPreset(), data: ['data-wb-preset-rename', ''], icon: 'rename' }),
              menuItem({ label: `Revert “${shown}” to saved`, message: LayoutMessage.RevertedPreset(), data: ['data-wb-preset-revert', ''], icon: 'revert' }),
              menuItem({ label: `Delete “${shown}”`, message: LayoutMessage.DeletedPreset(), data: ['data-wb-preset-delete', ''], icon: 'remove' }).attr(
                'data-wb-danger',
                '',
              ),
            ]),
        h.div.class(styles.menuSeparated),
        // JetBrains' Window › Layouts wording (round 44 council: "Reset to default arrangement" read long).
        menuItem({ label: 'Restore default layout', message: LayoutMessage.ResetLayout(), data: ['data-wb-reset', ''], icon: 'reset' }),
      ]
    }

    /**
     * The layout part's status bar items (`part: 'status'`): a quiet chip naming the shown layout, whose menu is the
     * layouts section of the group menu (VS Code's status bar items, JetBrains' layout list).
     */
    const statusView = () => {
      const open = model.menu === layoutsMenu
      const name = model.preset ?? 'Layout'
      return h.div
        .class(styles.statusItems)
        .attr('data-wb-status', '')
        .children(
          h.div.class(styles.statusAnchor).children(
            h.button
              .attr('type', 'button')
              .class(styles.statusChip)
              .attr('data-wb-layout-chip', model.preset ?? '')
              .attr('aria-haspopup', 'menu')
              .attr('aria-expanded', String(open))
              .attr('aria-label', model.preset === null ? 'Layouts' : `Layout: ${model.preset}`)
              .attr('data-tip', model.phone ? undefined : 'Layouts')
              .on('click', wrap(LayoutMessage.ToggledMenu({ menu: layoutsMenu })))
              .children(menuIcon('layout'), h.span.class(styles.grow).children(name)),
            open &&
              h.div
                .attr('role', 'menu')
                .class(styles.menu)
                .onMount(PlaceMenu())
                .attr('aria-label', 'Layouts')
                .children(presetItems({ separated: false })),
          ),
          bottomStatus(),
        )
    }

    /**
     * The bottom panel's status item (VS Code's Toggle Panel, iTerm's hotkey window): its views' count, Hide or show on a
     * press, and a dot that flashes while a hidden view reported a failure (a terminal whose shell exited non-zero).
     */
    const bottomStatus = () => {
      const bottom = Layouts.bottomOf(model.layout)
      const group = bottom.group === null ? undefined : model.layout.groups[bottom.group]
      if (group === undefined || model.phone) return null
      const alerted = group.panels.filter(panel => model.alerts.includes(panel))
      const titles = group.panels.flatMap(id => {
        const panel = model.layout.panels[id]
        return panel === undefined ? [] : [titleOf(panel)]
      })
      const label = `${bottom.collapsed ? 'Show' : 'Hide'} the bottom panel (${titles.join(', ')})${alerted.length > 0 ? ': one needs a look' : ''}`
      return h.button
        .attr('type', 'button')
        .class(styles.statusChip)
        .attr('data-wb-bottom-chip', '')
        .attr('aria-pressed', String(!bottom.collapsed))
        .attr('aria-label', label)
        .attr('data-alert', alerted.length > 0 ? '' : undefined)
        .attr('data-tip', `${bottom.collapsed ? 'Show' : 'Hide'} panel (Ctrl+Alt+J)`)
        .on('click', wrap(LayoutMessage.ToggledBottom()))
        .children(
          glyph('panelBottom'),
          h.span.children(String(group.panels.length)),
          alerted.length > 0 && h.span.class(styles.alertDot).attr('aria-hidden', 'true'),
        )
    }

    const groupMenu = (group: Group, floating: boolean): ReadonlyArray<Out> => {
      const menuKey = `menu:${group.id}`
      const tabsKey = `tabs:${group.id}`
      const open = model.menu
      const kinds = registry.kinds()
      const items: ReadonlyArray<Out> =
        open === menuKey
          ? [
              ...groupActions
                .filter(item => item.floating === undefined || item.floating === floating)
                .filter(offers(model.layout.panels[group.active]))
                .filter(item => item.action !== 'toBottom' || Layouts.bottomOf(model.layout).group !== group.id)
                .map(item => {
                  const restores = item.action === 'maximize' && model.layout.maximized === group.id
                  return menuItem({
                    label: restores ? 'Restore' : item.title,
                    message: LayoutMessage.ChoseGroupAction({ group: group.id, action: item.action }),
                    data: ['data-wb-action', item.action],
                    icon: restores ? 'restore' : item.action,
                  })
                }),
              // Every registered kind, plugins' included: the "new tab" chooser lives in the group's menu.
              ...kinds.map(kind =>
                h.button
                  .attr('type', 'button')
                  .attr('role', 'menuitem')
                  .class(styles.menuItem, kind === kinds[0] && styles.menuSeparated)
                  .attr('data-wb-open-kind', kind.id)
                  .on('click', wrap(LayoutMessage.OpenedPanel({ kind: kind.id, params: {}, to: { _tag: 'Center', group: group.id } })))
                  .children(
                    kind.icon !== undefined && h.span.class(styles.icon).attr('aria-hidden', 'true').children(h.span.class(kind.icon)),
                    `New ${kind.title}`,
                  ),
              ),
              ...presetItems({ separated: true }),
            ]
          : open === tabsKey
            ? tabItems(
                group.panels.flatMap(id => {
                  const panel = model.layout.panels[id]
                  return panel === undefined ? [] : [panel]
                }),
                group.active,
              )
            : []
      return [
        h.button
          .attr('type', 'button')
          .class(styles.iconButton)
          .attr('aria-label', `All tabs (${group.panels.length})`)
          .attr('aria-haspopup', 'menu')
          .attr('aria-expanded', String(open === tabsKey))
          .attr('data-wb-tabs-menu', group.id)
          .on('click', wrap(LayoutMessage.ToggledMenu({ menu: tabsKey })))
          .children(glyph('tabs')),
        h.button
          .attr('type', 'button')
          .class(styles.iconButton)
          .attr('aria-label', 'Split right')
          .attr('data-wb-split', group.id)
          .on('click', wrap(LayoutMessage.ChoseGroupAction({ group: group.id, action: 'splitRight' })))
          .children(glyph('split')),
        h.button
          .attr('type', 'button')
          .class(styles.iconButton)
          .attr('aria-label', 'Group actions')
          .attr('aria-haspopup', 'menu')
          .attr('aria-expanded', String(open === menuKey))
          .attr('data-wb-menu', group.id)
          .on('click', wrap(LayoutMessage.ToggledMenu({ menu: menuKey })))
          .children(glyph('more')),
        items.length === 0
          ? null
          : h.div
              .attr('role', 'menu')
              .class(styles.menu)
              .onMount(PlaceMenu())
              .attr('aria-label', open === menuKey ? 'Group actions' : 'All tabs')
              .children(items),
      ]
    }

    /** The rail's width: the folded left area's track. */
    const railWidth = 60
    /**
     * The left area's head, folded: the rail keeps its show button, and the compact group (Back, Forward, the places
     * walked, New thread, the palette) leads the stage's top-left strip, so its tabs start right after it and take the
     * width the open area used to reserve (owner r-y3).
     */
    const leftDock = Layouts.docksOf(model.layout).left
    const leftShown = leftDock.group === null ? undefined : model.layout.groups[leftDock.group]
    const leftFolded = leftShown === undefined || leftDock.collapsed || model.layout.panels[leftShown.active] === undefined
    const stageLead = leftFolded ? (inputs.dockTop?.('left', { collapsed: true })?.lead ?? null) : null
    /** The group whose strip sits in the stage's top-left corner: the first leaf, or the maximized group. */
    const firstLeaf = (node: SplitNode): string => {
      if (node._tag === 'Leaf') return node.group
      const first = node.children[0]
      return first === undefined ? '' : firstLeaf(first.node)
    }
    const topLeftGroup = model.layout.maximized ?? (model.layout.root === null ? null : firstLeaf(model.layout.root))

    const groupView = (
      group: Group,
      placement: {
        readonly floating?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
        readonly maximized?: boolean
        /** The bottom dock's group: its strip ends with Maximize or Restore, and Hide. */
        readonly bottom?: { readonly maximized: boolean }
      },
    ): Out => {
      const panel = model.layout.panels[group.active]
      const floating = placement.floating
      const titleRow = panel === undefined ? undefined : titleActionsOf(panel, actionBudget.title)
      const header = h.div
        .class(styles.header)
        // VS Code's empty tab bar: a right click beside the tabs opens the group's menu, never the browser's.
        .on('contextmenu', () => wrap(LayoutMessage.ToggledMenu({ menu: `menu:${group.id}` })), { preventDefault: true })
        // VS Code's empty tab bar: a right click beside the tabs opens the group's menu, never the browser's.
        .on('contextmenu', () => wrap(LayoutMessage.ToggledMenu({ menu: `menu:${group.id}` })), { preventDefault: true })
      return h.section
        .key(group.id)
        .class(styles.group)
        .attr('data-wb-group', group.id)
        .attr('data-active-group', String(model.layout.active === group.id))
        .attr('data-wb-floating', floating === undefined ? undefined : '')
        .style(
          floating === undefined
            ? {}
            : { left: `${floating.x * 100}%`, top: `${floating.y * 100}%`, width: `${floating.width * 100}%`, height: `${floating.height * 100}%` },
        )
        .attr('data-maximized', placement.maximized === true ? '' : undefined)
        .attr('aria-label', panel === undefined ? 'Empty group' : `${titleOf(panel)} group`)
        .on('pointerdown', () => (model.layout.active === group.id ? undefined : wrap(LayoutMessage.FocusedGroup({ group: group.id }))))
        .children(
          (floating === undefined
            ? header
            : header.on('pointerdown', pointer =>
                pointer.button === 0 ? wrap(LayoutMessage.PressedFloating({ group: group.id, x: pointer.x, y: pointer.y })) : undefined,
              )
          ).children(
            // Folded, the compact group leads the top-left strip: what used to be a padding that pushed the tabs past the
            // open sidebar's width.
            ...(stageLead !== null && floating === undefined && group.id === topLeftGroup ? [stageLead] : []),
            h.div
              .class(styles.stripArea)
              .attr('data-wb-strip', group.id)
              .children(
                h.div
                  .attr('role', 'tablist')
                  .class(styles.strip)
                  .attr('data-wb-tabs', group.id)
                  .attr('aria-label', 'Tabs')
                  .style({ position: 'relative' })
                  .children(
                    group.panels.flatMap(id => {
                      const entry = model.layout.panels[id]
                      return entry === undefined ? [] : [tab(group, entry)]
                    }),
                  ),
                inputs.newTab !== false && newTabButton(group, false),
              ),
            h.div
              .class(styles.actions)
              .on('pointerdown', focusOnly(group.id))
              .children(groupMenu(group, floating !== undefined), placement.bottom !== undefined && bottomControls(placement.bottom)),
          ),
          h.div
            .attr('role', 'tabpanel')
            .attr('id', `wb-panel-${group.id}`)
            .class(styles.body)
            .attr('aria-labelledby', `wb-tab-${group.active}`)
            .attr('data-wb-body', group.active)
            // The kind the body draws: what a page reader (Inspect's picker) names when a press lands in no slot item.
            .attr('data-wb-kind', panel?.kind)
            .attr('data-wb-title-room', titleRow?.room)
            // A panel page's header grip starts the tab gesture; a tile marked `data-grip="<kind>"` is a panel source (PP1).
            .on('pointerdown', pointer => {
              const kind = document.elementFromPoint(pointer.x, pointer.y)?.closest('[data-grip]')?.getAttribute('data-grip')
              if (!kind) return undefined
              return kind === 'tab'
                ? wrap(LayoutMessage.PressedTab({ panel: group.active, x: pointer.x, y: pointer.y, button: pointer.button }))
                : wrap(LayoutMessage.PressedSource({ source: { kind, params: {} }, x: pointer.x, y: pointer.y }))
            })
            .children(titleRow?.view ?? null, panel !== undefined && keyedBody(panel), overlayFor(group)),
        )
    }

    /**
     * The bottom panel's own controls, as VS Code's Panel draws them: Maximize (it fills the stage) or Restore, then Hide
     * (it goes away whole; the same toggle, its status item or Ctrl+Alt+J brings it back as it was).
     */
    const bottomControls = (bottom: { readonly maximized: boolean }): ReadonlyArray<Out> => [
      h.button
        .attr('type', 'button')
        .class(styles.iconButton)
        .attr('data-wb-bottom-maximize', '')
        .attr('aria-pressed', String(bottom.maximized))
        .attr('aria-label', bottom.maximized ? 'Restore the bottom panel' : 'Maximize the bottom panel')
        .attr('data-tip', model.phone ? undefined : bottom.maximized ? 'Restore panel size' : 'Maximize panel size')
        .on('click', wrap(LayoutMessage.MaximizedBottom()))
        .children(glyph(bottom.maximized ? 'restore' : 'maximize')),
      h.button
        .attr('type', 'button')
        .class(styles.iconButton)
        .attr('data-wb-bottom-hide', '')
        .attr('aria-label', 'Hide the bottom panel')
        .attr('data-tip', model.phone ? undefined : 'Hide panel (Ctrl+Alt+J)')
        .on('click', wrap(LayoutMessage.ToggledBottom()))
        .children(glyph('close')),
    ]

    /** The area under the stage: its top edge resizes it, its group draws like any other with Maximize and Hide. */
    const bottomView = (): Out => {
      const bottom = Layouts.bottomOf(model.layout)
      const group = bottom.group === null ? undefined : model.layout.groups[bottom.group]
      if (group === undefined) return null
      const active = model.gesture.value === 'resizing' && model.gesture.context.path[0] === -5
      const maximized = bottom.maximized === true
      // Hidden, it stays drawn out of sight: its views keep their state (a terminal its scroll) for when it shows again.
      return h.div
        .key('bottom')
        .class(styles.bottom)
        .attr('data-wb-bottom', '')
        .attr('data-collapsed', String(bottom.collapsed))
        .attr('data-maximized', maximized ? '' : undefined)
        .attr('aria-hidden', bottom.collapsed ? 'true' : undefined)
        .style(bottom.collapsed || maximized ? {} : { height: `${bottom.height}px` })
        .children(
          !(bottom.collapsed || maximized) &&
            h.div
              .attr('role', 'separator')
              .class(styles.splitterColumn)
              .attr('tabindex', '0')
              .attr('data-wb-bottom-splitter', '')
              .attr('data-active', String(active))
              .attr('aria-orientation', 'horizontal')
              .attr('aria-valuenow', String(bottom.height))
              .attr('aria-label', 'Resize the bottom panel')
              .on('pointerdown', pointer => (pointer.button === 0 ? wrap(LayoutMessage.PressedBottomSplitter({ x: pointer.x, y: pointer.y })) : undefined))
              .on(
                'keydown',
                key => {
                  const step = key.shift ? 64 : 16
                  if (key.key === 'ArrowUp') return wrap(LayoutMessage.ResizedBottom({ height: bottom.height + step }))
                  if (key.key === 'ArrowDown') return wrap(LayoutMessage.ResizedBottom({ height: bottom.height - step }))
                  return undefined
                },
                { preventDefault: true },
              ),
          groupView(group, { bottom: { maximized } }),
        )
    }

    const splitter = (branch: Branch, path: ReadonlyArray<number>, index: number): Out => {
      const before = branch.children[index]?.size ?? 0
      const active = model.gesture.value === 'resizing' && pathKey(model.gesture.context.path) === pathKey(path) && model.gesture.context.index === index
      const [less, more] = branch.orientation === 'row' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
      return h.div
        .attr('role', 'separator')
        .class(branch.orientation === 'row' ? styles.splitterRow : styles.splitterColumn)
        .attr('tabindex', '0')
        .attr('data-wb-splitter', `${pathKey(path)}:${index}`)
        .attr('data-active', String(active))
        .attr('aria-orientation', branch.orientation === 'row' ? 'vertical' : 'horizontal')
        .attr('aria-valuenow', String(Math.round(before * 100)))
        .attr('aria-valuemin', '5')
        .attr('aria-valuemax', '95')
        .attr('aria-label', 'Resize')
        .on('pointerdown', pointer => (pointer.button === 0 ? wrap(LayoutMessage.PressedSplitter({ path, index, x: pointer.x, y: pointer.y })) : undefined))
        .on(
          'keydown',
          key => {
            const step = key.shift ? 0.1 : 0.02
            if (key.key === less) return wrap(LayoutMessage.NudgedSplitter({ path, index, delta: -step }))
            if (key.key === more) return wrap(LayoutMessage.NudgedSplitter({ path, index, delta: step }))
            if (key.key === 'Enter') return wrap(LayoutMessage.EqualizedSplitter({ path }))
            return undefined
          },
          { preventDefault: true },
        )
    }

    const node = (current: SplitNode, path: ReadonlyArray<number>): Out => {
      if (current._tag === 'Leaf') {
        const group = model.layout.groups[current.group]
        return group === undefined ? null : groupView(group, {})
      }
      return h.div
        .class(styles.branch)
        .attr('data-wb-branch', pathKey(path))
        .attr('data-orientation', current.orientation)
        .children(
          current.children.flatMap((child, index) => [
            ...(index === 0 ? [] : [splitter(current, path, index - 1)]),
            h.div
              .class(styles.child)
              .style({ flex: `${child.size} 1 0px` })
              .children(node(child.node, [...path, index])),
          ]),
        )
    }

    /** What is dragged: a tab, or a panel dragged in from outside the layout (`source`, which has no id yet). */
    const draggedTitle = (): string | undefined => {
      const context = model.gesture.context
      if (model.gesture.value !== 'dragging') return undefined
      const panel = context.panel === null ? undefined : model.layout.panels[context.panel]
      if (panel !== undefined) return titleOf(panel)
      const source = context.source
      return source === null ? undefined : (source.title ?? kindLook(source.kind)?.title ?? source.kind)
    }

    const ghost = (): Out => {
      const context = model.gesture.context
      const title = draggedTitle()
      if (title === undefined) return null
      const copy = copying()
      return h.div
        .class(styles.ghost)
        .attr('data-wb-ghost', context.panel ?? 'source')
        .attr('data-copy', copy ? '' : undefined)
        .style({ left: `${context.x}px`, top: `${context.y}px` })
        .children(copy && h.span.class(styles.ghostCopy).attr('data-wb-ghost-copy', '').children(glyph('plus')), title)
    }

    const dragTarget = () => (model.gesture.value === 'dragging' ? model.gesture.context.target : null)
    /** A tab dragged with the copy key held: its drop opens a second instance instead of moving it. */
    const copying = () => model.gesture.value === 'dragging' && model.gesture.context.copy && model.gesture.context.panel !== null

    /** Where a dragged tab would enter `group`'s rail list: its dock's rail drop (the dock's own group) or its strip. */
    const railInsertAt = (side: 'left' | 'right', group: Group): number | undefined => {
      const target = dragTarget()
      if (target?._tag === 'Dock' && target.section === undefined && target.side === side && Layouts.docksOf(model.layout)[side].group === group.id)
        return target.index
      return target?._tag === 'Tab' && target.group === group.id ? target.index : undefined
    }

    /** One rail item: the dock's tab, drawn as an icon over a short label; a press starts a drag, a click shows or collapses. */
    const railItem = (side: 'left' | 'right', group: Group, panel: Panel): Out => {
      const title = titleOf(panel)
      const collapsed = Layouts.docksOf(model.layout)[side].collapsed
      const selected = group.active === panel.id && !collapsed
      const position = group.panels.indexOf(panel.id)
      const target = dragTarget()
      const foldTarget = target?._tag === 'Folder' && target.side === side && target.onto === panel.id
      const at = railInsertAt(side, group)
      const last = at === group.panels.length && position === group.panels.length - 1 ? 'after' : undefined
      const insert = at === position ? 'before' : last
      // Named in the shell's tooltip (DSH's, as on the rail foot), since the label under the icon truncates.
      return h.div
        .key(panel.id)
        .attr('role', 'tab')
        .attr('id', `wb-tab-${panel.id}`)
        .attr('data-wb-tab', panel.id)
        .attr('data-wb-rail-item', panel.id)
        .attr('data-wb-rail-at', String(position))
        .class(styles.railItem)
        .attr('aria-selected', String(selected))
        .attr('aria-controls', `wb-panel-${group.id}`)
        .attr('data-insert', foldTarget ? undefined : insert)
        .attr('data-fold-target', String(foldTarget))
        .attr('tabindex', group.active === panel.id ? '0' : '-1')
        .attr('data-tip', title)
        .attr('data-tip-when', 'cut')
        .attr('data-tip-side', side === 'left' ? 'right' : 'left')
        .on('pointerdown', pointer =>
          wrap(LayoutMessage.PressedTab({ panel: panel.id, x: pointer.x, y: pointer.y, button: pointer.pointerType === 'mouse' ? pointer.button : 0 })),
        )
        .on('click', click =>
          // ⌘- or Ctrl-click opens the view again as a tab of the main area, the rail's own tab staying (Linear's Open
          // in a new tab); a plain click shows it, or folds the dock it already shows.
          click.meta || click.ctrl ? wrap(LayoutMessage.CopiedTab({ panel: panel.id })) : wrap(LayoutMessage.ClickedRail({ panel: panel.id })),
        )
        .attr('aria-haspopup', 'menu')
        .attr('aria-expanded', String(tabMenuOpen(panel)))
        .on('contextmenu', () => tabMenu(panel), { preventDefault: true })
        .on(
          'keydown',
          key => {
            if (keyedMenu(key)) return tabMenu(panel)
            // ⌘/Ctrl+Enter is the click's Open in a new tab, for a keyboard (the rail item is a tab, so plain Enter shows).
            if ((key.ctrl || key.meta) && key.key === 'Enter') return wrap(LayoutMessage.CopiedTab({ panel: panel.id }))
            if (key.ctrl || key.alt || key.meta) return undefined
            const neighbour =
              key.key === 'ArrowDown'
                ? group.panels[position + 1]
                : key.key === 'ArrowUp'
                  ? group.panels[position - 1]
                  : tabNeighbour(key.key, group.panels, position)
            if (neighbour !== undefined) return wrap(LayoutMessage.ActivatedTab({ panel: neighbour }))
            if (key.key === 'Delete') return wrap(LayoutMessage.ClosedTab({ panel: panel.id }))
            if (key.key === 'Enter' || key.key === ' ') return wrap(LayoutMessage.ClickedRail({ panel: panel.id }))
            return undefined
          },
          { preventDefault: true },
        )
        .children(
          h.span
            .class(styles.railIcon)
            .attr('aria-hidden', 'true')
            .children(h.span.class(kindLook(panel.kind)?.icon ?? glyphs.sidebar)),
          h.span.class(styles.railLabel).children(shownTitle(panel)),
          // No remove × in the tile: a hover × took loose clicks meant to open it (owner, 2026-12-13). Hide from rail
          // is in the icon's menu (right-click, long-press, Shift+F10), and the shell's toast undoes it.
          badgeOf(panel, 'rail'),
        )
    }

    /** A panel the rail draws: open, and not one the host says cannot open. */
    const drawable = (id: string): Panel | undefined => {
      const panel = model.layout.panels[id]
      return panel === undefined || inputs.unavailable?.(panel) !== undefined ? undefined : panel
    }

    const membersOf = (side: 'left' | 'right', folder: RailFolder): ReadonlyArray<Panel> => {
      const hidden = Layouts.docksOf(model.layout)[side].hidden ?? []
      return folder.panels.flatMap(id => (hidden.includes(id) ? [] : (drawable(id) ?? [])))
    }

    /** A folder's name: its own once renamed, else its first view's (iOS names a new folder after what it holds). */
    const fallbackTitle = (members: ReadonlyArray<Panel>) => {
      const first = members[0]
      return first === undefined ? 'Folder' : titleOf(first)
    }

    /**
     * The folder's views' counts on its tile (owner round 31; macOS Dock folders, iOS folders): one counting view lends its
     * pill and tone; several draw one neutral pill, a dot per view in its tone (most urgent first), then the total.
     */
    const folderBadge = (folder: RailFolder, members: ReadonlyArray<Panel>): Out => {
      const counts = members.flatMap(panel => {
        const badge = inputs.badge?.(panel)
        return badge === undefined || badge.count <= 0 ? [] : [badge]
      })
      const count = counts.reduce((sum, badge) => sum + badge.count, 0)
      const [only] = counts
      if (only === undefined) return null
      const pill = h.span.class(CountBadge.pill, styles.railBadge).attr('data-wb-badge', folder.id)
      if (counts.length === 1) return pill.attr('data-tone', only.tone).children(CountBadge.text(count))
      const tones = counts.map(badge => badge.tone).toSorted((a, b) => (a === b ? 0 : a === 'danger' ? -1 : 1))
      return pill
        .attr('data-mixed', '')
        .attr('aria-label', `${count} in ${counts.length} views`)
        .children(
          ...tones.slice(0, CountBadge.dotsShown).map(tone => h.span.class(CountBadge.dot).attr('data-wb-badge-dot', tone).attr('aria-hidden', 'true')),
          CountBadge.text(count),
        )
    }

    /** A rail popover: drawn in the top layer beside its anchor, its contents from the lazy chunk once loaded. */
    /**
     * A rail popover on the kit's Popover, the page's one popover (golden rule 15): beside the control that opened it, a
     * press outside or Escape closes it and gives that control the focus back. The kit part comes with the popovers'
     * lazy chunk, fetched the first time one opens, so a page whose rail nobody opens carries none of it.
     */
    const railPopover = (options: {
      readonly id: string
      readonly label: string
      readonly data: readonly [string, string]
      /** The control that opens it: it names the popover in its `aria-controls`, so the kit counts a press on it as its own. */
      readonly trigger: string
      readonly side: 'left' | 'right'
      readonly open: boolean
      readonly contents: (inputs: RailPopoverInputs<M, Hosted<R> | RV>, popovers: RailPopoversModule) => ReadonlyArray<Out>
    }): Out => {
      const popovers = loadedPopovers(model)
      if (popovers === undefined) return options.open ? h.span.attr('aria-busy', 'true').onMount(ShowRailPopovers().pipe(Mount.map(wrap))) : h.span([])
      return popovers.popover(popoverInputs, { ...options, contents: options.open ? options.contents(popoverInputs, popovers) : [] })
    }

    const popoverInputs: RailPopoverInputs<M, Hosted<R> | RV> = {
      h,
      model,
      wrap,
      messages: LayoutMessage,
      kinds: registry.kinds(),
      focusedThreadId: inputs.focusedThreadId ?? '',
      iconOf: kind => (kind === undefined ? undefined : kindLook(kind)?.icon) ?? glyphs.sidebar,
      folderIcons: inputs.folderIcons ?? [],
      titleOf,
      badgeOf: panel => badgeOf(panel, 'rail'),
      menuItem,
      classes: {
        menuItem: styles.menuItem,
        icon: styles.icon,
        grow: styles.grow,
        railIcon: styles.railIcon,
        railLabel: styles.railLabel,
        heading: styles.menuHeading,
        chevron: glyphs.tabs,
        folderStack: styles.folderStack,
        folderMini: styles.folderMini,
      },
    }

    /** The icon a folder picked, when the host still declares it; otherwise its tile previews its views. */
    const glyphOf = (folder: RailFolder) => (folder.icon === undefined ? undefined : inputs.folderIcons?.find(each => each.name === folder.icon)?.icon)

    /** A folder on the rail: its icon, or a small stack of its views' icons, over its name; a click opens it, a drop adds to it. */
    const folderTile = (side: 'left' | 'right', group: Group, folder: RailFolder): Out => {
      const members = membersOf(side, folder)
      const fallback = fallbackTitle(members)
      const title = folder.name === '' ? fallback : folder.name
      const menuKey = `folder:${folder.id}`
      const open = model.menu === menuKey
      const target = dragTarget()
      const foldTarget =
        target?._tag === 'Folder' && target.index === undefined && target.side === side && (target.onto === folder.id || folder.panels.includes(target.onto))
      const first = group.panels.findIndex(id => folder.panels.includes(id))
      const toggle = wrap(LayoutMessage.ToggledMenu({ menu: menuKey }))
      const collapsed = Layouts.docksOf(model.layout)[side].collapsed
      return h.div
        .key(folder.id)
        .attr('role', 'tab')
        .attr('id', `wb-folder-${folder.id}`)
        .attr('data-wb-rail-item', folder.id)
        .attr('data-wb-rail-folder', folder.id)
        .attr('data-wb-rail-at', String(first === -1 ? group.panels.length : first))
        .class(styles.railItem)
        .attr('aria-selected', String(members.some(panel => panel.id === group.active) && !collapsed))
        .attr('aria-haspopup', 'dialog')
        .attr('aria-expanded', String(open))
        .attr('aria-controls', `wb-folder-popover-${folder.id}`)
        .attr('data-fold-target', String(foldTarget))
        .attr('tabindex', '0')
        .attr('data-tip', `${title} · ${members.length} views`)
        .attr('data-tip-side', side === 'left' ? 'right' : 'left')
        .on('click', toggle)
        .on('dblclick', wrap(LayoutMessage.RenamingFolder({ folder: folder.id })))
        .on('contextmenu', () => toggle, { preventDefault: true })
        .on(
          'keydown',
          key => {
            if (key.key === 'F2') return wrap(LayoutMessage.RenamingFolder({ folder: folder.id }))
            if (key.key === 'Enter' || key.key === ' ') return toggle
            return undefined
          },
          { preventDefault: true },
        )
        .children(
          glyphOf(folder) === undefined
            ? h.span
                .class(styles.folderStack)
                .attr('aria-hidden', 'true')
                .attr('data-wb-folder-preview', folder.id)
                .children(members.slice(0, 4).map(panel => h.span.class(styles.folderMini).children(h.span.class(popoverInputs.iconOf(panel.kind)))))
            : h.span
                .class(styles.railIcon)
                .attr('aria-hidden', 'true')
                .attr('data-wb-folder-glyph', folder.icon)
                .children(h.span.class(glyphOf(folder) ?? '')),
          h.span.class(styles.railLabel).attr('data-wb-folder-label', folder.id).children(title),
          folderBadge(folder, members),
          railPopover({
            id: `wb-folder-popover-${folder.id}`,
            label: title,
            data: ['data-wb-folder-popover', folder.id],
            trigger: `wb-folder-${folder.id}`,
            side,
            open,
            contents: (lent, popovers) => popovers.folderContents(lent, { side, group, folder, members, fallback, collapsed }),
          }),
        )
    }

    /** The rail's `+`: its compact list of views (Raycast's, Arc's); a phone's switcher has the same button, as a sheet. */
    const railAddButton = (side: 'left' | 'right'): Out | null => {
      if (inputs.newTab === false) return null
      const menuKey = `add:${side}`
      const open = model.menu === menuKey
      const dock = Layouts.docksOf(model.layout)[side]
      const tabs = dock.group === null ? [] : (model.layout.groups[dock.group]?.panels ?? [])
      const onRail = tabs.flatMap(id => model.layout.panels[id]?.kind ?? [])
      return h.div.class(styles.contents).children(
        h.button
          .attr('type', 'button')
          .attr('id', `wb-rail-add-button-${side}`)
          .class(styles.newTab)
          .attr('data-wb-rail-add', side)
          .attr('aria-label', 'Add to the sidebar')
          .attr('data-tip', model.phone ? undefined : 'Add to the sidebar')
          .attr('data-tip-side', 'right')
          .attr('aria-haspopup', 'dialog')
          .attr('aria-expanded', String(open))
          .attr('aria-controls', `wb-rail-add-${side}`)
          .on('click', wrap(LayoutMessage.ToggledMenu({ menu: menuKey })))
          .on('keydown', key => (keyedMenu(key) ? wrap(LayoutMessage.ToggledMenu({ menu: menuKey })) : undefined), { preventDefault: true })
          .children(glyph('plus')),
        railPopover({
          id: `wb-rail-add-${side}`,
          label: 'Add to the sidebar',
          data: ['data-wb-rail-add-popover', side],
          trigger: `wb-rail-add-button-${side}`,
          side,
          open,
          contents: (lent, popovers) => popovers.addContents(lent, { side, end: tabs.length, onRail, tabs }),
        }),
      )
    }

    /** A host's foot launcher dropped on a rail section (HTML drag, `Rails.launcherDrag`): it moves to that section. */
    const launcherDrop = (side: 'left' | 'right', section: 'top' | 'foot') => (drop: { readonly data: Record.ReadonlyRecord<string, string> }) => {
      const item = drop.data[Rails.launcherDrag]
      return item === undefined || item === '' ? undefined : wrap(LayoutMessage.EditedRail({ edit: { _tag: 'SetSection', item, section, side } }))
    }

    /** The end of the rail's top section: the host's lifted foot launchers. */
    const railTopZone = (side: 'left' | 'right'): Out => {
      const top = inputs.railTop?.(side, Rail.liftedOf(Layouts.docksOf(model.layout)[side])) ?? null
      return h.div.class(styles.railItems).attr('data-wb-rail-top-zone', side).children(top)
    }

    /**
     * The rail's foot: the views kept there (dragged down, VS Code's Accounts and Manage), then the host's foot items. A
     * view dragged over it lands there; a launcher dropped on it goes back from the top.
     */
    const railFootZone = (side: 'left' | 'right', group: Group | undefined, foot: Out, targeted: boolean): Out => {
      const panels =
        group === undefined
          ? []
          : Rail.footOf(Layouts.docksOf(model.layout)[side]).flatMap(id => {
              const panel = drawable(id)
              return panel === undefined ? [] : [railItem(side, group, panel)]
            })
      return h.div
        .class(styles.railFoot)
        .attr('data-wb-rail-foot-zone', side)
        .attr('data-target', String(targeted))
        .dropTarget({ accepts: [Rails.launcherDrag], dropEffect: 'move' })
        .on('drop', launcherDrop(side, 'foot'))
        .children(
          panels.length !== 0 &&
            h.div.attr('role', 'tablist').class(styles.railItems).attr('aria-orientation', 'vertical').attr('aria-label', 'Rail foot').children(panels),
          foot,
        )
    }

    /** A stacked dock's second group on the rail: its tabs after a hairline, without folders (they are the dock's group's). */
    const stackedRail = (side: 'left' | 'right', group: Group, shown: Panel): ReadonlyArray<Out> => [
      h.div.class(styles.railDivider).attr('data-wb-rail-divider', '').attr('role', 'presentation'),
      h.div
        .attr('role', 'tablist')
        .class(styles.railItems)
        .attr('aria-orientation', 'vertical')
        .attr('aria-label', `${side === 'left' ? 'Left sidebar' : 'Right sidebar'}, ${titleOf(shown)}`)
        .attr('data-wb-rail-stacked', group.id)
        .children(
          group.panels.flatMap(id => {
            const panel = model.layout.panels[id]
            return panel === undefined ? [] : [railItem(side, group, panel)]
          }),
        ),
    ]

    /** One group of a dock's list: its header (title, menu, the hide button on the top one) over its shown panel. */
    const dockPane = (options: {
      readonly side: 'left' | 'right'
      readonly group: Group
      readonly shown: Panel
      readonly top: boolean
      readonly size: number
      readonly stacked: boolean
      readonly hideButton: boolean
    }): Out => {
      const { side, group, shown } = options
      const title = titleOf(shown)
      const menuKey = `menu:${group.id}`
      const panelActions = actionsOf(shown, actionBudget.dock)
      return h.section
        .key(group.id)
        .class(styles.dockPane)
        .style({ flex: `${options.size} 1 0px` })
        .attr('data-wb-dock', side)
        .attr('data-wb-group', group.id)
        .attr('data-wb-dock-stacked', options.stacked ? '' : undefined)
        .attr('data-wb-dock-pane', options.top ? 'top' : 'bottom')
        .attr('data-active-group', String(model.layout.active === group.id))
        .attr('aria-label', `${title} sidebar`)
        .on('pointerdown', () => (model.layout.active === group.id ? undefined : wrap(LayoutMessage.FocusedGroup({ group: group.id }))))
        .children(
          h.div
            .class(styles.dockHeader)
            .attr('data-wb-dock-header', side)
            // JetBrains' tool-window title: a right click opens the sidebar's own menu, Hide the sidebar in it (its rail icon's
            // own menu and × hide the view from the rail).
            .on('contextmenu', () => wrap(LayoutMessage.ToggledMenu({ menu: menuKey })), { preventDefault: true })
            .children(
              h.span
                .class(styles.dockHandle, grabHandle)
                .attr('data-wb-dock-handle', '')
                .attr('aria-hidden', 'true')
                .on('pointerdown', pointer =>
                  pointer.button === 0 ? wrap(LayoutMessage.PressedTab({ panel: shown.id, x: pointer.x, y: pointer.y, button: 0 })) : undefined,
                )
                .children(h.span.class(gripGlyph).attr('data-grip-glyph', ''), inputs.tabLabel?.(shown) ?? h.span.class(styles.grow).children(title)),
              h.div.class(styles.actions).children(
                panelActions.shown.map(actionButton),
                h.button
                  .attr('type', 'button')
                  .class(styles.iconButton)
                  .attr('aria-label', 'Sidebar actions')
                  .attr('aria-haspopup', 'menu')
                  .attr('aria-expanded', String(model.menu === menuKey))
                  .attr('data-wb-menu', group.id)
                  .on('click', wrap(LayoutMessage.ToggledMenu({ menu: menuKey })))
                  .children(glyph('more')),
                // The area's top bar, when there is one, owns the hide button (DSH draws one, at the top left).
                options.hideButton &&
                  h.button
                    .attr('type', 'button')
                    .class(styles.iconButton)
                    .attr('aria-label', side === 'left' ? 'Hide the left sidebar' : 'Hide the right sidebar')
                    .attr('data-tip', 'Ctrl+Alt+B')
                    .attr('data-wb-dock-toggle', side)
                    .on('click', wrap(LayoutMessage.ToggledDock({ side })))
                    .children(glyph('sidebar')),
                model.menu === menuKey &&
                  h.div
                    .attr('role', 'menu')
                    .class(styles.menu)
                    .onMount(PlaceMenu())
                    .attr('aria-label', 'Sidebar actions')
                    .children(
                      actionItems(panelActions.folded),
                      dockActions[side].filter(offers(shown)).map(item =>
                        menuItem({
                          label: item.title,
                          message: LayoutMessage.ChoseGroupAction({ group: group.id, action: item.action }),
                          data: ['data-wb-action', item.action],
                          icon: item.action,
                        }),
                      ),
                      // Collapse folds the column, its icon staying; the rail icon's own menu has Hide from rail.
                      menuItem({ label: 'Collapse', message: LayoutMessage.ToggledDock({ side }), data: ['data-wb-dock-toggle', side], icon: 'toLeft' }),
                      menuItem({
                        label: `Close ${title}`,
                        message: LayoutMessage.ClosedTab({ panel: shown.id }),
                        data: ['data-wb-action', 'closeTab'],
                        icon: 'close',
                      }),
                    ),
              ),
            ),
          h.div
            .attr('role', 'tabpanel')
            .attr('id', `wb-panel-${group.id}`)
            .class(styles.dockBody)
            .attr('aria-labelledby', `wb-tab-${group.active}`)
            .attr('data-wb-body', group.active)
            // A drop on the top or bottom band of a dock showing one group stacks a new group on that half.
            .children(keyedBody(shown), overlayFor(group, options.stacked ? undefined : side)),
        )
    }

    /** The handle between a stacked dock's two groups: a press drags it, the arrows nudge it, Enter evens it. */
    const stackSplitter = (side: 'left' | 'right', split: number): Out =>
      h.div
        .attr('role', 'separator')
        .class(styles.dockStackSplitter)
        .attr('tabindex', '0')
        .attr('data-wb-dock-stack-splitter', side)
        .attr('data-active', String(model.gesture.value === 'resizing' && model.gesture.context.path[0] === (side === 'left' ? -3 : -4)))
        .attr('aria-orientation', 'horizontal')
        .attr('aria-valuenow', String(Math.round(split * 100)))
        .attr('aria-valuemin', String(Math.round(dockSplitBounds.minimum * 100)))
        .attr('aria-valuemax', String(Math.round(dockSplitBounds.maximum * 100)))
        .attr('aria-label', `Resize the ${side} sidebar's groups`)
        .on('pointerdown', pointer => (pointer.button === 0 ? wrap(LayoutMessage.PressedDockStackSplitter({ side, x: pointer.x, y: pointer.y })) : undefined))
        .on(
          'keydown',
          key => {
            const step = key.shift ? 0.1 : 0.02
            if (key.key === 'ArrowUp') return wrap(LayoutMessage.ResizedDockStack({ side, split: split - step }))
            if (key.key === 'ArrowDown') return wrap(LayoutMessage.ResizedDockStack({ side, split: split + step }))
            return key.key === 'Enter' ? wrap(LayoutMessage.ResizedDockStack({ side, split: 0.5 })) : undefined
          },
          { preventDefault: true },
        )

    /**
     * A side area: the rail (its group's tabs, vertical; a stacked group's after a hairline) and, unless collapsed, the
     * shown panels (one per group, stacked) with a resize handle.
     */
    const dockView = (side: 'left' | 'right'): Out => {
      const dock = Layouts.docksOf(model.layout)[side]
      const group = dock.group === null ? undefined : model.layout.groups[dock.group]
      const foot = inputs.railFoot?.(side) ?? null
      const target = dragTarget()
      const footTarget = target?._tag === 'Dock' && target.section === 'foot' && target.side === side
      // An empty dock with nothing at its foot draws no rail; while a tab is dragged it is a thin drop strip at the edge.
      if (group === undefined && foot === null)
        return model.gesture.value === 'dragging'
          ? h.div
              .class(styles.dockDrop)
              .attr('data-side', side)
              .attr('data-wb-dock-side', side)
              .attr('data-target', String(target?._tag === 'Dock' && target.side === side))
              .attr('aria-hidden', 'true')
          : null
      const stack = dock.stack === undefined ? undefined : model.layout.groups[dock.stack.group]
      const stackShown = stack === undefined ? undefined : model.layout.panels[stack.active]
      const stackedItems = stack === undefined || stackShown === undefined ? [] : stackedRail(side, stack, stackShown)
      const rail = h.div
        .class(styles.rail)
        .attr('data-side', side)
        .attr('data-wb-dock-side', side)
        .attr('data-wb-rail', side)
        // A right click on the rail's free space (or its +, or its foot) opens the rail's list, hidden views first (VS Code's
        // activity-bar checklist, JetBrains' More tool windows); an empty dock's rail has no list, only no browser menu.
        .on('contextmenu', () => wrap(LayoutMessage.ToggledMenu({ menu: group === undefined ? null : `add:${side}` })), { preventDefault: true })
        // A foot launcher dropped anywhere on the rail above its foot lifts it to the top section (the foot takes its own).
        .dropTarget({ accepts: [Rails.launcherDrag], dropEffect: 'move' })
        .on('drop', launcherDrop(side, 'top'))
        // A reorder inside an open folder's popover is not a drop on the rail.
        .attr(
          'data-target',
          String(
            ((target?._tag === 'Dock' && target.section === undefined) || (target?._tag === 'Folder' && target.index === undefined)) && target.side === side,
          ),
        )
        .children(
          ...(dock.stack?.edge === 'top' ? stackedItems.toReversed() : []),
          h.div
            .attr('role', 'tablist')
            .class(styles.railItems)
            .attr('aria-orientation', 'vertical')
            .attr('aria-label', side === 'left' ? 'Left sidebar' : 'Right sidebar')
            .attr('data-wb-rail-group', group?.id)
            .attr('data-wb-rail-end', group === undefined ? undefined : String(group.panels.length))
            .children(
              group === undefined
                ? []
                : Rail.entries(Layouts.docksOf(model.layout)[side], group.panels, { hidden: 'skip' }).flatMap(entry => {
                    if (entry._tag === 'Folder') return [folderTile(side, group, entry.folder)]
                    const panel = drawable(entry.panel)
                    return panel === undefined ? [] : [railItem(side, group, panel)]
                  }),
            ),
          ...(dock.stack?.edge === 'top' ? [] : stackedItems),
          railTopZone(side),
          group !== undefined && railAddButton(side),
          inputs.railBelowAdd?.(side) ?? null,
          !(group === undefined && foot === null) && railFootZone(side, group, foot, footTarget),
        )
      const shown = group === undefined ? undefined : model.layout.panels[group.active]
      const top = inputs.dockTop?.(side, { collapsed: group === undefined || shown === undefined || dock.collapsed }) ?? null
      /** The rail and the list under the area's top bar, when the shell gives one. */
      const folded = side === 'left' && top !== null && (group === undefined || dock.collapsed || shown === undefined)
      const topped = (row: ReadonlyArray<Out>) =>
        top === null
          ? row
          : [
              h.div
                .class(styles.dockColumn)
                .attr('data-wb-dock-column', side)
                .children(
                  // Folded, the bar is the rail's cell alone: the rest of the head leads the stage's strip (owner r-y3).
                  h.div
                    .class(styles.dockTop)
                    .attr('data-wb-dock-top', side)
                    .attr('data-folded', folded ? '' : undefined)
                    .style(folded ? { width: `${railWidth}px` } : {})
                    .children(top.bar),
                  h.div.class(styles.dockRow).children(...row),
                ),
            ]
      if (group === undefined || shown === undefined || dock.collapsed)
        return h.div
          .key(`dock-${side}`)
          .class(styles.contents)
          .children(...topped([rail]))
      const panes = Layouts.dockGroups(model.layout, side).flatMap((id, index) => {
        const entry = model.layout.groups[id]
        const panel = entry === undefined ? undefined : model.layout.panels[entry.active]
        return entry === undefined || panel === undefined ? [] : [{ group: entry, shown: panel, top: index === 0 }]
      })
      const split = dock.stack?.split ?? 0.5
      const stacked = panes.length > 1
      const list = h.div
        .class(styles.dockList)
        .attr('data-wb-dock-stack', side)
        .attr('data-stacked', stacked ? '' : undefined)
        .style({ width: `${dock.width}px` })
        .children(
          ...panes.flatMap(pane => [
            pane.top ? null : stackSplitter(side, split),
            dockPane({ side, ...pane, size: stacked ? (pane.top ? split : 1 - split) : 1, stacked, hideButton: pane.top && top === null }),
          ]),
        )
      const resizing = model.gesture.value === 'resizing' && model.gesture.context.path[0] === (side === 'left' ? -1 : -2)
      const splitterView = h.div
        .attr('role', 'separator')
        .class(side === 'left' ? styles.dockSplitterLeft : styles.dockSplitter)
        .attr('tabindex', '0')
        .attr('data-wb-dock-splitter', side)
        .attr('data-active', String(resizing))
        .attr('aria-orientation', 'vertical')
        .attr('aria-valuenow', String(dock.width))
        .attr('aria-valuemin', String(dockWidthBounds.minimum))
        .attr('aria-valuemax', String(dockWidthBounds.maximum))
        .attr('aria-label', side === 'left' ? 'Resize the left sidebar' : 'Resize the right sidebar')
        .on('pointerdown', pointer => (pointer.button === 0 ? wrap(LayoutMessage.PressedDockSplitter({ side, x: pointer.x, y: pointer.y })) : undefined))
        .on(
          'keydown',
          key => {
            const step = (key.shift ? 64 : 16) * (side === 'left' ? 1 : -1)
            if (key.key === 'ArrowRight') return wrap(LayoutMessage.NudgedDock({ side, delta: step }))
            if (key.key === 'ArrowLeft') return wrap(LayoutMessage.NudgedDock({ side, delta: -step }))
            return undefined
          },
          { preventDefault: true },
        )
      return h.div
        .key(`dock-${side}`)
        .class(styles.contents)
        .children(...(side === 'left' ? [...topped([rail, list]), splitterView] : [splitterView, ...topped([list, rail])]))
    }

    const notice = (): Out => (model.notice === '' ? null : h.p.class(styles.notice).attr('role', 'status').attr('data-wb-notice', '').children(model.notice))

    /** The question a costly close asks first: its own chunk (`close-prompt.ts`), fetched the first time one asks. */
    const closePrompt = (): Out => {
      const closing = model.closing
      if (closing === null) return null
      const chunk = model.loaded.includes(closePromptKey) ? closePromptChunk : undefined
      return chunk === undefined
        ? h.span.attr('aria-busy', 'true').onMount(ShowClosePrompt().pipe(Mount.map(wrap)))
        : chunk.view({ h, closing, wrap, messages: LayoutMessage })
    }

    const phoneView = () => {
      const panels = Layouts.panelOrder(model.layout)
      const panelIds = panels.map(panel => panel.id)
      const current = Layouts.activePanel(model.layout) ?? panels[0]
      const lead = inputs.phoneLead?.(current) ?? null
      const folded = inputs.phoneFolds?.(current) === true
      // A folded switcher on a bar that names its panel keeps More panels alone: no strip, and the title takes its room.
      const strip = inputs.phoneStrip?.(current) ?? true
      const switcher = !(panels.length < 2 && lead === null)
      // The room a folded switcher takes from the bar it sits on: its tab and x (84), its 4 px gap and More panels (44),
      // its 4 px inset, and the row's 4 px gap; 52 px when only More panels stays. A bar no switcher folds onto keeps none.
      const barRoom = !switcher || !folded ? '8px' : strip ? '136px' : '52px'
      const titleRow = current === undefined ? undefined : titleActionsOf(current, actionBudget.phone)
      const shownAt = Math.max(
        0,
        panels.findIndex(panel => panel.id === current?.id),
      )
      return (
        h.section
          .class(styles.root)
          .attr('data-wb-root', '')
          .attr('data-phone', '')
          .attr('data-wb-saved', String(model.saved >= model.revision))
          .attr('aria-label', 'Panels')
          // The room the switcher takes from a panel's own bar (`thread-panel-part.ts` reads it): one place counts it.
          .style({ '--wb-panel-bar-room': barRoom })
          .children(
            h.div.class(folded ? styles.phoneFolded : styles.phone).children(
              // One panel needs no switcher (the row would only push the panel's own header down), unless the shell has
              // a lead control for it: a panel without the shell's own chrome (Usage) still gets the way back.
              switcher &&
                h.div
                  .class(folded ? styles.switcherFolded : styles.switcher)
                  .attr('data-wb-switcher', '')
                  .attr('data-wb-folded', folded ? '' : undefined)
                  .children(
                    !folded && lead !== null && h.div.class(styles.switchLead).attr('data-wb-phone-lead', '').children(lead),
                    (!folded || strip) &&
                      h.nav
                        .attr('role', 'tablist')
                        .class(folded ? styles.switchListFolded : styles.switchList)
                        .attr('aria-label', 'Open panels')
                        .children(
                          // The strip holds whole tabs only: one that does not fit wraps out of view (More panels lists it),
                          // never a sliver at either edge (owner round 13, R13-N item 3). It is drawn from the shown panel
                          // round (`data-before` sends the earlier ones after it), so the tab right of it is the one
                          // ArrowRight shows; the document keeps the layout's order, so no node moves under the focus.
                          panels.map(panel => {
                            const title = titleOf(panel)
                            const shown = current?.id === panel.id
                            const position = panelIds.indexOf(panel.id)
                            // A field the host draws for the shown tab (its title being edited) takes the button's place: a
                            // field inside a button would lose its keys to the button's.
                            const label = shown ? inputs.tabLabel?.(panel) : undefined
                            return h.div
                              .key(panel.id)
                              .class(styles.switchItem)
                              .attr('data-selected', String(shown))
                              .attr('data-before', String(position < shownAt))
                              .children(
                                label ??
                                  h.button
                                    .attr('type', 'button')
                                    .attr('role', 'tab')
                                    .attr('id', switchId(panel))
                                    .class(styles.switch)
                                    .attr('data-wb-switch', panel.id)
                                    .attr('aria-selected', String(shown))
                                    .attr('aria-label', shown ? undefined : title)
                                    // iOS's and Android's tab switchers: a long press (the page's, `row-press.ts`), a right
                                    // click or the menu keys open the tab's own menu against this item — Rename, Pin, Close.
                                    .attr('aria-haspopup', 'menu')
                                    .attr('aria-expanded', String(tabMenuOpen(panel)))
                                    // One tab stop for the whole switcher: the shown panel's item, reached with the arrows.
                                    .attr('tabindex', shown ? '0' : '-1')
                                    .on('click', wrap(LayoutMessage.ActivatedTab({ panel: panel.id })))
                                    .on('contextmenu', () => switchMenu(panel), { preventDefault: true })
                                    .on(
                                      'keydown',
                                      key => {
                                        if ((key.shift && key.key === 'F10') || key.key === 'ContextMenu') return switchMenu(panel)
                                        if (key.ctrl || key.alt || key.meta) return undefined
                                        const neighbour = tabNeighbour(key.key, panelIds, position)
                                        if (neighbour !== undefined) return wrap(LayoutMessage.ActivatedTab({ panel: neighbour }))
                                        return undefined
                                      },
                                      { preventDefault: true },
                                    )
                                    .children(
                                      iconOf(panel),
                                      h.span.class(shown ? styles.tabTitle : styles.hiddenTitle).children(shownTitle(panel)),
                                      badgeOf(panel, 'tab'),
                                    ),
                                // Only the shown tab closes from the strip; the others close from More panels or once shown.
                                shown &&
                                  h.button
                                    .attr('type', 'button')
                                    .class(styles.iconButton)
                                    .attr('data-wb-switch-close', panel.id)
                                    .attr('aria-label', `Close ${title}`)
                                    .on('click', wrap(LayoutMessage.ClosedTab({ panel: panel.id })))
                                    .children(glyph('close')),
                              )
                          }),
                        ),
                    !(folded || Layouts.docksOf(model.layout).left.group === null || inputs.newTab === false) &&
                      h.div.class(styles.switchMore).children(railAddButton('left')),
                    !(panels.length < 2) &&
                      h.div
                        .class(styles.switchMore)
                        .attr('data-wb-phone-more', '')
                        .children(
                          h.button
                            .attr('type', 'button')
                            .class(styles.iconButton)
                            .attr('aria-label', `More panels (${panels.length})`)
                            .attr('aria-haspopup', 'menu')
                            .attr('aria-expanded', String(model.menu === phoneTabList))
                            .attr('data-wb-panels-more', '')
                            .on('click', wrap(LayoutMessage.ToggledMenu({ menu: phoneTabList })))
                            .children(glyph('tabs')),
                          model.menu === phoneTabList &&
                            h.div
                              .attr('role', 'menu')
                              .class(styles.menu)
                              .onMount(PlaceMenu())
                              .attr('aria-label', 'More panels')
                              .children(tabItems(panels, current?.id ?? '')),
                        ),
                  ),
              current === undefined
                ? h.div
                    .class(styles.empty)
                    .attr('data-wb-empty', '')
                    .children(inputs.emptyMain?.() ?? 'No panels open.')
                : h.div
                    .attr('role', 'tabpanel')
                    .class(styles.phoneBody)
                    .attr('data-wb-body', current.id)
                    .attr('aria-label', titleOf(current))
                    .attr('data-wb-title-room', titleRow?.room)
                    .children(titleRow?.view ?? null, keyedBody(current)),
            ),
            notice(),
            closePrompt(),
          )
      )
    }

    /** Zen mode: one panel alone, the layout untouched behind it, a bar with a 44 px way out above it. */
    const zenView = (panel: Panel) =>
      h.section
        .class(styles.root, styles.zenRoot)
        .attr('data-wb-root', '')
        .attr('data-wb-zen', '')
        .attr('data-wb-saved', String(model.saved >= model.revision))
        .attr('aria-label', 'Panels')
        .children(
          h.div
            .class(styles.zenBar)
            .attr('data-wb-zen-bar', '')
            .children(
              h.button
                .attr('type', 'button')
                .class(styles.iconButton, styles.zenExit)
                .attr('data-wb-zen-exit', '')
                .attr('aria-label', 'Leave zen mode')
                .attr('data-tip', 'Leave zen mode (Ctrl+Alt+Z, Escape)')
                .on('click', wrap(LayoutMessage.Pressed({ command: 'zen' })))
                .children(glyph('close')),
            ),
          h.div.class(styles.zen).attr('role', 'tabpanel').attr('data-wb-body', panel.id).attr('aria-label', titleOf(panel)).children(keyedBody(panel)),
          notice(),
          closePrompt(),
        )

    const slotView = (slot: NonNullable<LayoutViewInputs<M, RV>['slot']>) => {
      // A command item is the host's own control (`SlotItem.command`): only the host's regions draw it. An item whose
      // `when` does not hold for this input is left out before its body loads.
      const ordered = orderSlot(registry.slotItems(slot.name)).filter(
        item => item.command === undefined && slotWhenHolds({ when: item.when, params: { ...slot.input, ...slot.when } }),
      )
      const items = slot.item === undefined ? ordered : ordered.filter(item => item.id === slot.item)
      const body = (item: (typeof items)[number]) => {
        const key = slotItemKey(item)
        return hostedBody({ key, instance: `${key}#${slot.key ?? 'default'}`, input: slot.input, loading: slot.loading })
      }
      const draw = (item: (typeof items)[number]) => h.div.key(item.id).class(styles.slot).attr('data-wb-slot-item', item.id).children(body(item))
      const fold = slot.fold
      if (fold === undefined) return h.div.class(styles.slot).attr('data-wb-slot', slot.name).children(items.map(draw))
      // An item placed in the menu is folded on every width (`SlotItem.placement`, else the slot's default). A pinned one
      // takes none of the budget (`SlotItem.pinned`) and stays in the bar while a phone's bar has room for it.
      const budget = model.phone ? fold.phone : fold.wide
      const placed = (item: (typeof items)[number]) => item.placement ?? (item.pinned === true ? 'bar' : (fold.placement ?? 'bar'))
      const budgeted = items.filter(item => placed(item) === 'bar' && item.pinned !== true)
      const pinned = items.filter(item => placed(item) === 'bar' && item.pinned === true)
      const pinnedShown = model.phone ? (fold.pinnedShown ?? pinned.length) : pinned.length
      const spilled = (item: (typeof items)[number]) => pinned.includes(item) && pinned.indexOf(item) >= pinnedShown
      const inBar = (item: (typeof items)[number]) => placed(item) === 'bar' && (item.pinned === true ? !spilled(item) : budgeted.indexOf(item) < budget)
      // Moved to the menu, a pinned item stays mounted out of sight and out of the tab order: its work goes on (presence
      // keeps renewing this page's watch) and its state survives the move back, while the menu draws it for the reader.
      const marker = (item: (typeof items)[number]) => h.div.key(item.id).attr('data-wb-slot-spilled', item.id).attr('hidden', '').children(body(item))
      if (fold.part === 'folded')
        return h.div
          .class(styles.slot)
          .attr('data-wb-slot', slot.name)
          .children(items.filter(item => !inBar(item)).map(draw))
      return h.div
        .class(styles.slot)
        .attr('data-wb-slot', slot.name)
        .children(items.flatMap(item => (inBar(item) ? [draw(item)] : spilled(item) ? [marker(item)] : [])))
    }

    if (inputs.slot !== undefined) return slotView(inputs.slot)
    if (inputs.part === 'status') return statusView()
    // Until the saved layout answers, the default arrangement would draw and then be swapped for the restored one: a
    // refresh paints the layout once, from the restored document, onto an empty root.
    if (!model.restored) return h.section
    const zen = model.zen === null ? undefined : model.layout.panels[model.zen]
    if (zen !== undefined) return zenView(zen)
    if (model.phone) return phoneView()
    const layout = model.layout
    const maximized = layout.maximized === null ? undefined : layout.groups[layout.maximized]
    const bottomShown = maximized === undefined && Layouts.bottomOf(layout).group !== null && !Layouts.bottomOf(layout).collapsed
    return (
      h.section
        .class(styles.root)
        .attr('data-wb-root', '')
        .attr('data-gesture', model.gesture.value)
        .attr('data-copy', copying() ? '' : undefined)
        .attr('data-wb-saved', String(model.saved >= model.revision))
        .attr('aria-label', 'Panels')
        // A click's release can come before the gesture subscription listens: the root reports it itself.
        .on('mouseup', wrap(LayoutMessage.PointerReleased()))
        .children(
          dockView('left'),
          h.div
            .key('center')
            .class(styles.center)
            .attr('data-wb-center', '')
            .attr('data-bottom-maximized', bottomShown && Layouts.bottomOf(layout).maximized === true ? '' : undefined)
            .children(
              h.div
                .key('stage')
                .class(styles.stage)
                .children(
                  layout.root === null
                    ? h.div
                        .class(styles.empty)
                        .attr('data-wb-empty', '')
                        .children(inputs.emptyMain?.() ?? 'No panels open.')
                    : maximized !== undefined
                      ? groupView(maximized, { maximized: true })
                      : node(layout.root, []),
                ),
              maximized === undefined && bottomView(),
            ),
          dockView('right'),
          // Floating groups are windows over the whole layout, sidebars included (owner round 33): placed in the root.
          layout.floating.flatMap(entry => {
            const group = layout.groups[entry.group]
            return group === undefined ? [] : [groupView(group, { floating: entry.rect })]
          }),
          ghost(),
          notice(),
          closePrompt(),
        )
    )
  }
}
