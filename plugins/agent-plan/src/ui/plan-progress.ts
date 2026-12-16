import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Effect, Schema } from 'effect'
import { PlanView, todosGet } from '../contracts.ts'

/**
 * DSH's plan progress at the start of the thread's top bar (owner round 5, r5-img6): "3/7 done ⌄", "7 done" once every
 * step is, opening the steps with their glyphs. A slot item of `thread.header.lead`; the step in flight with its time
 * stays the composer dock's row (`./plan.ts`).
 *
 * It reads the thread it was given (`todos.get`) once at mount and again each time it opens, and never polls: the turn
 * writes the plan, and opening the list is what a person does to see it move. A thread with no plan draws nothing.
 */

export const Message = UiSchema.TaggedEnum({
  Loaded: { plan: PlanView },
  Failed: { message: Schema.String },
  Toggled: { open: Schema.Boolean },
  Retried: {},
})

/** `todos.get` for this slot item's thread; the new-thread page has none and so no plan. */
export class Load extends Command.Service<Load>()('plan-progress/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(
              Message.Loaded({
                plan: { threadId: '', writes: 0, updatedAt: null, label: 'No plan', total: 0, completed: 0, current: null, done: false, steps: [] },
              }),
            )
          : client.invoke(todosGet, { threadId }).pipe(
              Effect.match({
                onSuccess: plan => Message.Loaded({ plan }),
                onFailure: error => Message.Failed({ message: `The plan could not be read (${describeError(error)}). Click to retry.` }),
              }),
            )
    }),
  )
}

const glyph = { completed: '✓', in_progress: '●', pending: '○' } as const
const statusLabel = { completed: 'done', in_progress: 'in progress', pending: 'pending' } as const

const styles = {
  listIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m3 17 2 2 4-4'/%3E%3Cpath d='m3 7 2 2 4-4'/%3E%3Cpath d='M13 6h8'/%3E%3Cpath d='M13 12h8'/%3E%3Cpath d='M13 18h8'/%3E%3C/svg%3E")`,
  }),
  steps: css.class({ display: 'flex', flexDirection: 'column', margin: 0, paddingInline: 1.25, paddingBlock: 0.5, listStyle: 'none' }),
  step: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minHeight: '24px', fontSize: 'sm', phone: { minHeight: '32px', alignItems: 'center' } }),
  glyph: css.class({ flex: '0 0 auto', width: '12px', color: 'fg-muted' }),
  content: css.class({ flex: '1 1 0px', minWidth: 0, overflowWrap: 'anywhere' }),
  contentDone: css.class({ flex: '1 1 0px', minWidth: 0, color: 'fg-muted', textDecoration: 'line-through', overflowWrap: 'anywhere' }),
}

const Model = Schema.Struct({ plan: Schema.NullOr(PlanView), error: Schema.String, open: Schema.Boolean })

/** DSH's words: "7 done" once the plan is over, "3/7 done" while it runs. */
const progressWords = (plan: PlanView): string => (plan.done ? `${plan.total} done` : `${plan.completed}/${plan.total} done`)

const Def = Html.component({ name: 'PlanProgress', model: Model, message: Message, events: IslandEvents })

export const PlanProgressNoDeps = Def.make({
  init: $ => $.set({ plan: null, error: '', open: false }).run(Load.make()),
  update: {
    Loaded: ($, { plan }) => $.evolve({ plan, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Retried: $ => $.run(Load.make()),
    // Opening reads the plan again, because the turn moves it; closing reads nothing.
    Toggled: ($, { open }) => (open ? $.evolve({ open }).run(Load.make()) : $.evolve({ open })),
  },
  view: (h, model) => {
    const plan = model.plan
    // A failed read is never silent: the chip becomes its retry, and its tip says why.
    if (plan === null && model.error !== '')
      return h.button
        .attr('type', 'button')
        .attr('data-plan-progress', 'failed')
        .attr('data-tip', model.error)
        .attr('data-tip-side', 'bottom')
        .class(headerChip.chip)
        .on('click', Message.Retried())
        .children(h.span.class(headerChip.icon, styles.listIcon).attr('aria-hidden', 'true'), 'Plan unavailable')
    if (plan === null || plan.total === 0) return h.span.attr('data-plan-progress', plan === null ? 'loading' : 'none').attr('hidden', '')
    const words = progressWords(plan)
    const current = plan.current === null ? undefined : plan.steps[plan.current - 1]
    return Menu(h, {
      key: 'plan-progress-menu',
      props: { open: model.open, id: 'plan-progress-menu', items: [], side: 'bottom', align: 'start' },
      onEmit: {
        Picked: () => undefined,
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => Message.Toggled({ open: true }),
        RequestedClose: () => Message.Toggled({ open: false }),
      },
      view: menu =>
        h.span.children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .attr('id', 'plan-progress')
            .attr('data-plan-progress', plan.done ? 'done' : 'running')
            .attr('aria-label', `Plan: ${plan.completed} of ${plan.total} steps done`)
            .attr('data-tip', current === undefined ? plan.label : `${plan.label} · ${current.content}`)
            .attr('data-tip-side', 'bottom')
            .class(headerChip.chip)
            .children(
              h.span.class(headerChip.icon, styles.listIcon).attr('aria-hidden', 'true'),
              h.span.children(words),
              h.span.class(headerChip.chevron).attr('aria-hidden', 'true'),
            ),
          menu.positioner(h.div.class(headerChip.positioner)).children(
            menu
              .popup(h.div.class(headerChip.popup))
              .attr('aria-label', 'Plan steps')
              .children(
                h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Plan'), h.span.class(headerChip.muted).children(plan.label)),
                h.div.class(headerChip.separator),
                h.ol.class(styles.steps).children(
                  ...plan.steps.map((step, index) =>
                    h.li
                      .key(String(index))
                      .class(styles.step)
                      .attr('data-status', step.status)
                      .children(
                        h.span.class(styles.glyph).attr('aria-label', statusLabel[step.status]).children(glyph[step.status]),
                        h.span.class(step.status === 'completed' ? styles.contentDone : styles.content).children(step.content),
                      ),
                  ),
                ),
              ),
          ),
        ),
    })
  },
})

/** The chip on Effect UI: its read takes this instance's thread (`local`), never a sibling island's. */
export const PlanProgress = PlanProgressNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: PlanProgress, events: IslandEvents } satisfies IslandModule
