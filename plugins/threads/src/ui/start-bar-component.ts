import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Clock, Effect, Schema } from 'effect'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { HostCall } from '@notrecode/web-plugin/host-call'
import { compactAge } from '@notrecode/web-plugin/compact-age'

/**
 * Where a new thread works, beside its folder chip on the new-thread page: t3code's run context ("Current checkout" /
 * "New worktree" and its branch, "Run on" a machine) and DSH's own workspace. The choices are the owner plugins'
 * operations: `workspaces.startOptions` says what the project can start from (its bookmarks or branches, local and
 * remote, and its other workspaces or worktrees, each with its last revision) and what was chosen last,
 * `workspaces.startDefault` remembers a pick per project, and `web.servers` lists the paired servers a thread can start
 * on. The page keeps the picks (`page.composer.where`, `page.composer.host`); this view only draws and emits them.
 */

const StartMode = Schema.Literals(['folder', 'workspace'])

const StartVcs = Schema.NullOr(Schema.Literals(['jj', 'git', 'multi']))

const LastRevision = { date: Schema.NullOr(Schema.Number), author: Schema.String, description: Schema.String }
const StartBase = Schema.Struct({ base: Schema.String, name: Schema.String, remote: Schema.NullOr(Schema.String), ...LastRevision })
const StartWorkspace = Schema.Struct({ name: Schema.String, path: Schema.String, ...LastRevision })
const StartOptions = Schema.Struct({
  project: Schema.String,
  vcs: StartVcs,
  bases: Schema.Array(StartBase),
  workspaces: Schema.Array(StartWorkspace),
  base: Schema.String,
  mode: StartMode,
})
const decodeOptions = Schema.decodeUnknownEffect(StartOptions)
const decodeServers = Schema.decodeUnknownEffect(Schema.Struct({ servers: Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String })) }))

const StartBarProps = Schema.Struct({
  id: Schema.String,
  /** The folder chosen on the page (`''` is the server's own). */
  project: Schema.String,
  /** The paired server the thread starts on; `''` is this machine. */
  host: Schema.String,
  mode: StartMode,
  base: Schema.String,
  /** A computer pairing in the background (Add a machine…'s Connect): the chip says so, and a refusal waits on it. */
  pending: Schema.NullOr(Schema.Struct({ name: Schema.String, failed: Schema.Boolean })),
  /** Back from Add a machine…: the bar is drawn with Runs on open. */
  openHost: Schema.Boolean,
})

export const StartBarEvents = UiSchema.TaggedEnum({
  /** What the project can start from, and the remembered pick the page starts with. */
  Loaded: { project: Schema.String, host: Schema.String, vcs: StartVcs, base: Schema.String, mode: StartMode },
  ChoseWhere: { mode: StartMode, base: Schema.String },
  /** An existing workspace or worktree: the thread works in that checkout, as if it were the chosen folder. */
  ChoseFolder: { project: Schema.String },
  ChoseHost: { host: Schema.String },
  /** Add a machine…: the page opens the guided pairing (`page.composer.machine.add`). */
  RequestedAddMachine: {},
  /** Runs on closed or picked: a Back that reopened it is answered. */
  AnsweredHost: {},
})

/** Which bookmarks or branches the menu offers to start from: the local ones, or the remotes' (GitHub's branch picker). */
const RefScope = Schema.Literals(['local', 'remote'])
type RefScope = typeof RefScope.Type

export const StartBarMessage = UiSchema.TaggedEnum({
  /** `now` dates each row's last revision ("3h", "2d") without the view reading a clock. */
  LoadedOptions: { options: Schema.NullOr(StartOptions), now: Schema.Number },
  LoadedHosts: { hosts: Schema.Array(Schema.String) },
  ToggledWhere: { open: Schema.Boolean },
  ToggledHost: { open: Schema.Boolean },
  Typed: { value: Schema.String },
  FilteredRefs: { refs: RefScope },
  Picked: { value: Schema.String },
  Remembered: { error: Schema.String },
  Focused: {},
})

