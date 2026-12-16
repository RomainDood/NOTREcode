import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Effect, Schema } from 'effect'
import { workstreamThread } from '../contracts.ts'

/**
 * What the thread works on, in its header (owner 2026-12-12, beside the breadcrumb): the first item, plan or workstream
 * `workstream.link` recorded, by id, as Linear's and GitHub's headers show `ENG-42` and `#412`; the others behind `+N`.
 * A press opens the Work panel on that node. A thread linked to nothing draws nothing.
 */

const Linked = Schema.Struct({ id: Schema.String, title: Schema.String, kind: Schema.String })

export const Message = UiSchema.TaggedEnum({
  Loaded: { nodes: Schema.Array(Linked) },
  Failed: {},
  Toggled: { open: Schema.Boolean },
  Picked: { value: Schema.String },
})

export class Load extends Command.Service<Load>()('workstream-thread-chip/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Failed())
          : client.invoke(workstreamThread, { threadId }).pipe(
              Effect.match({
                onSuccess: work => Message.Loaded({ nodes: work.nodes.map(node => ({ id: node.id, title: node.title, kind: node.kind })) }),
                onFailure: () => Message.Failed(),
              }),
            )
    }),
  )
}

const styles = {
  /** A work item's mark: a square with a check line, the Work panel's own glyph. */
  workIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='4' y='4' width='16' height='16' rx='3'/%3E%3Cpath d='m9 12 2 2 4-4'/%3E%3C/svg%3E")`,
  }),
  id: css.class({ maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }),
}

const Model = Schema.Struct({ nodes: Schema.Array(Linked), loaded: Schema.Boolean, open: Schema.Boolean })

const Def = Html.component({ name: 'ThreadWorkChip', model: Model, message: Message, events: IslandEvents })

const openNode = (id: string) => IslandEvents.OpenPanel({ kind: 'workstream.work', params: { item: id } })

export const ThreadWorkChipNoDeps = Def.make({
  init: $ => $.set({ nodes: [], loaded: false, open: false }).run(Load.make()),
  update: {
    Loaded: ($, { nodes }) => $.evolve({ nodes, loaded: true }),
    Failed: $ => $.evolve({ nodes: [], loaded: true }),
    Toggled: ($, { open }) => $.evolve({ open }),
    Picked: ($, { value }) => {
      const closed = $.evolve({ open: false })
      return $.model.nodes.some(node => node.id === value) ? closed.emit(openNode(value)) : closed
    },
  },
  view: (h, model) => {
    const [first, ...rest] = model.nodes
    if (first === undefined) return h.span.attr('data-thread-work', model.loaded ? 'none' : 'loading').attr('hidden', '')
    const chip = h.button
      .attr('type', 'button')
      .attr('data-thread-work', first.id)
      .attr('aria-label', `Works on ${first.kind} ${first.id}: ${first.title}`)
      .attr('data-tip', first.title)
      .attr('data-tip-side', 'bottom')
      .class(headerChip.chip)
      .on('click', Message.Picked({ value: first.id }))
      .children(h.span.class(headerChip.icon, styles.workIcon).attr('aria-hidden', 'true'), h.span.class(headerChip.label, styles.id).children(first.id))
    if (rest.length === 0) return chip
    return h.span
      .attr('data-thread-work-group', '')
      .attr('style', 'display: inline-flex; align-items: center')
      .children(
        chip,
        Menu(h, {
          key: 'thread-work-menu',
          props: {
            open: model.open,
            id: 'thread-work-menu',
            items: rest.map(node => ({ value: node.id, label: `${node.id} ${node.title}` })),
            side: 'bottom',
            align: 'end',
          },
          onEmit: {
            Picked: ({ value }) => Message.Picked({ value }),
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
                .attr('id', 'thread-work-more')
                .attr('aria-label', `${String(rest.length)} more linked work`)
                .class(headerChip.chip)
                .children(`+${String(rest.length)}`),
              menu
                .positioner(h.div.class(headerChip.positioner))
                .children(
                  menu
                    .popup(h.div.class(headerChip.popup))
                    .children(
                      h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Also works on')),
                      h.div.class(headerChip.separator),
                      ...rest.map(node =>
                        menu
                          .item({ element: h.div, value: node.id })
                          .class(headerChip.entry)
                          .attr('data-thread-work-row', node.id)
                          .children(h.span.class(styles.id).children(node.id), ' ', node.title),
                      ),
                    ),
                ),
            ),
        }),
      )
  },
})

export const ThreadWorkChip = ThreadWorkChipNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: ThreadWorkChip, events: IslandEvents } satisfies IslandModule
