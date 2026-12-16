import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Effect, Schema } from 'effect'
import { processesList } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * DSH's ports in the thread's top bar (owner round 5, r5-img6): "2 ports", the ports the thread's running processes were
 * given (`processes.start`'s named ports, exported as `NOTRECODE_PORT_<NAME>`), opening one row per port with its Open link.
 * A slot item of `thread.header.lead`, after the plan's progress. A thread with no running process on a port draws
 * nothing.
 *
 * It reads `processes.list` for its thread when it mounts and again each time it opens; the supervisor owns the records.
 */

const Port = Schema.Struct({ process: Schema.String, name: Schema.String, port: Schema.Int })
type Port = typeof Port.Type

export const Message = UiSchema.TaggedEnum({
  Loaded: { ports: Schema.Array(Port) },
  Failed: { message: Schema.String },
  Toggled: { open: Schema.Boolean },
  Retried: {},
})

/** The running processes of this slot item's thread, one row per named port, lowest port first. */
export class Load extends Command.Service<Load>()('ports/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Loaded({ ports: [] }))
          : client.invoke(processesList, { thread: threadId }).pipe(
              Effect.match({
                onSuccess: processes =>
                  Message.Loaded({
                    ports: processes
                      .filter(process => process.status === 'running')
                      .flatMap(process => Object.entries(process.ports).map(([name, port]) => ({ process: process.name, name, port })))
                      .toSorted((left, right) => left.port - right.port),
                  }),
                onFailure: error => Message.Failed({ message: `The ports could not be read (${describeError(error)}). Click to retry.` }),
              }),
            )
    }),
  )
}

const styles = {
  globeIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cpath d='M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20'/%3E%3Cpath d='M2 12h20'/%3E%3C/svg%3E")`,
  }),
  // DSH writes the count in the code face: it is a number of sockets, not prose.
  count: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  port: css.class({ flex: 'none', fontFamily: 'mono', fontSize: 'xs' }),
  owner: css.class({ flex: '1 1 auto', minWidth: 0, color: 'fg-muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  open: css.class({ flex: 'none', color: 'accent' }),
}

const Model = Schema.Struct({ ports: Schema.NullOr(Schema.Array(Port)), error: Schema.String, open: Schema.Boolean })

/** The port on the machine this page reached: the server runs the processes, so its host is the page's host. */
const urlOf = (port: number) => {
  const page = globalThis.location
  const host = page === undefined || page.hostname === '' ? 'localhost' : page.hostname
  return `http://${host}:${port}`
}

const words = (ports: ReadonlyArray<Port>) => TextKit.plural({ count: ports.length, one: 'port' })

const Def = Html.component({ name: 'Ports', model: Model, message: Message, events: IslandEvents })

export const PortsNoDeps = Def.make({
  init: $ => $.set({ ports: null, error: '', open: false }).run(Load.make()),
  update: {
    Loaded: ($, { ports }) => $.evolve({ ports, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Retried: $ => $.run(Load.make()),
    // Opening reads the processes again, because a dev server starts and stops between two looks.
    Toggled: ($, { open }) => (open ? $.evolve({ open }).run(Load.make()) : $.evolve({ open })),
  },
  view: (h, model) => {
    if (model.ports === null && model.error !== '')
      return h.button
        .attr('type', 'button')
        .attr('data-ports', 'failed')
        .attr('data-tip', model.error)
        .attr('data-tip-side', 'bottom')
        .class(headerChip.chip)
        .on('click', Message.Retried())
        .children(h.span.class(headerChip.icon, styles.globeIcon).attr('aria-hidden', 'true'), 'Ports unavailable')
    const ports = model.ports
    if (ports === null || ports.length === 0) return h.span.attr('data-ports', ports === null ? 'loading' : 'none').attr('hidden', '')
    const keyOf = (port: Port) => `${port.process}:${port.name}`
    return Menu(h, {
      key: 'ports-menu',
      props: {
        open: model.open,
        id: 'ports-menu',
        items: ports.map(port => ({ value: keyOf(port), label: `${port.port} ${port.name} ${port.process}` })),
        side: 'bottom',
        align: 'start',
      },
      onEmit: {
        Picked: () => Message.Toggled({ open: false }),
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
            .attr('id', 'ports-chip')
            .attr('data-ports', String(ports.length))
            .attr('aria-label', `${words(ports)} this thread's processes listen on`)
            .attr('data-tip', ports.map(port => `:${port.port} ${port.name}`).join(' · '))
            .attr('data-tip-side', 'bottom')
            .class(headerChip.chip)
            .children(h.span.class(headerChip.icon, styles.globeIcon).attr('aria-hidden', 'true'), h.span.class(styles.count).children(words(ports))),
          menu.positioner(h.div.class(headerChip.positioner)).children(
            menu
              .popup(h.div.class(headerChip.popup))
              .attr('aria-label', 'Ports')
              .children(
                h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Ports'), h.span.class(headerChip.muted).children(words(ports))),
                h.div.class(headerChip.separator),
                ...ports.map(port =>
                  menu
                    .linkItem({ element: h.a.key(keyOf(port)), value: keyOf(port) })
                    .attr('href', urlOf(port.port))
                    .attr('target', '_blank')
                    .attr('rel', 'noopener noreferrer')
                    .attr('data-port', String(port.port))
                    .class(headerChip.entry)
                    .children(
                      h.span.class(styles.port).children(`:${port.port}`),
                      h.span.class(styles.owner).children(`${port.name} · ${port.process}`),
                      h.span.class(styles.open).children('Open'),
                    ),
                ),
              ),
          ),
        ),
    })
  },
})

/** The chip on Effect UI: its read takes this instance's thread (`local`), never a sibling island's. */
export const Ports = PortsNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: Ports, events: IslandEvents } satisfies IslandModule