/** The project's start options, on this machine or through the paired server; `null` where no workspace plugin answers. */
export class LoadOptions extends Command.Service<LoadOptions>()('start-bar/Options', {
  args: { project: Schema.String, host: Schema.String },
  success: StartBarMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project, host }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          // No folder is a plain chat: nothing to start a workspace from, and never the server's own folder.
          if (project === '') return StartBarMessage.LoadedOptions({ options: null, now })
          return yield* HostCall.call(client, { host, operation: 'workspaces.startOptions', input: { project } }).pipe(
            Effect.flatMap(decodeOptions),
            Effect.map(options => StartBarMessage.LoadedOptions({ options, now })),
            Effect.orElseSucceed(() => StartBarMessage.LoadedOptions({ options: null, now })),
          )
        })
    }),
  )
}

export class LoadHosts extends Command.Service<LoadHosts>()('start-bar/Hosts', { args: {}, success: StartBarMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('web.servers', {}).pipe(
          Effect.flatMap(decodeServers),
          Effect.map(answer => StartBarMessage.LoadedHosts({ hosts: answer.servers.map(server => server.name) })),
          Effect.orElseSucceed(() => StartBarMessage.LoadedHosts({ hosts: [] })),
        )
    }),
  )
}

/** A pick is remembered for the project, where the next new thread there starts (`workspaces.startDefault`). */
export class Remember extends Command.Service<Remember>()('start-bar/Remember', {
  args: { project: Schema.String, host: Schema.String, mode: StartMode, base: Schema.String },
  success: StartBarMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project, host, mode, base }) =>
        HostCall.call(client, { host, operation: 'workspaces.startDefault', input: base === '' ? { project, mode } : { project, mode, base } }).pipe(
          Effect.as(StartBarMessage.Remembered({ error: '' })),
          Effect.catch(error => Effect.succeed(StartBarMessage.Remembered({ error: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  // Its chips are the start row's own items: the row wraps or scrolls them with the folder chip.
  bar: css.class({ display: 'contents' }),
  pendingDot: css.class({ flex: 'none', width: '8px', height: '8px', marginInline: 0.5, borderRadius: 'full' }),
  connectingDot: css.class({
    backgroundColor: 'warning',
    animation: 'pulse 1.4s ease-in-out infinite',
    '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
  }),
  failedDot: css.class({ backgroundColor: 'danger' }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    maxWidth: '240px',
    height: '28px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { height: '44px', maxWidth: '180px' },
  }),
  quiet: css.class({ cursor: 'default', _hover: { backgroundColor: 'transparent', color: 'fg-muted' } }),
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    width: '300px',
    maxHeight: 'min(400px, 50dvh, var(--available-height, 400px))',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
    // A phone's menu is a bottom sheet, as the folder picker's is.
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      width: 'auto',
      maxHeight: '80dvh',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      paddingBottom: 1.5,
    },
  }),
  wide: css.class({ width: '380px' }),
  searchRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flex: 'none', marginBottom: 0.5 }),
  search: css.class({
    boxSizing: 'border-box',
    flex: 1,
    minWidth: 0,
    width: '100%',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    appearance: 'none',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: '44px', fontSize: 'lg' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, overflowY: 'auto' }),
  // Linear's and GitHub's two-way scope switch: one quiet segmented control beside the search.
  scopes: css.class({
    display: 'inline-flex',
    flex: 'none',
    padding: 0.25,
    gap: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  scope: css.class({
    height: '26px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { height: '40px', paddingInline: 1.5 },
  }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 'px' }),
  // VS Code's "Checkout to…" row: the name and its age on the first line, who and what on the second.
  rich: css.class({ alignItems: 'flex-start', paddingBlock: 0.75 }),
  lines: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: 1, minWidth: 0 }),
  title: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  name: css.class({ flex: 1, minWidth: 0 }),
  age: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  meta: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  heading: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  label: css.class({ flex: 1, minWidth: 0 }),
  check: css.class({ flex: 'none', color: 'fg-muted' }),
  spacer: css.class({ flex: 'none', width: '16px' }),
  separator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  lead: css.class({ marginTop: 0.25 }),
  note: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'xs' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
}

const StartBarModel = Schema.Struct({
  options: Schema.NullOr(StartOptions),
  now: Schema.Number,
  refs: RefScope,
  hosts: Schema.Array(Schema.String),
  whereOpen: Schema.Boolean,
  hostOpen: Schema.Boolean,
  query: Schema.String,
  error: Schema.String,
})
type StartBarModel = typeof StartBarModel.Type

