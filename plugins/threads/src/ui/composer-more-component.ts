import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { type ComposerCommand, uiContributions } from '@notrecode/runtime-contracts/ui'
import { Effect, Record, Schema } from 'effect'
import { classes, popupHeight } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { folderPicker } from '@notrecode/web-plugin/folder-picker'

/**
 * DSH's more-actions menu beside the composer's model (owner round 5, r5-img7): the actions a thread's plugins offer
 * there (`ComposerCommand` with `more: true`: Ask a side question, plan mode, Saved prompts…, Rewind to an earlier
 * turn…), then the page's own Reuse your last message. A pick runs the entry's page command through the shell, as the
 * palette does, or its operation on this thread.
 */

const Entry = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.String,
  section: Schema.String,
  needsThread: Schema.Boolean,
  run: Schema.Json,
})
type Entry = typeof Entry.Type

/** `folderId`: the composer's folder picker, which a tight pane folds into this menu. */
const MoreProps = Schema.Struct({ id: Schema.String, threadId: Schema.String, folderId: Schema.String })

/** The folder chip this menu stands in for while a tight pane hides it: its name, and whether it can still be chosen. */
const FoldedFolder = Schema.Struct({ name: Schema.String, choosable: Schema.Boolean })

const MoreMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  Loaded: { entries: Schema.Array(Entry) },
  /** What a phone folded out of its composer row: the folder chip, and whether the usage toggle is drawn here instead. */
  Folded: { folder: Schema.NullOr(FoldedFolder), meter: Schema.NullOr(Schema.Boolean) },
  ToggledUsage: { meter: Schema.Boolean },
  Picked: { value: Schema.String },
  Ran: { error: Schema.String },
})

/** The page's own entry, after the plugins': the last message you sent, back in the box. */
const reuse = 'page:reuse'
/** The folder chip, folded into this menu by a tight pane (`paneTight`). */
const folderEntry = 'page:folder'
/** The usage ⓘ beside the seat chip, folded into this menu on a phone (the row has no room for it). */
const usageEntry = 'page:usage'

/**
 * Whether the composer this menu sits in shows its folder chip: the container query (`paneTight`) decides on screen,
 * and the menu reads that once as it opens, so the two never disagree. The usage ⓘ is the same: a phone folds it here.
 */
const ReadFolder = Command.make('composer-more/ReadFolded', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    // The new-thread page seats its chip in the start bar under the card, an open thread in the card: the panel holds one.
    const menu = document.getElementById(menuId)
    const panel = menu?.closest('[data-thread-panel]') ?? menu?.closest('[data-part="composer-card"]')
    const chip = panel?.querySelector<HTMLElement>('[data-project-chip]')
    const toggle = panel?.querySelector<HTMLElement>('[data-meter-toggle]')
    const meter =
      toggle === null || toggle === undefined || toggle.checkVisibility({ visibilityProperty: true }) ? null : toggle.querySelector('input')?.checked === true
    if (chip === null || chip === undefined || chip.checkVisibility({ visibilityProperty: true })) return MoreMessage.Folded({ folder: null, meter })
    return MoreMessage.Folded({ folder: { name: chip.textContent.trim(), choosable: chip.tagName === 'BUTTON' }, meter })
  }),
)

/** The folded usage ⓘ: the same checkbox press the row's toggle took, so the meter line keeps its one state. */
const ToggleUsage = Command.make('composer-more/ToggleUsage', { args: {} }, () =>
  Effect.sync(() => {
    const input = document.querySelector<HTMLInputElement>('[data-meter-toggle] > input')
    input?.click()
    return MoreMessage.ToggledUsage({ meter: input?.checked === true })
  }),
)

/** The folded chip's entry: its picker opens where the chip sits, as a press on the chip would. */
const OpenFolder = Command.make('composer-more/OpenFolder', { args: { pickerId: Schema.String } }, ({ pickerId }) =>
  Effect.sync(() => (folderPicker.open(pickerId), MoreMessage.Ran({ error: '' }))),
)

const entryOf = (command: ComposerCommand): Entry => ({
  id: command.id,
  title: command.title,
  icon: command.icon ?? 'dots',
  section: command.section,
  needsThread: command.needsThread === true,
  run: command.run,
})

/** The entries plugins offer in this menu, read when it opens: a plugin that turned on since is there. */
class LoadEntries extends Command.Service<LoadEntries>()('composer-more/Load', { args: {}, success: MoreMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(uiContributions, {}).pipe(
          Effect.map(entries =>
            MoreMessage.Loaded({ entries: entries.flatMap(entry => (entry._tag === 'ComposerCommand' && entry.more === true ? [entryOf(entry)] : [])) }),
          ),
          Effect.orElseSucceed(() => MoreMessage.Loaded({ entries: [] })),
        )
    }),
  )
}

const RunPayload = Schema.Union([
  Schema.TaggedStruct('Page', { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }),
  Schema.TaggedStruct('Operation', { operation: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }),
])

