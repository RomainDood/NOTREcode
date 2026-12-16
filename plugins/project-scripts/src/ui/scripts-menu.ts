import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { processesList } from '@notrecode/processes/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Effect, Schema, Struct } from 'effect'
import { projectScriptsList, projectScriptsRun, projectScriptsStop } from '../contracts.ts'

/**
 * The thread header's ▶ menu (t3code's project script buttons, VS Code's Run Task): the project's scripts, a running one
 * marked with a dot and offered as Stop. A pick runs it in this thread's workspace; one with a preview address opens the
 * thread's preview on it. Nothing is drawn while the project declares no script, so a project without any keeps its bar.
 */

const ScriptRow = Schema.Struct({ id: Schema.String, name: Schema.String, process: Schema.String, previewUrl: Schema.optionalKey(Schema.String) })

export const Message = UiSchema.TaggedEnum({
  Loaded: { scripts: Schema.Array(ScriptRow), running: Schema.Array(Schema.String) },
  Failed: {},
  Toggled: { open: Schema.Boolean },
  Picked: { value: Schema.String },
  Ran: { previewUrl: Schema.NullOr(Schema.String) },
  Stopped: {},
  Refused: { message: Schema.String },
})

/** The scripts, and which of their processes run now (`processes.list`): read when the bar draws and when the menu opens. */
export class Load extends Command.Service<Load>()('project-scripts-menu/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const listed = yield* client.invoke(projectScriptsList, {})
          // The list of processes is a convenience: without it the menu still runs scripts, it only cannot mark them.
          const processes = listed.scripts.length === 0 ? [] : yield* client.invoke(processesList, {}).pipe(Effect.orElseSucceed(() => []))

          const names = new Set(listed.scripts.map(script => script.process))
          return Message.Loaded({
            scripts: listed.scripts.map(script => Struct.pick(script, ['id', 'name', 'process', 'previewUrl'])),
            running: processes.filter(process => process.status === 'running' && names.has(process.name)).map(process => process.name),
          })
        }).pipe(Effect.catch(() => Effect.succeed(Message.Failed())))
    }),
  )
}

/** `projectScripts.run` in this thread's workspace. */
export class Run extends Command.Service<Run>()('project-scripts-menu/Run', { args: { id: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return ({ id }: { readonly id: string }) =>
        client.invoke(projectScriptsRun, threadId === '' ? { id } : { id, thread: threadId }).pipe(
          Effect.match({
            onSuccess: ran => Message.Ran({ previewUrl: ran.previewUrl }),
            onFailure: error => Message.Refused({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `projectScripts.stop`. */
export class Stop extends Command.Service<Stop>()('project-scripts-menu/Stop', { args: { id: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client
          .invoke(projectScriptsStop, { id })
          .pipe(Effect.match({ onSuccess: () => Message.Stopped(), onFailure: error => Message.Refused({ message: describeError(error) }) }))
    }),
  )
}

const styles = {
  // A phone's bar has no room for it: the palette's Run rows and `notre scripts run` reach the same scripts there.
  root: css.class({ display: 'inline-flex', flex: 'none', phone: { display: 'none' } }),
  playIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolygon points='6 3 20 12 6 21 6 3'/%3E%3C/svg%3E")`,
  }),
  dot: css.class({ display: 'inline-block', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'success' }),
  entry: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
}

const Model = Schema.Struct({
  scripts: Schema.Array(ScriptRow),
  running: Schema.Array(Schema.String),
  loaded: Schema.Boolean,
  open: Schema.Boolean,
  error: Schema.String,
})

const Def = Html.component({ name: 'ProjectScriptsMenu', model: Model, message: Message, events: IslandEvents })

export const ProjectScriptsMenuNoDeps = Def.make({
  init: $ => $.set({ scripts: [], running: [], loaded: false, open: false, error: '' }).run(Load.make()),
  update: {
    Loaded: ($, { scripts, running }) => $.evolve({ scripts, running, loaded: true }),
    Failed: $ => $.evolve({ scripts: [], running: [], loaded: true }),
    Toggled: ($, { open }) => (open ? $.evolve({ open: true }).run(Load.make()) : $.evolve({ open: false })),
    Picked: ($, { value }) => {
      const [verb = '', id = ''] = value.split(':')
      const script = $.model.scripts.find(each => each.id === id)
      if (script === undefined) return $.evolve({ open: false })
      return $.evolve({ open: false, error: '' }).run(verb === 'stop' ? Stop.make({ id }) : Run.make({ id }))
    },
    // A script with a preview address shows it beside the thread, as t3code's preview opens on a dev server.
    Ran: ($, { previewUrl }) => {
      const next = $.evolve({ error: '' }).run(Load.make())
      return previewUrl === null ? next : next.emit(IslandEvents.RunCommand({ command: 'processes.preview.open', input: { url: previewUrl } }))
    },
    Stopped: $ => $.evolve({ error: '' }).run(Load.make()),
    Refused: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) => {
    if (!model.loaded || model.scripts.length === 0) return h.span.attr('data-project-scripts', model.loaded ? 'none' : 'loading').attr('hidden', '')
    const running = new Set(model.running)
    const items = model.scripts.flatMap(script =>
      running.has(script.process) ? [{ value: `stop:${script.id}`, label: `Stop ${script.name}` }] : [{ value: `run:${script.id}`, label: script.name }],
    )
    const busy = model.scripts.filter(script => running.has(script.process)).length
    return h.span.class(styles.root).children(
      Menu(h, {
        key: 'project-scripts-menu',
        props: { open: model.open, id: 'project-scripts-menu', items, side: 'bottom', align: 'end' },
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
              .attr('id', 'project-scripts-trigger')
              .attr('aria-label', busy === 0 ? 'Run a script' : `Run a script, ${busy} running`)
              .attr('data-tip', model.error === '' ? 'Run a script' : model.error)
              .attr('data-tip-side', 'bottom')
              .attr('data-running', String(busy))
              .class(headerChip.outlined)
              .children(
                h.span.class(headerChip.icon, styles.playIcon).attr('aria-hidden', 'true'),
                ...(busy === 0 ? [] : [h.span.class(styles.dot).attr('aria-hidden', 'true')]),
                h.span.class(headerChip.chevron).attr('aria-hidden', 'true'),
              ),
            menu.positioner(h.div.class(headerChip.positioner)).children(
              menu.popup(h.div.class(headerChip.popup)).children(
                h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Run')),
                h.div.class(headerChip.separator),
                ...model.scripts.map(script => {
                  const on = running.has(script.process)
                  return menu
                    .item({ element: h.div, value: `${on ? 'stop' : 'run'}:${script.id}` })
                    .class(headerChip.entry, styles.entry)
                    .attr('data-script-row', script.id)
                    .attr('data-running', String(on))
                    .children(...(on ? [h.span.class(styles.dot).attr('aria-hidden', 'true'), `Stop ${script.name}`] : [script.name]))
                }),
              ),
            ),
          ),
      }),
    )
  },
})

export const ProjectScriptsMenu = ProjectScriptsMenuNoDeps.pipe(Component.provide([Load.layer, Run.layer, Stop.layer], { local: true }))

export default { component: ProjectScriptsMenu, events: IslandEvents } satisfies IslandModule
