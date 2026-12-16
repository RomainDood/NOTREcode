import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import type { ThreadSubagent } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'

/**
 * One subagent row, shared by every compact list of a thread's subagents: the composer's expanded list and the context
 * column's Subagents card draw the same row (turn-subagents' row anatomy, dshfiles' Live work dock): its glyph by state,
 * its name, what it does now or came to (a live step while it runs), its model, how long it ran, and its own ↗ to open
 * it (its thread, or the call that started a CLI subagent). Reuse the one row so the two surfaces never drift.
 */

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  line: css.class({
    display: 'flex',
    minWidth: 0,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  row: css.class({
    display: 'grid',
    flex: 1,
    gridTemplateColumns: '14px minmax(0, 1fr) fit-content(10rem) 3.25rem 28px',
    gridTemplateAreas: '"glyph heading model time go"',
    alignItems: 'center',
    columnGap: 1.25,
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    fontSize: 'sm',
    touch: { minHeight: '44px' },
    phone: {
      gridTemplateColumns: '14px auto auto minmax(0, 1fr) 44px',
      gridTemplateAreas: '"glyph heading heading heading go" ". model time time go"',
      rowGap: 0.25,
      paddingBlock: 0.75,
      minHeight: '52px',
    },
  }),
  glyph: css.class({ gridArea: 'glyph', justifySelf: 'center', width: '14px', height: '14px' }),
  // A still accent dot while a subagent runs (no spinner anywhere).
  running: css.class({ gridArea: 'glyph', justifySelf: 'center', width: '7px', height: '7px', borderRadius: 'full', backgroundColor: 'accent' }),
  finished: css.class({ color: 'success-ink' }),
  failed: css.class({ color: 'danger-ink' }),
  heading: css.class({ gridArea: 'heading', display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  name: css.class({ flex: '0 1 auto', minWidth: 0, maxWidth: '60%', color: 'fg', fontWeight: 'medium', phone: { maxWidth: '55%' } }),
  // What it does now or came to, after its name, muted; a failure's verdict is red.
  outcome: css.class({
    flex: '1 1 4rem',
    minWidth: '4rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    '&:empty': { display: 'none' },
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  model: css.class({
    gridArea: 'model',
    justifySelf: 'end',
    phone: { justifySelf: 'start' },
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    color: 'fg-muted',
    fontSize: 'xs',
    '&:empty': { visibility: 'hidden' },
  }),
  modelName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  time: css.class({
    gridArea: 'time',
    justifySelf: 'end',
    phone: { justifySelf: 'start' },
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  go: css.class({
    gridArea: 'go',
    alignSelf: 'center',
    justifySelf: 'end',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    minHeight: '28px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    touch: { width: '44px', minHeight: '44px' },
    phone: { width: '44px', minHeight: '44px' },
  }),
  goIcon: css.class({ width: '12px', height: '12px' }),
}

/** A running row says what it does now; a settled one its result, a failed one how it failed. */
const outcomeOf = (row: ThreadSubagent): string => {
  if (row.mark === 'running') return ['Running', row.current].filter(part => part !== null && part !== '').join(' · ')
  if (row.mark === 'failed') return row.result ?? 'Failed'
  return row.result ?? 'done'
}

const elapsedOf = (row: ThreadSubagent, now: number): string =>
  SubagentLabels.elapsed(row.mark === 'running' ? row : { ...row, finishedAt: row.finishedAt ?? row.startedAt }, now)

/** One row: its glyph, name, live step or outcome, model, time, and the ↗ that opens it. */
export const SubagentRow = <Msg>(
  h: Html.H<Msg>,
  options: { readonly row: ThreadSubagent; readonly now: number; readonly onOpen: (row: ThreadSubagent) => Msg | undefined },
) => {
  const row = options.row
  const press = options.onOpen(row)
  const model = row.modelName ?? (row.model === null ? '' : SubagentLabels.shortModel(row.model))
  return h.li
    .key(row.id)
    .class(styles.line)
    .attr('data-part', 'subagent-row')
    .attr('data-state', row.mark)
    .attr('data-subagent', row.id)
    .children(
      h.div.class(styles.row).children(
        row.mark === 'running'
          ? h.span.class(styles.running).attr('data-part', 'subagent-glyph').attr('aria-hidden', 'true')
          : h.span
              .class(
                classes(row.mark === 'failed' ? iconMasks.alert : iconMasks.circleCheck, styles.glyph, row.mark === 'failed' ? styles.failed : styles.finished),
              )
              .attr('data-part', 'subagent-glyph')
              .attr('aria-hidden', 'true'),
        h.span
          .class(styles.heading)
          .children(
            h.span.class(classes(styles.name, truncate)).attr('data-part', 'subagent-name').children(row.name),
            h.span.class(styles.outcome).attr('data-part', 'subagent-outcome').attr('data-state', row.mark).children(outcomeOf(row)),
          ),
        h.span
          .class(styles.model)
          .attr('data-part', 'subagent-model')
          .children(model === '' ? [] : h.span.class(styles.modelName).children(model)),
        h.span.class(styles.time).attr('data-part', 'subagent-time').children(elapsedOf(row, options.now)),
        press === undefined
          ? []
          : h.button
              .attr('type', 'button')
              .class(styles.go)
              .attr('data-part', 'subagent-open')
              .attr('aria-label', `Open ${row.name}`)
              .attr('data-tip', row.threadId === null ? 'Show its call' : 'Open its thread')
              .on('click', press)
              .children(h.span.class(classes(stackIcons.external, styles.goIcon)).attr('aria-hidden', 'true')),
      ),
    )
}

/** The list itself: one row per subagent, in the order given. */
export const SubagentList = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly rows: ReadonlyArray<ThreadSubagent>
    readonly now: number
    readonly onOpen: (row: ThreadSubagent) => Msg | undefined
    readonly label?: string
  },
) =>
  h.ul
    .class(styles.list)
    .attr('data-part', 'subagent-list')
    .attr('aria-label', options.label ?? 'Subagents')
    .children(...options.rows.map(row => SubagentRow(h, { row, now: options.now, onOpen: options.onOpen })))
