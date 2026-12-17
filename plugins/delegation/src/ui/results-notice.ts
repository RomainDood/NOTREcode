import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { classes, inlineError, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Option, Schema } from 'effect'
import { DelegationResults } from '../contracts.ts'

/**
 * The subagents' reports in the coordinator's thread, drawn from each `delegation.results` part
 * (`timeline.part:delegation.results`): a quiet summary line (how many reported back, how many failed, and when), then
 * one line per subagent naming it (its title), its outcome and its one-line result — a failed one says why it failed.
 * Consecutive reports are one row (the slot item declares `group`): a child reporting one message at a time reads as one
 * list, never as a stack of identical "subagent reported back" lines. A press on a subagent opens its thread; a report
 * of a turn's subagents keeps its link to that turn's list (`page.timeline.turn.reveal`). A child resumed because it
 * handed its task back is not in that list as a result: it keeps its own line and Open thread.
 *
 * Everything it draws travels with the slot (`IslandParams`: each part's `data` and the message's `at`, or `parts` for
 * a grouped run): it reads nothing.
 */

const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(DelegationResults))
const StoredPart = Schema.Struct({ messageId: Schema.String, at: Schema.Number, data: Schema.String })
const decodeStoredParts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(StoredPart)))

/** "22:04" today, "Dec 1, 22:04" another day: DSH's notice clock. */
const clockOf = (at: number, now: number): string => {
  const date = new Date(at)
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === new Date(now).toDateString()) return time
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`
}

/** What a subagent's run ended as, in one word: the same words the turn's subagent list uses. */
const outcomeWord = (state: string): string => {
  switch (state) {
    case 'completed':
      return 'Done'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Stopped'
    case 'unknown':
      return 'Unknown'
    default:
      return state
  }
}

/** The first line that carries words, whitespace folded, clipped: a markdown heading alone is a title, not the answer. */
const oneLineText = (text: string, max: number): string => {
  const lines = text
    .split('\n')
    .map(line => line.replaceAll(/\s+/gu, ' ').trim())
    .filter(line => line !== '')
  const body = lines.filter(line => !/^#{1,6}\s/u.test(line) && !/^[-*_]{3,}$/u.test(line))
  const line = (body[0] ?? lines[0] ?? '')
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/u, '')
    .replaceAll(/\*\*|__|`/gu, '')
    .trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** A child's one-line result: what it answered, when it answered with words. */
const resultLineOf = (text: string): string => oneLineText(text, 140)

/** A failed child says what failed: the run's own reason, else its last words, else that it left none. */
const failureLineOf = (child: DelegationResults['children'][number]): string =>
  oneLineText(child.reason ?? '', 140) || resultLineOf(child.text) || 'ended without a message'

const Report = Schema.Struct({ messageId: Schema.String, at: Schema.Number, data: DelegationResults })
type Report = typeof Report.Type

export const ResultsNoticeMessage = UiSchema.TaggedEnum({
  Loaded: { reports: Schema.Array(Report), now: Schema.Number },
  Failed: { message: Schema.String },
  /** Open thread: a child's thread in a tab. */
  PressedOpen: { threadId: Schema.String },
  /** The line pressed: the delegating turn's subagent list scrolled into view. */
  PressedList: { runId: Schema.String },
})

/** The reports a notice stands for, from its slot's params: a grouped run's `parts` JSON, else the single `data`. */
export const reportsFromParams = (params: Readonly<Record<string, string>>): Option.Option<ReadonlyArray<Report>> => {
  const parts = params['parts']
  if (parts !== undefined) {
    const decoded = decodeStoredParts(parts)
    if (Option.isNone(decoded)) return Option.none()
    const reports: Array<Report> = []
    for (const part of decoded.value) {
      const data = decodeResults(part.data)
      if (Option.isNone(data)) return Option.none()
      reports.push({ messageId: part.messageId, at: part.at, data: data.value })
    }
    return Option.some(reports)
  }
  const data = decodeResults(params['data'] ?? '')
  if (Option.isNone(data)) return Option.none()
  return Option.some([{ messageId: params['messageId'] ?? '', at: Number(params['at'] ?? '0'), data: data.value }])
}