const HostChip = Html.ref('StartBarHostChip', 'button')

const StartBarDef = Html.component({ name: 'StartBar', props: StartBarProps, model: StartBarModel, message: StartBarMessage, events: StartBarEvents })

/** jj calls it a workspace, git a worktree: the label follows the repository, as t3code's and DSH's do. */
const workspaceLabel = (vcs: typeof StartVcs.Type) => (vcs === 'git' ? 'New worktree' : 'New workspace')

interface Row {
  readonly value: string
  readonly label: string
  readonly section: string
  readonly selected: boolean
  /** Who wrote the last revision and what it says, under the name; `''` for a one-line row. */
  readonly meta?: string
  /** When that revision was committed, epoch milliseconds. */
  readonly date?: number | null
}

const metaOf = (entry: { readonly author: string; readonly description: string }) =>
  [entry.author, entry.description === '' ? '(no description)' : entry.description].filter(part => part !== '').join(' · ')

const folderName = (project: string) => project.split('/').findLast(part => part !== '') ?? project

const whereRows = (model: StartBarModel, props: typeof StartBarProps.Type): ReadonlyArray<Row> => {
  const options = model.options
  const project = options?.project ?? props.project
  const inFolder: Row = { value: 'mode:folder', label: folderName(project), section: 'folder', selected: props.mode === 'folder', meta: project }
  if (options === null || options.vcs === null) return [inFolder]
  const needle = model.query.trim().toLowerCase()
  const matches = (...texts: ReadonlyArray<string>) => needle === '' || texts.some(text => text.toLowerCase().includes(needle))
  const chosenBase = props.base === '' ? options.base : props.base
  const workspaces = options.workspaces
    .filter(entry => matches(entry.name, entry.path, entry.author, entry.description))
    .map(entry => ({
      value: `workspace:${entry.path}`,
      label: entry.name,
      section: 'workspaces',
      selected: false,
      meta: entry.description === '' && entry.author === '' ? entry.path : metaOf(entry),
      date: entry.date,
    }))
  const bases = options.bases
    .filter(entry => (entry.remote === null) === (model.refs === 'local') && matches(entry.base, entry.author, entry.description))
    .map(entry => ({
      value: `base:${entry.base}`,
      label: entry.base,
      section: 'bases',
      selected: props.mode === 'workspace' && entry.base === chosenBase,
      meta: metaOf(entry),
      date: entry.date,
    }))
  return [...(matches(inFolder.label, project) ? [inFolder] : []), ...workspaces, ...bases]
}

const hostRows = (model: StartBarModel, props: typeof StartBarProps.Type): ReadonlyArray<Row> => [
  { value: 'host:', label: 'This machine', section: 'Runs on', selected: props.host === '' },
  ...model.hosts.map(name => ({ value: `host:${name}`, label: name, section: 'Runs on', selected: props.host === name })),
]

/** The Runs on menu's last row (Linear's and Raycast's "Add…" at a list's foot): never a host name, which is `host:<name>`. */
const addMachineValue = 'add-machine'

/** What a Works row picks: in the folder, or a new workspace from the row's base. */
const whereChoice = (input: { readonly value: string; readonly base: string }) => {
  if (input.value === 'mode:folder') return { mode: 'folder' as const, base: input.base }
  if (input.value.startsWith('base:')) return { mode: 'workspace' as const, base: input.value.slice('base:'.length) }
  return undefined
}

