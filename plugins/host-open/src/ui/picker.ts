import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { onServerMachine, viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Schema } from 'effect'
import { hostEditors, hostOpen } from '../contracts.ts'
import { EditorId } from '../editors.ts'

/**
 * The thread header's Open split button (`thread.header.actions`, before the diff stat): pressing it opens the thread's
 * workspace folder in the editor the last open used; the chevron lists only the editors `host.editors` found on this
 * machine, plus the file manager. Split button and menu order follow t3code's `OpenInPicker` and the Codex app's toolbar.
 *
 * It draws nothing on a page served by another machine (a window would open on a screen the reader is not at, and
 * `host.open` refuses such a caller), and nothing when no editor was found: no dead end. A menu open re-reads the list
 * (cheap: the server caches it for a minute), never on a timer.
 */

const EditorRow = Schema.Struct({ id: EditorId, label: Schema.String })

export const Message = UiSchema.TaggedEnum({
  Loaded: { thread: Schema.String, editors: Schema.Array(EditorRow), preferred: Schema.NullOr(EditorId) },
  Failed: {},
  Toggled: { open: Schema.Boolean },
  /** A menu row picked, by its value: the update maps it back to a detected row before anything starts. */
  Picked: { value: Schema.String },
  /** The editor to open: the main press, or a pick that matched a detected row. */
  OpenEditor: { editor: EditorId },
  Opened: { editor: EditorId, target: Schema.String },
  Refused: { message: Schema.String },
})

/** `host.editors`: what this machine has, and which one the button presses. */
export class Load extends Command.Service<Load>()('host-open-picker/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        client.invoke(hostEditors, {}).pipe(
          Effect.match({
            onSuccess: listed => Message.Loaded({ thread: threadId, editors: listed.editors, preferred: listed.preferred }),
            // A plugin this installation does not serve, or a list this page may not read: the button is simply not there.
            onFailure: () => Message.Failed(),
          }),
        )
    }),
  )
}