/** The part this notice stands for, from the slot's params: decoded once, at mount. */
export class ReadResults extends Command.Service<ReadResults>()('results-notice/Read', { args: {}, success: ResultsNoticeMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.map(Clock.currentTimeMillis, now =>
          Option.match(reportsFromParams(params), {
            onNone: () =>
              ResultsNoticeMessage.Failed({ message: 'This report of the subagents could not be read: open the Subagents panel for their results.' }),
            onSome: reports => ResultsNoticeMessage.Loaded({ reports: [...reports], now }),
          }),
        )
    }),
  )
}

const bot = css.class({
  display: 'inline-flex',
  flex: 'none',
  width: '14px',
  height: '14px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
  maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 8V4H8'/%3E%3Crect width='16' height='12' x='4' y='8' rx='2'/%3E%3Cpath d='M2 14h2'/%3E%3Cpath d='M20 14h2'/%3E%3Cpath d='M15 13v2'/%3E%3Cpath d='M9 13v2'/%3E%3C/svg%3E")`,
})

const styles = {
  notices: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '28px', color: 'fg-muted', fontSize: 'sm', phone: { minHeight: '44px' } }),
  // A quiet text link, no box: the line reads as the notice it was, and a press jumps to the list.
  link: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '28px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    _active: { backgroundColor: 'bg-active' },
    // A finger's target on a phone or any touch screen: the whole line, 44 px tall, drawn as one (a quiet fill with no
    // hover to reveal it), so it reads as something to press and not as a caption.
    touch: { minHeight: '44px', paddingInline: 1.5, backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px', width: '100%', paddingInline: 1.5, backgroundColor: 'bg-hover' },
  }),
  linkIcon: css.class({ width: '12px', height: '12px' }),
  time: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  title: css.class({ minWidth: 0, color: 'fg-subtle' }),
  failed: css.class({ color: 'danger-ink' }),
  // A reported subagent: its glyph, its title, its outcome and one line of what happened; a press opens its thread.
  resultLine: css.class({ display: 'flex', minWidth: 0 }),
  result: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    minHeight: '28px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    _active: { backgroundColor: 'bg-active' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  resultGlyph: css.class({ flex: 'none', width: '12px', height: '12px' }),
  resultDone: css.class({ color: 'fg-subtle' }),
  resultTitle: css.class({ flex: '0 1 auto', maxWidth: '55%', minWidth: 0, color: 'fg', fontWeight: 'medium' }),
  resultOutcome: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs' }),
  resultDetail: css.class({ flex: '1 1 0%', minWidth: 0, color: 'fg-muted' }),
  resultFailure: css.class({ color: 'danger-ink' }),
  open: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.5,
    marginLeft: 'auto',
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    fontWeight: 'normal',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: '44px', minWidth: '44px', justifyContent: 'center' },
  }),
}

const ResultsNoticeModel = Schema.Struct({
  reports: Schema.Array(Report),
  now: Schema.Number,
  error: Schema.String,
})

const Def = Html.component({ name: 'SubagentResults', model: ResultsNoticeModel, message: ResultsNoticeMessage, events: IslandEvents })

/** Each child once, in the order it first reported: a report repeated for the same child updates its row, never doubles it. */
const childrenOf = (reports: ReadonlyArray<Report>): ReadonlyArray<DelegationResults['children'][number]> => {
  const byThread = new Map<string, DelegationResults['children'][number]>()
  for (const report of reports) for (const child of report.data.children) byThread.set(child.threadId, child)
  return [...byThread.values()]
}

/** Each resumed child once, in the order it first reported. */
const resumedOf = (reports: ReadonlyArray<Report>): ReadonlyArray<DelegationResults['resumed'][number]> => {
  const byThread = new Map<string, DelegationResults['resumed'][number]>()
  for (const report of reports) for (const child of report.data.resumed) byThread.set(child.threadId, child)
  return [...byThread.values()]
}