export const StartBarNoDeps = StartBarDef.make({
  init: $ =>
    $.set({ options: null, now: 0, refs: 'local', hosts: [], whereOpen: false, hostOpen: $.props.openHost, query: '', error: '' }).run(
      LoadOptions.make({ project: $.props.project, host: $.props.host }),
      LoadHosts.make(),
    ),
  update: {
    LoadedOptions: ($, { options, now }) => {
      const next = $.evolve({ options, now })
      return next.emit(
        StartBarEvents.Loaded({
          project: $.props.project,
          host: $.props.host,
          vcs: options?.vcs ?? null,
          base: options?.base ?? '',
          mode: options === null || options.vcs === null ? 'folder' : options.mode,
        }),
      )
    },
    LoadedHosts: ($, { hosts }) => $.evolve({ hosts }),
    ToggledWhere: ($, { open }) => $.evolve({ whereOpen: open, query: '', error: '' }),
    // Closing gives the focus back to the chip: the menu leaves the page with its focus.
    ToggledHost: ($, { open }) =>
      open
        ? $.evolve({ hostOpen: true })
        : $.evolve({ hostOpen: false })
            .run(HtmlCommand.focus(HostChip, () => StartBarMessage.Focused()))
            .emit(StartBarEvents.AnsweredHost()),
    Typed: ($, { value }) => $.evolve({ query: value }),
    FilteredRefs: ($, { refs }) => $.evolve({ refs }),
    Picked: ($, { value }) => {
      if (value === addMachineValue) return $.evolve({ hostOpen: false }).emit(StartBarEvents.AnsweredHost()).emit(StartBarEvents.RequestedAddMachine())
      if (value.startsWith('host:'))
        return $.evolve({ hostOpen: false })
          .run(HtmlCommand.focus(HostChip, () => StartBarMessage.Focused()))
          .emit(StartBarEvents.AnsweredHost())
          .emit(StartBarEvents.ChoseHost({ host: value.slice('host:'.length) }))
      if (value.startsWith('workspace:'))
        return $.evolve({ whereOpen: false, query: '' }).emit(StartBarEvents.ChoseFolder({ project: value.slice('workspace:'.length) }))
      const options = $.model.options
      const project = options?.project ?? ''
      const choice = whereChoice({ value, base: $.props.base })
      if (choice === undefined) return $
      const closed = $.evolve({ whereOpen: false, query: '' }).emit(StartBarEvents.ChoseWhere(choice))
      return project === '' ? closed : closed.run(Remember.make({ project, host: $.props.host, mode: choice.mode, base: choice.base }))
    },
    Remembered: ($, { error }) => $.evolve({ error }),
    Focused: $ => $,
  },
  view: (h, model) => {
    const props = h.props
    const options = model.options
    const vcs = options?.vcs ?? null
    const whereLabel =
      props.mode === 'workspace' && vcs !== null ? `${workspaceLabel(vcs)} · ${props.base === '' ? (options?.base ?? '') : props.base}` : 'In the folder'
    const pending = props.pending
    // Flash's background Connect: the chip carries the pairing while the person keeps typing, and its refusal after.
    const hostLabel =
      pending === null ? (props.host === '' ? 'This machine' : props.host) : pending.failed ? `Retry ${pending.name}` : `Connecting ${pending.name}…`
    const rows = whereRows(model, props)
    const groupLabel = (key: string) => {
      if (key === 'folder') return 'In the folder'
      if (key === 'workspaces') return vcs === 'git' ? 'Existing worktrees' : 'Existing workspaces'
      return `${workspaceLabel(vcs)} from`
    }
    const richRow = (combobox: Component.Headless.Parts<typeof Combobox>, row: Row) => {
      const when = compactAge(row.date, model.now)
      return combobox
        .item({ element: h.div, value: row.value })
        .class(classes(styles.entry, styles.rich))
        .attr('data-where-option', row.value)
        .attr('aria-selected', row.selected ? 'true' : 'false')
        .children(
          row.selected
            ? h.span.class(classes(iconMasks.check, styles.check, styles.lead)).attr('aria-hidden', 'true')
            : h.span.class(classes(styles.spacer, styles.lead)),
          h.span
            .class(styles.lines)
            .children(
              h.span
                .class(styles.title)
                .children(h.span.class(classes(styles.name, truncate)).children(row.label), when !== '' && h.span.class(styles.age).children(when)),
              !(row.meta === undefined || row.meta === '') && h.span.class(classes(styles.meta, truncate)).children(row.meta),
            ),
        )
    }
    const groupsView = (combobox: Component.Headless.Parts<typeof Combobox>) =>
      ['folder', 'workspaces', 'bases'].flatMap(key => {
        const inGroup = rows.filter(row => row.section === key)
        if (inGroup.length === 0) return []
        return [
          combobox
            .group({ element: h.div, group: key })
            .class(styles.group)
            .attr('data-where-group', key)
            .children(
              combobox.groupLabel({ element: h.div, group: key }).class(styles.heading).children(groupLabel(key)),
              ...inGroup.map(row => richRow(combobox, row)),
            ),
        ]
      })
    const scopeButton = (scope: RefScope, label: string) =>
      h.button
        .attr('type', 'button')
        .attr('data-where-refs', scope)
        .attr('aria-pressed', model.refs === scope ? 'true' : 'false')
        .class(styles.scope)
        // A press switches on mousedown and keeps the caret in the search, as the items do; a key press is the click.
        .on('mousedown', StartBarMessage.FilteredRefs({ refs: scope }), { preventDefault: true })
        .on('click', StartBarMessage.FilteredRefs({ refs: scope }))
        .children(label)
    const where =
      vcs === null
        ? h.span
            .attr('id', `${props.id}-where`)
            .attr('data-start-where', 'folder')
            .attr('data-tip', 'Not a repository: the thread works in the folder')
            .attr('data-tip-side', 'top')
            .class(classes(styles.chip, styles.quiet))
            .children(h.span.class(iconMasks.branch).attr('aria-hidden', 'true'), h.span.class(truncate).children('In the folder'))
        : Combobox(h, {
            key: 'start-where',
            props: {
              open: model.whereOpen,
              inputValue: model.query,
              items: rows.map(row => ({ value: row.value, label: row.label, group: row.section })),
              filteredItems: rows.map(row => ({ value: row.value, label: row.label, group: row.section })),
              multiple: true,
              value: [],
              inputInPopup: true,
              autoHighlight: true,
              id: `${props.id}-where`,
              side: 'top',
              align: 'start',
              sideOffset: 4,
            },
            onEmit: {
              RequestedOpen: () => StartBarMessage.ToggledWhere({ open: true }),
              RequestedClose: ({ reason }) => (reason === 'none' ? undefined : StartBarMessage.ToggledWhere({ open: false })),
              Picked: ({ value }) => {
                const picked = Array.isArray(value) ? value.at(-1) : value
                return typeof picked === 'string' ? StartBarMessage.Picked({ value: picked }) : undefined
              },
              RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? StartBarMessage.Typed({ value: inputValue }) : undefined),
              Highlighted: () => undefined,
              Settled: () => undefined,
            },
            view: combobox =>
              h.span.children(
                combobox
                  .trigger(h.button)
                  .attr('type', 'button')
                  .attr('aria-label', `Works: ${whereLabel}`)
                  .attr('data-start-where', props.mode)
                  .attr('data-tip', props.mode === 'workspace' ? 'The thread gets its own workspace' : 'The thread edits the folder itself')
                  .attr('data-tip-side', 'top')
                  .class(styles.chip)
                  .children(
                    h.span.class(iconMasks.branch).attr('aria-hidden', 'true'),
                    h.span.class(truncate).children(whereLabel),
                    h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
                  ),
                combobox.positioner(h.div.class(styles.positioner)).children(
                  combobox
                    .popup(h.div.class(classes(styles.popup, styles.wide)))
                    .attr('id', `${props.id}-where-popup`)
                    .children(
                      h.div.class(styles.searchRow).children(
                        combobox
                          .input(h.input)
                          .attr('id', `${props.id}-where-search`)
                          .attr('aria-label', vcs === 'git' ? 'Search worktrees and branches' : 'Search workspaces and bookmarks')
                          .attr('placeholder', 'Search…')
                          .attr('autocomplete', 'off')
                          .attr('spellcheck', 'false')
                          .class(styles.search),
                        h.div
                          .attr('role', 'group')
                          .attr('aria-label', vcs === 'git' ? 'Branches' : 'Bookmarks')
                          .class(styles.scopes)
                          .children(scopeButton('local', 'Local'), scopeButton('remote', 'Remote')),
                      ),
                      combobox.list(h.div.class(styles.list)).children(...groupsView(combobox)),
                      combobox.empty(h.div.class(styles.note)).children('Nothing matches'),
                      model.error !== '' && h.p.class(styles.error).attr('role', 'alert').children(model.error),
                    ),
                ),
              ),
          })
    // A choice with nothing to search is a menu (Raycast's and Linear's "Run on"), drawn only while open and anchored to
    // its chip, as the model picker and the tab menu are: the kit's Menu moves the focus into its rows and asks to close
    // on Escape or a press outside; the chip toggles it and takes the focus back (owner round 17, r17-img1).
    const hosts = hostRows(model, props)
    const hostChip = h.button
      .attr('type', 'button')
      .attr('id', `${props.id}-host`)
      .attr('aria-label', pending?.failed === true ? `${pending.name} did not connect: open it again` : `Runs on: ${hostLabel}`)
      .attr('aria-haspopup', 'menu')
      .attr('aria-expanded', model.hostOpen ? 'true' : 'false')
      .attr('aria-controls', model.hostOpen ? `${props.id}-host-popup` : undefined)
      .attr('data-start-host', props.host === '' ? 'local' : props.host)
      .attr('data-tip', 'The machine the thread runs on')
      .attr('data-tip-side', 'top')
      .class(styles.chip)
      .ref(HostChip)
      .attr('data-start-pending', pending === null ? undefined : pending.failed ? 'failed' : 'connecting')
      // A refusal opens the form again with its words under the fields; otherwise the chip opens Runs on.
      .on('click', pending?.failed === true ? StartBarMessage.Picked({ value: addMachineValue }) : StartBarMessage.ToggledHost({ open: !model.hostOpen }))
      .children(
        pending === null
          ? h.span.class(iconMasks.monitor).attr('aria-hidden', 'true')
          : h.span.class(classes(styles.pendingDot, pending.failed ? styles.failedDot : styles.connectingDot)).attr('aria-hidden', 'true'),
        h.span.class(truncate).children(hostLabel),
        h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
      )
    const hostMenu = () =>
      Menu(h, {
        key: 'start-host',
        props: {
          open: true,
          id: `${props.id}-host-menu`,
          triggerId: `${props.id}-host`,
          anchor: `${props.id}-host`,
          items: [...hosts.map(row => ({ value: row.value, label: row.label })), { value: addMachineValue, label: 'Add a machine…' }],
          side: 'top',
          align: 'start',
          sideOffset: 4,
          finalFocus: false,
          // The focus lands on the first row however it opened, as VS Code's quick pick and Linear's menus do.
          openMethod: 'keyboard',
          autoHighlight: true,
        },
        onEmit: {
          Picked: ({ value }) => StartBarMessage.Picked({ value }),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => undefined,
          // The chip's own click closes it: a press on the chip is not one outside.
          RequestedClose: ({ reason }) => (reason === 'trigger-press' ? undefined : StartBarMessage.ToggledHost({ open: false })),
        },
        view: menu =>
          menu.positioner(h.div.class(styles.positioner)).children(
            menu
              .popup(h.div.class(styles.popup))
              .attr('id', `${props.id}-host-popup`)
              .attr('aria-label', 'Runs on')
              .children(
                h.div.class(styles.heading).attr('aria-hidden', 'true').children('Runs on'),
                menu.radioGroup({ element: h.div.class(styles.list), value: `host:${props.host}` }).children(
                  ...hosts.map(row =>
                    menu
                      .radioItem({ element: h.div, value: row.value, closeOnClick: true })
                      .class(styles.entry)
                      .attr('data-host-option', row.value)
                      .children(
                        row.selected ? h.span.class(classes(iconMasks.check, styles.check)).attr('aria-hidden', 'true') : h.span.class(styles.spacer),
                        h.span.class(classes(styles.label, truncate)).children(row.label),
                      ),
                  ),
                ),
                menu.separator(h.div.class(styles.separator)),
                menu
                  .item({ element: h.div, value: addMachineValue })
                  .class(styles.entry)
                  .attr('data-host-option', addMachineValue)
                  .children(
                    h.span.class(classes(iconMasks.plus, styles.check)).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.label, truncate)).children('Add a machine…'),
                  ),
              ),
          ),
      })
    const host = h.span.children(hostChip, model.hostOpen && hostMenu())
    return h.span.class(styles.bar).attr('id', props.id).attr('data-part', 'start-bar').children(where, host)
  },
})

export const StartBar = StartBarNoDeps.pipe(Component.provide([LoadOptions.layer, LoadHosts.layer, Remember.layer], { local: true }))