/** An entry's run: a page command through the shell, or its operation on this thread (`{threadId}` in its input). */
class RunEntry extends Command.Service<RunEntry>()('composer-more/Run', { args: { run: Schema.Json, threadId: Schema.String }, success: MoreMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ run, threadId }) =>
        Schema.decodeUnknownEffect(RunPayload)(run).pipe(
          Effect.flatMap((payload): Effect.Effect<unknown, unknown> => {
            if (payload._tag === 'Page') return Effect.sync(() => composerRequest({ _tag: 'RunPage', command: { id: payload.command, input: payload.input } }))
            const input = Record.map(payload.input, value => (value === '{threadId}' ? threadId : value))
            return client
              .invokeById(payload.operation, input)
              .pipe(Effect.tap(() => Effect.sync(() => composerRequest({ _tag: 'Ran', threadId, operation: payload.operation }))))
          }),
          Effect.as(MoreMessage.Ran({ error: '' })),
          Effect.catch(error => Effect.succeed(MoreMessage.Ran({ error: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '260px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'md',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    touch: { minHeight: '44px' },
  }),
  icon: css.class({ flex: 'none', color: 'fg-muted' }),
  separator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
}

const MoreDef = Html.component({
  name: 'ComposerMore',
  props: MoreProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    entries: Schema.Array(Entry),
    error: Schema.String,
    folder: Schema.NullOr(FoldedFolder),
    /** `null` when the row draws the usage ⓘ; else whether its meter line is on, as this menu's entry toggles it. */
    meter: Schema.NullOr(Schema.Boolean),
  }),
  message: MoreMessage,
})

/** DSH groups the menu: the thread's own actions, then the commands, the page's entry last. */
const sectionOrder = ['thread', 'commands', 'mcp']

const ComposerMoreNoDeps = MoreDef.make({
  init: $ => $.set({ open: false, entries: [], error: '', folder: null, meter: null }),
  update: {
    Toggled: ($, { open }) =>
      open
        ? $.evolve({ open, error: '' })
            .run(LoadEntries.make())
            .run(ReadFolder.make({ menuId: $.props.id }))
        : $.evolve({ open }),
    Loaded: ($, { entries }) => $.evolve({ entries }),
    Folded: ($, { folder, meter }) => $.evolve({ folder, meter }),
    ToggledUsage: ($, { meter }) => $.evolve({ meter }),
    Picked: ($, { value }) => {
      const closed = $.evolve({ open: false })
      if (value === folderEntry) return $.model.folder?.choosable === true ? closed.run(OpenFolder.make({ pickerId: $.props.folderId })) : closed
      if (value === usageEntry) return closed.run(ToggleUsage.make())
      if (value === reuse) return closed.run(RunEntry.make({ run: { _tag: 'Page', command: 'page.composer.reuse', input: {} }, threadId: $.props.threadId }))
      const entry = $.model.entries.find(each => each.id === value)
      return entry === undefined ? closed : closed.run(RunEntry.make({ run: entry.run, threadId: $.props.threadId }))
    },
    Ran: ($, { error }) => (error === '' ? $ : $.evolve({ error, open: true })),
  },
  view: (h, model) => {
    const usable = model.entries
      .filter(entry => h.props.threadId !== '' || !entry.needsThread)
      .toSorted((a, b) => sectionOrder.indexOf(a.section) - sectionOrder.indexOf(b.section))
    const folder =
      model.folder === null ? [] : [{ value: folderEntry, label: `Folder: ${model.folder.name}`, icon: 'folder', disabled: !model.folder.choosable }]
    const usage =
      model.meter === null
        ? []
        : [{ value: usageEntry, label: model.meter ? 'Hide usage of this thread' : 'Usage of this thread', icon: 'chart', disabled: false }]
    const pageEntries = [
      ...folder,
      ...usage,
      ...(h.props.threadId === '' ? [] : [{ value: reuse, label: 'Reuse your last message', icon: 'copy', disabled: false }]),
    ]
    const items = [
      ...usable.map(entry => ({ value: entry.id, label: entry.title })),
      ...pageEntries.map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled })),
    ]
    const iconOf = (name: string) => (isMask(name) ? iconMasks[name] : iconMasks.dots)
    return Menu(h, {
      key: 'composer-more',
      props: { open: model.open, id: `${h.props.id}-menu`, items, side: 'top', align: 'end' },
      onEmit: {
        Picked: ({ value }) => MoreMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => MoreMessage.Toggled({ open: true }),
        RequestedClose: () => MoreMessage.Toggled({ open: false }),
      },
      view: menu =>
        h.span.children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .attr('id', h.props.id)
            .attr('aria-label', 'More actions')
            .attr('data-tip', 'More actions')
            .attr('data-tip-side', 'top')
            .class(buttonClasses.iconHeader)
            .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
          menu.positioner(h.div.class(styles.positioner)).children(
            menu.popup(h.div.class(classes(styles.popup, popupHeight)).attr('data-composer-more', '')).children(
              ...usable.map(entry =>
                menu
                  .item({ element: h.div, value: entry.id })
                  .class(styles.entry)
                  .attr('data-more-entry', entry.id)
                  .children(h.span.class(`${iconOf(entry.icon)} ${styles.icon}`).attr('aria-hidden', 'true'), entry.title),
              ),
              ...(pageEntries.length === 0 || usable.length === 0 ? [] : [h.div.class(styles.separator)]),
              ...pageEntries.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(styles.entry)
                  .attr('data-more-entry', entry.value)
                  .children(h.span.class(`${iconOf(entry.icon)} ${styles.icon}`).attr('aria-hidden', 'true'), entry.label),
              ),
              ...(model.error === '' ? [] : [h.p.class(styles.error).attr('role', 'alert').children(model.error)]),
            ),
          ),
        ),
    })
  },
})

export const ComposerMore = ComposerMoreNoDeps.pipe(Component.provide([LoadEntries.layer, RunEntry.layer], { local: true }))