export const ResultsNoticeNoDeps = Def.make({
  init: $ => $.set({ reports: [], now: 0, error: '' }).run(ReadResults.make()),
  update: {
    Loaded: ($, { reports, now }) => $.evolve({ reports, now, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    PressedOpen: ($, { threadId }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })),
    PressedList: ($, { runId }) => $.emit(IslandEvents.RunCommand({ command: 'timeline.turn.reveal', input: { runId } })),
  },
  view: (h, model) => {
    const children = childrenOf(model.reports)
    const resumed = resumedOf(model.reports)
    const reported = children.length
    const failed = children.filter(child => child.state !== 'completed').length
    const latestAt = model.reports.at(-1)?.at ?? 0
    const clock = latestAt === 0 ? '' : clockOf(latestAt, model.now)
    // Only a lone report still names a turn: a grouped run of reports spans several, so it is a list of its own.
    const turnRunId = model.reports.length === 1 ? model.reports[0]?.data.turnRunId : undefined
    return h.ul
      .class(styles.notices)
      .attr('data-subagent-results', String(reported))
      .children(
        reported !== 0 &&
          (turnRunId === undefined
            ? h.li
                .key('reported')
                .class(styles.line)
                .attr('data-part', 'subagent-reported')
                .children(
                  h.span.class(bot).attr('aria-hidden', 'true'),
                  `${TextKit.plural({ count: reported, one: 'subagent' })} reported back`,
                  failed !== 0 && h.span.class(styles.failed).children(`· ${failed} failed`),
                  clock !== '' && h.span.class(styles.time).children(clock),
                )
            : // The turn's list already counts them: the notice is the moment they reported, and a way back to it.
              h.li.key('reported').children(
                h.button
                  .attr('type', 'button')
                  .class(styles.link)
                  .attr('data-part', 'subagent-reported')
                  .attr('data-turn-link', turnRunId)
                  .on('click', ResultsNoticeMessage.PressedList({ runId: turnRunId }))
                  .children(
                    h.span.class(bot).attr('aria-hidden', 'true'),
                    'Subagents reported back',
                    clock !== '' && h.span.class(styles.time).children(clock),
                    h.span.class(classes(stackIcons.external, styles.linkIcon)).attr('aria-hidden', 'true'),
                  ),
              )),
        ...children.map(child => {
          const state = child.state
          const failedChild = state !== 'completed'
          const outcome = outcomeWord(state)
          const detail = failedChild ? failureLineOf(child) : resultLineOf(child.text)
          return h.li
            .key(`result:${child.threadId}`)
            .class(styles.resultLine)
            .attr('data-part', 'subagent-result')
            .attr('data-state', state)
            .attr('data-thread', child.threadId)
            .children(
              h.button
                .attr('type', 'button')
                .class(styles.result)
                .attr('data-part', 'subagent-result-open')
                .attr('aria-label', `${child.title}: ${outcome}${detail === '' ? '' : `, ${detail}`}`)
                .on('click', ResultsNoticeMessage.PressedOpen({ threadId: child.threadId }))
                .children(
                  h.span
                    .class(classes(failedChild ? iconMasks.alert : iconMasks.circleCheck, styles.resultGlyph, failedChild ? styles.failed : styles.resultDone))
                    .attr('data-part', 'subagent-result-icon')
                    .attr('aria-hidden', 'true'),
                  h.span.class(classes(styles.resultTitle, truncate)).attr('data-part', 'subagent-result-title').children(child.title),
                  h.span
                    .class(classes(styles.resultOutcome, failedChild && styles.failed))
                    .attr('data-part', 'subagent-result-outcome')
                    .children(outcome),
                  detail !== '' &&
                    h.span
                      .class(classes(styles.resultDetail, failedChild && styles.resultFailure, truncate))
                      .attr('data-part', 'subagent-result-detail')
                      .attr('data-tip', detail)
                      .children(detail),
                ),
            )
        }),
        ...resumed.map(child =>
          h.li
            .key(`resumed:${child.threadId}`)
            .class(styles.line)
            .attr('data-part', 'subagent-resumed')
            .children(
              h.span.class(bot).attr('aria-hidden', 'true'),
              'Subagent handed its task back, resumed',
              h.span.class(classes(styles.title, truncate)).children(child.title),
              h.button
                .attr('type', 'button')
                .class(styles.open)
                .attr('data-part', 'subagent-resumed-open')
                .on('click', ResultsNoticeMessage.PressedOpen({ threadId: child.threadId }))
                .children('Open thread'),
            ),
        ),
        model.error !== '' && h.li.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

/** Each notice reads its own slot's params (`local`): a shared layer would read the first notice's for all. */
export const ResultsNotice = ResultsNoticeNoDeps.pipe(Component.provide([ReadResults.layer], { local: true }))

export default { component: ResultsNotice, events: IslandEvents } satisfies IslandModule
