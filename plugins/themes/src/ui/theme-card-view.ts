import type { Html } from '@effect/ui/html'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { classes } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import type { ThemeCard } from './theme-cards.ts'
import { ThemePreviews } from './theme-preview.ts'

/**
 * One theme as a small card of a picker (Settings › Appearance and the setup page's theme screen draw the same one), as
 * VS Code's theme quick pick and Raycast's theme store list them: a mini preview split light | dark, so a theme made for
 * one scheme reads as such, and its name under it. A theme whose picture moves carries a small motion glyph, and the
 * chosen one an accent ring.
 *
 * Beside the list, `pane` draws the one theme the pointer is over at a size worth looking at — still scoped to its own
 * box, so moving along the list repaints nothing of the page (owner round 41: the old picker showed a 5-column grid of
 * large cards, each of which was all you could see of a theme).
 */
/** The most cards a row takes: past this a wide pane widens the cards instead. */
const widest = 12

const styles = {
  // The box the grid measures: the cards per row follow its width, not the window's.
  frame: css.class({ containerType: 'inline-size', minWidth: 0 }),
  // As many 112 px cards a row as fit (k cards and their 12 px gaps: the literal widths below, which the stylesheet
  // extraction reads as written), then rows balanced so the last is never a lone card (owner r70 council): the view puts
  // the balanced count for each fit in `--theme-cols-<fit>` (`columns`), and the frame's width picks the fit.
  grid: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(var(--theme-cols-2), minmax(0, 1fr))',
    gap: 1.5,
    margin: 0,
    paddingBlock: 1,
    '@container (inline-size >= 360px)': { gridTemplateColumns: 'repeat(var(--theme-cols-3), minmax(0, 1fr))' },
    '@container (inline-size >= 484px)': { gridTemplateColumns: 'repeat(var(--theme-cols-4), minmax(0, 1fr))' },
    '@container (inline-size >= 608px)': { gridTemplateColumns: 'repeat(var(--theme-cols-5), minmax(0, 1fr))' },
    '@container (inline-size >= 732px)': { gridTemplateColumns: 'repeat(var(--theme-cols-6), minmax(0, 1fr))' },
    '@container (inline-size >= 856px)': { gridTemplateColumns: 'repeat(var(--theme-cols-7), minmax(0, 1fr))' },
    '@container (inline-size >= 980px)': { gridTemplateColumns: 'repeat(var(--theme-cols-8), minmax(0, 1fr))' },
    '@container (inline-size >= 1104px)': { gridTemplateColumns: 'repeat(var(--theme-cols-9), minmax(0, 1fr))' },
    '@container (inline-size >= 1228px)': { gridTemplateColumns: 'repeat(var(--theme-cols-10), minmax(0, 1fr))' },
    '@container (inline-size >= 1352px)': { gridTemplateColumns: 'repeat(var(--theme-cols-11), minmax(0, 1fr))' },
    '@container (inline-size >= 1476px)': { gridTemplateColumns: 'repeat(var(--theme-cols-12), minmax(0, 1fr))' },
    phone: { gridTemplateColumns: 'repeat(var(--theme-cols-2), minmax(0, 1fr))' },
  }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 0.75,
    minHeight: '44px',
    padding: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    // The chosen card: the accent's ring, doubled by an outline so the cards never shift.
    '&[aria-checked="true"]': { borderColor: 'accent', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  preview: css.class({
    display: 'flex',
    height: '40px',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xs',
  }),
  half: css.class({ position: 'relative', display: 'grid', gridTemplateColumns: '28% minmax(0, 1fr)', flex: '1 1 0px', minWidth: 0, overflow: 'hidden' }),
  scene: css.class({ position: 'absolute', inset: 0, display: 'block', overflow: 'hidden', pointerEvents: 'none' }),
  side: css.class({ position: 'relative', borderRightWidth: '1px', borderRightStyle: 'solid' }),
  body: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', gap: 0.5, padding: 0.5 }),
  line: css.class({ height: '3px', borderRadius: 'xs' }),
  accent: css.class({ width: '16px', height: '6px', marginTop: 'auto', borderRadius: 'xs' }),
  name: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, overflowWrap: 'anywhere' }),
  glyph: css.class({ flex: 'none', width: '10px', height: '10px', color: 'fg-muted' }),
  // The preview pane beside the list: the theme at a size a person reads, then its name and what it draws.
  pane: css.class({
    position: 'sticky',
    top: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    // It sticks while the cards scroll, so it paints the surface it sticks in, as the settings section head does: a raised
    // pane over a Settings panel's page was a lighter band across it in dark mode.
    backgroundColor: 'bg',
    '[data-wb-dock] &': { backgroundColor: 'bg-sidebar' },
    'dialog &': { backgroundColor: 'bg-raised' },
    phone: { order: -1 },
  }),
  paneFrame: css.class({
    display: 'flex',
    height: '132px',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    phone: { height: '88px' },
  }),
  paneName: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, fontSize: 'sm', color: 'fg' }),
  paneNote: css.class({ fontSize: 'xs', color: 'fg-muted' }),
}

