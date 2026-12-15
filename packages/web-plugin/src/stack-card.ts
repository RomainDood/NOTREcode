import { css } from '@notrecode/design/css'

/**
 * DSH's stack above the composer (owner rounds 5 and 6, r6-img4/5), as YumCSS class strings: the thin bordered card each
 * row of the stack is, and the parts of a live row — the fold, a spinner, the word that says what it is, a mono line cut
 * to one line, its duration, an open link — with what it unfolds into (an output tail, a foot of actions). The Working
 * row of the turn (`apps/web`), the goal and the queue draw the card; the processes and delegation plugins draw their
 * rows of the stack with the same parts, so the stack reads as one.
 *
 * Each row sets its own inset, so the stack narrows towards the composer as DSH's does.
 */
/** A live word's quiet sweep: the text keeps its shape and its colour moves. Plain under reduced motion. */
export const textShimmer = css.class({
  '@media (prefers-reduced-motion: no-preference)': {
    color: 'transparent',
    animationName: 'shimmer',
    animationDuration: 'shimmer',
    animationTimingFunction: 'in-out',
    animationIterationCount: 'infinite',
    $raw: {
      backgroundImage: 'linear-gradient(90deg, var(--notre-color-fg-muted) 40%, var(--notre-color-fg) 50%, var(--notre-color-fg-muted) 60%)',
      backgroundSize: '300% 100%',
      backgroundClip: 'text',
      WebkitBackgroundClip: 'text',
    },
  },
})

export const stackCard = css.class({
  boxSizing: 'border-box',
  minWidth: 0,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'lg',
  backgroundColor: 'bg-raised',
  // A row unfolding its cut text (`stackText`) wraps, so the text takes a whole line under the row's controls.
  '&:has(> [data-tip-when]:focus)': { flexWrap: 'wrap', paddingBlock: 0.5 },
})

/** The page's 16 px mask glyph: these few load with the stack's lazy rows, not with the page. */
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

/** The stack's own glyphs (DSH's queue, goal, Working, process and subagent rows). */
export const stackIcons = {
  chevron: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 6l6 6-6 6'/%3E%3C/svg%3E")`,
  }),
  chevronUp: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M18 15l-6-6-6 6'/%3E%3C/svg%3E")`,
  }),
  trash: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 6h18'/%3E%3Cpath d='M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6'/%3E%3Cpath d='M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'/%3E%3Cpath d='M10 11v6'/%3E%3Cpath d='M14 11v6'/%3E%3C/svg%3E")`,
  }),
  goal: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Ccircle cx='12' cy='12' r='5'/%3E%3Ccircle cx='12' cy='12' r='1'/%3E%3C/svg%3E")`,
  }),
  forward: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 17l5-5-5-5'/%3E%3Cpath d='M4 18v-2a4 4 0 0 1 4-4h12'/%3E%3C/svg%3E")`,
  }),
  external: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 7h10v10'/%3E%3Cpath d='M7 17L17 7'/%3E%3C/svg%3E")`,
  }),
  pencil: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z'/%3E%3C/svg%3E")`,
  }),
  check: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5L20 7'/%3E%3C/svg%3E")`,
  }),
  pause: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 6v12'/%3E%3Cpath d='M15 6v12'/%3E%3C/svg%3E")`,
  }),
  play: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 5l11 7-11 7z'/%3E%3C/svg%3E")`,
  }),
  paperPlane: css.class(maskBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14.54 21.69a.5.5 0 0 0 .94-.03l6.5-19a.5.5 0 0 0-.64-.63l-19 6.5a.5.5 0 0 0-.02.93l7.93 3.18a2 2 0 0 1 1.11 1.11z'/%3E%3Cpath d='M21.85 2.15L10.91 13.09'/%3E%3C/svg%3E")`,
  }),
}

/**
 * A row's text cut to one line that still reads in full without editing (owner round 10): a pointer resting on it gets
 * the page's tip with the whole text, but only while the line is cut (`data-tip-when="cut"`); a tap on a phone or a
 * keyboard's focus unfolds the row in place, until focus leaves. Join it with the face the row draws the text in
 * (`stackRow.detail`, `stackRow.title`, the goal's objective) and spread `stackReadable(text)` on the same element.
 */