/** `host.open`: one editor on the thread's own workspace folder, resolved server-side. */
export class Open extends Command.Service<Open>()('host-open-picker/Open', { args: { editor: EditorId }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return ({ editor }: { readonly editor: EditorId }) =>
        client.invoke(hostOpen, { thread: threadId, editor }).pipe(
          Effect.match({
            onSuccess: opened => Message.Opened({ editor: opened.editor, target: opened.target }),
            onFailure: error => Message.Refused({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  /** A folder with an arrow leaving it: the Open mark (Codex's toolbar glyph). */
  openIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14 3h7v7'/%3E%3Cpath d='M10 14 21 3'/%3E%3Cpath d='M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5'/%3E%3C/svg%3E")`,
  }),
}

const Model = Schema.Struct({
  thread: Schema.String,
  editors: Schema.Array(EditorRow),
  preferred: Schema.NullOr(EditorId),
  /** This page is the server's own (loopback): anywhere else the button would open a window nobody can see. */
  here: Schema.Boolean,
  loaded: Schema.Boolean,
  open: Schema.Boolean,
  error: Schema.String,
})

const Def = Html.component({ name: 'OpenInEditorPicker', model: Model, message: Message, events: IslandEvents })

/** The platform's words for its folder opener, as a person reads them. */
const fileManagerLabel = (label: string) => (label === 'File manager' ? 'Show in file manager' : `Show in ${label}`)

export const OpenInEditorPickerNoDeps = Def.make({
  init: $ =>
    $.set({
      thread: '',
      editors: [],
      preferred: null,
      here: !viewer.remote && onServerMachine(globalThis.location?.hostname ?? ''),
      loaded: false,
      open: false,
      error: '',
    }).run(Load.make()),
  update: {
    Loaded: ($, { thread, editors, preferred }) => $.evolve({ thread, editors, preferred, loaded: true }),
    Failed: $ => $.evolve({ loaded: true, editors: [], preferred: null }),
    Toggled: ($, { open }) => (open ? $.evolve({ open: true }).run(Load.make()) : $.evolve({ open: false })),
    Picked: ($, { value }) => {
      if (value === 'file-manager') return $.evolve({ open: false }).emit(IslandEvents.RunCommand({ command: 'toolscore.reveal', input: { path: '.' } }))
      const row = $.model.editors.find(editor => editor.id === value)
      // A value the menu could not hold (a stale page) closes it and starts nothing.
      return row === undefined ? $.evolve({ open: false }) : $.evolve({ open: false, error: '' }).run(Open.make({ editor: row.id }))
    },
    OpenEditor: ($, { editor }) => $.evolve({ open: false, error: '' }).run(Open.make({ editor })),
    Opened: $ => $.evolve({ error: '' }),
    Refused: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) => {
    // No page on a phone: a window opens on the server's screen, and a mismatch between page and screen is not an offer.
    if (!model.here) return h.span.attr('data-host-open', 'remote').attr('hidden', '')
    // While `host.editors` answers, the button holds its place, disabled: the thread's ⋯ shows its chips only once one
    // draws, so a button that appeared seconds later pushed every entry down (owner 2026-12-11).
    if (!model.loaded)
      return h.span
        .class(headerChip.split)
        .attr('data-host-open', 'loading')
        .attr('aria-busy', 'true')
        .children(
          h.button
            .attr('type', 'button')
            .attr('disabled', '')
            .attr('data-split-part', 'start')
            .class(headerChip.splitStart)
            .children(h.span.class(headerChip.icon, styles.openIcon).attr('aria-hidden', 'true'), 'Open'),
          h.button
            .attr('type', 'button')
            .attr('disabled', '')
            .attr('aria-label', 'Open in another editor')
            .attr('data-split-part', 'end')
            .class(headerChip.splitEnd)
            .children(h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
        )
    // An installation with no editor found (or none served to this page) draws nothing, never an empty button.
    if (model.editors.length === 0) return h.span.attr('data-host-open', 'none').attr('hidden', '')
    const preferred = model.preferred ?? model.editors[0]?.id ?? null
    // An answer with no editor is the hidden case above, reached only by a malformed load.
    if (preferred === null) return h.span.attr('data-host-open', 'none').attr('hidden', '')
    const preferredLabel = model.editors.find(editor => editor.id === preferred)?.label ?? 'the editor'
    const items = model.editors.map(editor => ({
      value: editor.id,
      // A checkmark marks the one a press repeats, as t3code's picker does.
      label: editor.id === 'file-manager' ? fileManagerLabel(editor.label) : editor.id === preferred ? `✓ ${editor.label}` : editor.label,
    }))
    return h.span
      .class(headerChip.split)
      .attr('data-split', 'open')
      .attr('data-editors', model.editors.map(editor => editor.id).join(' '))
      .children(
        h.button
          .attr('type', 'button')
          .attr('id', 'open-in-editor')
          .attr('aria-label', `Open in ${preferredLabel}`)
          .attr('data-tip', model.error === '' ? `Open the thread's folder in ${preferredLabel}` : model.error)
          .attr('data-tip-side', 'bottom')
          .attr('data-split-part', 'start')
          .class(headerChip.splitStart)
          .on('click', Message.OpenEditor({ editor: preferred }))
          .children(h.span.class(headerChip.icon, styles.openIcon).attr('aria-hidden', 'true'), 'Open'),
        Menu(h, {
          key: 'open-in-editor-menu',
          props: { open: model.open, id: 'open-in-editor-menu', items, side: 'bottom', align: 'end' },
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
                .attr('id', 'open-in-editor-menu-trigger')
                .attr('aria-label', 'Open in another editor')
                .attr('data-tip', 'Open in another editor')
                .attr('data-tip-side', 'bottom')
                .attr('data-split-part', 'end')
                .class(headerChip.splitEnd)
                .children(h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
              menu.positioner(h.div.class(headerChip.positioner)).children(
                menu.popup(h.div.class(headerChip.popup)).children(
                  h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Open in')),
                  h.div.class(headerChip.separator),
                  ...items.flatMap(item => [
                    // The file manager is the fallback, apart from the editors (t3code puts it last too).
                    ...(item.value === 'file-manager' && items.length > 1 ? [h.div.class(headerChip.separator)] : []),
                    menu.item({ element: h.div, value: item.value }).class(headerChip.entry).attr('data-editor-row', item.value).children(item.label),
                  ]),
                ),
              ),
            ),
        }),
      )
  },
})

export const OpenInEditorPicker = OpenInEditorPickerNoDeps.pipe(Component.provide([Load.layer, Open.layer], { local: true }))

export default { component: OpenInEditorPicker, events: IslandEvents } satisfies IslandModule