ThemePreviews.define()

/** One half of the preview: the scheme's picture (when it has one), its page, sidebar, two lines of text and the accent. */
const half = <M>(h: Html.H<M>, card: ThemeCard, scheme: 'light' | 'dark') => {
  const swatch = card[scheme]
  const scene = card.scenes[scheme]
  if (swatch === null) return []
  return h.span
    .class(styles.half)
    .attr('data-theme-preview', scheme)
    .style({ backgroundColor: swatch.bg })
    .children(
      scene === null
        ? []
        : h
            .el(ThemePreviews.tag)
            .attr('class', styles.scene)
            .attr('data-theme-scene', scene.name)
            .attr('module', scene.module)
            .attr('name', scene.name)
            .attr('scheme', scheme),
      // Over a picture the sidebar is the app's glass, so the picture shows through it as it does behind the conversation.
      h.span.class(styles.side).style({ backgroundColor: swatch.panel, borderRightColor: swatch.line, opacity: scene === null ? '1' : '0.72' }),
      h.span
        .class(styles.body)
        .children(
          h.span.class(styles.line).style({ backgroundColor: swatch.text, width: '80%' }),
          h.span.class(styles.line).style({ backgroundColor: swatch.muted, width: '55%' }),
          h.span.class(styles.accent).style({ backgroundColor: swatch.accent }),
        ),
    )
}

/** The mark beside the name: a small motion glyph for a theme whose picture moves, nothing otherwise. */
const mark = <M>(h: Html.H<M>, card: ThemeCard) =>
  card.animated ? [h.span.class(classes(iconMasks.play, styles.glyph)).attr('data-theme-animated', '').attr('aria-label', 'Animated')] : []

/** What the theme paints per scheme, in a person's words, for the pane's one line. */
const schemesOf = (card: ThemeCard): string => (card.light === null ? 'Dark only' : card.dark === null ? 'Light only' : 'Light and dark')

const card = <M>(
  h: Html.H<M>,
  options: { readonly card: ThemeCard; readonly chosen: boolean; readonly onPick: M; readonly onHover?: (name: string | null) => M },
) => {
  const button = h.button
    .key(options.card.id)
    .attr('type', 'button')
    .attr('role', 'radio')
    .attr('aria-checked', String(options.chosen))
    .attr('data-theme-name', options.card.id)
    .class(styles.card)
    .on('click', () => options.onPick)
    .children(
      h.span
        .class(styles.preview)
        .attr('aria-hidden', 'true')
        .children(half(h, options.card, 'light'), half(h, options.card, 'dark')),
      h.span.class(styles.name).children(options.card.title, ...mark(h, options.card)),
    )
  if (options.onHover === undefined) return button
  const hover = options.onHover
  return button
    .on('mouseenter', () => hover(options.card.id))
    .on('mouseleave', () => hover(null))
    .on('focus', () => hover(options.card.id))
}

/**
 * The scoped preview pane: the theme the list is over, at the size of a thumbnail picture, with its name and the schemes
 * it paints. It is the record of what a click would do, so nothing of the page repaints while the pointer moves.
 */
const pane = <M>(h: Html.H<M>, options: { readonly card: ThemeCard }) =>
  h.div
    .class(styles.pane)
    .attr('data-theme-pane', options.card.id)
    .attr('aria-label', `Preview of ${options.card.title}`)
    .children(
      h.span
        .class(styles.paneFrame)
        .attr('aria-hidden', 'true')
        .children(half(h, options.card, 'light'), half(h, options.card, 'dark')),
      h.span.class(styles.paneName).children(options.card.title, ...mark(h, options.card)),
      h.span.class(styles.paneNote).children(`${schemesOf(options.card)}${options.card.picture ? ' · draws a picture' : ''}`),
    )

/**
 * The grid's inline style for `count` cards: for each number of cards a row can fit, the column count that spreads the
 * cards over the same number of rows as evenly as it can (8 cards where 7 fit: two rows of 4, not 7 and a lone 1).
 */
const columns = (count: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: widest - 1 }, (_, index) => {
      const fit = index + 2
      const rows = Math.max(1, Math.ceil(count / fit))
      return [`--theme-cols-${fit}`, String(Math.max(1, Math.ceil(count / rows)))]
    }),
  )

export const ThemeCardView = { card, pane, grid: styles.grid, frame: styles.frame, columns } as const