export const stackText = css.class({
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  borderRadius: 'sm',
  cursor: 'default',
  _focus: { order: 1, flexBasis: '100%', lineHeight: 'tight', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', paddingBlock: 0.5, outline: 'none' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
})

/** How much of a cut text its tip holds: a heredoc filled the window (owner 2026-12-11); focus reads it whole. */
const tipLimit = { lines: 3, chars: 240 }

/** The first lines of `text`, cut to `tipLimit`, with `…` when anything was left out. */
const tipOf = (text: string) => {
  const lines = text.split('\n')
  const head = lines.slice(0, tipLimit.lines).join('\n')
  const cut = head.length > tipLimit.chars ? head.slice(0, tipLimit.chars).trimEnd() : head
  return cut.length < text.length ? `${cut}…` : text
}

/** The attributes that make a `stackText` element readable in full: focusable (focus unfolds it), its first lines as its tip. */
export const stackReadable = (text: string) => ({ tabindex: '0', 'data-tip': tipOf(text), 'data-tip-when': 'cut' })

/** A quiet text control of a live row: Open in …, Stop, Open beside. */
const quietControl = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  gap: 0.5,
  minHeight: '28px',
  paddingInline: 0.75,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'xs',
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  touch: { minHeight: '44px', minWidth: '44px', justifyContent: 'center' },
  phone: { minHeight: '44px', minWidth: '44px', justifyContent: 'center' },
} as const

/** The parts of one live row of the stack (DSH's Working, process and subagent rows). */
export const stackRow = {
  /** A live row's card: a step stronger border than the goal's and the queue's, as DSH draws what is running. */
  card: css.class({ display: 'flex', flexDirection: 'column', borderColor: 'border-strong' }),
  /**
   * The one line a row is folded: on a phone too, so the stack never pushes the composer off the screen. Its words share
   * one baseline (owner round 38 item 10: centred boxes of three sizes and two faces sat at four heights). Each word's
   * line box is as tall as the row's controls, so the words aligned on their baselines fill the line the controls centre
   * in; a wrapping line is a flex line of its own size, so `alignContent` centres it in the row's height.
   */
  line: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    alignContent: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '36px',
    paddingInline: 0.5,
    paddingRight: 1,
    fontSize: 'sm',
    // 28 px at the row's 13 px: the height of its controls (44 px on a phone or a touch screen).
    lineHeight: 2.154,
    color: 'fg',
    whiteSpace: 'nowrap',
    touch: { lineHeight: 3.385 },
    phone: { minHeight: '44px', gap: 0.75, lineHeight: 3.385 },
    '&:has(> [data-tip-when]:focus)': { flexWrap: 'wrap', paddingBlock: 0.5 },
  }),
  /** The fold: a chevron that turns down when the row is open. */
  toggle: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-expanded="true"] > span': { transform: 'rotate(90deg)' },
    touch: { width: '44px', height: '44px' },
    phone: { width: '44px', height: '44px' },
  }),
  spinner: css.class({
    flex: 'none',
    alignSelf: 'center',
    width: '12px',
    height: '12px',
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: 'fg-subtle',
    borderTopColor: 'transparent',
    borderRadius: 'round',
    animation: 'spin 0.9s linear infinite',
  }),
  /** The word that says what the row is: Working. */
  word: css.class({ flex: 'none', fontWeight: 'semibold' }),
  /** What it does, in the code face (join `truncate` to cut it to one line): a command line, a tool call. */
  detail: css.class({ minWidth: 0, flex: 1, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted' }),
  /** What it is, in the text face (join `truncate`): a subagent's task. */
  title: css.class({ minWidth: 0, flex: 1, fontWeight: 'medium' }),
  duration: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  /** A link-like control on the row's line, its words hidden on a phone where the arrow stays. */
  open: css.class(quietControl, { border: 0, alignSelf: 'center' }),
  /** A phone keeps the arrow: the words stay for screen readers. */
  openWords: css.class({ phone: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' } }),
  /** What an open row shows under its line. */
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingTop: 1,
    paddingBottom: 1,
    paddingInline: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    fontSize: 'xs',
    color: 'fg-muted',
  }),
  /** An output tail: a few lines in the code face, the newest last. */
  tail: css.class({
    margin: 0,
    maxHeight: '160px',
    overflow: 'auto',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    color: 'fg',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  /** One line of prose in an open row: a latest message, a count. */
  note: css.class({ margin: 0, minWidth: 0, color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  /** The row's foot: what it says on the left, its actions on the right. */
  foot: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  footStart: css.class({ flex: 1, minWidth: 0 }),
  /** An action of the foot: a quiet button, outlined. */
  action: css.class(quietControl, { borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', color: 'fg' }),
  /** The model a row runs on: its maker's mark and its id, quiet. */
  badge: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignSelf: 'center',
    alignItems: 'center',
    gap: 0.5,
    maxWidth: '40%',
    color: 'fg-muted',
    fontSize: 'xs',
    phone: { display: 'none' },
  }),
}
