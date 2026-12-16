import type { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design'
import { PanelOffers } from '@notrecode/web-plugin/panel-offers'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { Layouts } from '../layout/ops.ts'
import { Rail } from '../layout/rail.ts'
import type { Group, Panel, RailFolder } from '../layout/schema.ts'
import type { LayoutMessage as Messages, LayoutModel } from './model.ts'
import type { LayoutChild } from './view.ts'

/**
 * What a rail popover holds once open: a folder's name field, views and actions, or the rail `+`'s search and list. A
 * lazy chunk, fetched the first time one opens (`view.ts` draws the popover itself, empty until then), so a page whose
 * rail nobody opens carries none of it.
 */

const styles = {
  /** The kit's top-layer `dialog` draws nothing of its own; on a phone its backdrop dims the page behind the sheet. */
  floating: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    phone: { '&::backdrop': { backgroundColor: 'backdrop' } },
  }),
  // A phone's sheet places itself at the window's foot: the kit's placement steps aside.
  positioner: css.class({ phone: { display: 'contents' } }),
  // A rail popover (a folder's views, the `+`'s list) beside what opened it; a phone's is a sheet.
  popup: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    width: '272px',
    // Never past the window: the search and the foot stay, the list between them scrolls (owner round 12, r12-img7).
    maxHeight: 'min(440px, calc(100dvh - 16px))',
    overflow: 'hidden',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    phone: {
      position: 'fixed',
      insetInline: 0,
      bottom: 0,
      top: 'auto',
      width: '100%',
      maxWidth: '100%',
      maxHeight: '75vh',
      $raw: { paddingBottom: 'max(8px, env(safe-area-inset-bottom))' },
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
    },
  }),
  field: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    flex: 'none',
    phone: { minHeight: '44px', fontSize: 'base' },
  }),
  // The part between the field and the foot scrolls: a long list never pushes Organize rail out of the popover.
  grid: css.class({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 0.5, flex: '1 1 auto', minHeight: 0, overflowY: 'auto' }),
  view: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '64px',
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    userSelect: 'none',
    touchAction: 'none',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    // A reorder inside the open folder: the dragged view fades where it was, a line marks where it lands (a tab strip's).
    '&[data-dragging="true"]': { opacity: 0.4 },
    '&[data-insert="before"]::after': { content: '""', position: 'absolute', insetBlock: '6px', left: '-3px', width: '2px', backgroundColor: 'accent' },
    '&[data-insert="after"]::after': { content: '""', position: 'absolute', insetBlock: '6px', right: '-3px', width: '2px', backgroundColor: 'accent' },
  }),
  note: css.class({ margin: 0, paddingInline: 0.5, color: 'fg-muted', fontSize: 'sm' }),
  // One view's glyph on its plugin's subtle identity tone (Discover's colours), 24 px so the wash reads in a menu row.
  toneIcon: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '24px',
    height: '24px',
    borderRadius: 'sm',
  }),
  // The folder's icon picker (Arc's and Notion's): Auto (the preview of its views) then the declared icons, one row.
  icons: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.25, flex: 'none' }),
  iconChoice: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { borderColor: 'border-strong', backgroundColor: 'bg-active', color: 'fg' },
    phone: { width: '44px', height: '44px' },
  }),
  foot: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    paddingTop: 0.5,
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }),
  // A phone's rail folder in the sheet: a disclosure row (iOS Files' sidebar sections), its views indented under it.
  folder: css.class({
    display: 'flex',
    flexDirection: 'column',
    '& > summary': { listStyle: 'none' },
    '& > summary::-webkit-details-marker': { display: 'none' },
    '&[open] > summary [data-wb-chevron]': { transform: 'none' },
  }),
  chevron: css.class({ transform: 'rotate(-90deg)', transitionProperty: 'transform', transitionDuration: 'fast' }),
  count: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  indent: css.class({ flex: 'none', width: '12px' }),
  // A checklist row's mark, drawn while it is checked (VS Code's menu check, at the row's end as macOS' View menu).
  check: css.class({ flex: 'none', width: '16px', color: 'fg-muted', textAlign: 'center', '[aria-checked="true"] > &': { '&::before': { content: '"✓"' } } }),
}

/** A rail view as a phone's sheet lists it. */
interface RailPanelShown {
  readonly _tag: 'Panel'
  readonly panel: Panel
}

/** A rail folder as a phone's sheet lists it: its name and its views. */
interface RailFolderShown {
  readonly _tag: 'Folder'
  readonly folder: RailFolder
  readonly title: string
  readonly members: ReadonlyArray<Panel>
}

type RailShown = RailPanelShown | RailFolderShown

/** What the rail draws, in its order (its views, its folders named and with their views), for a phone's sheet. */
const railShown = <M, R>(inputs: RailPopoverInputs<M, R>, side: 'left' | 'right', tabs: ReadonlyArray<string>): ReadonlyArray<RailShown> => {
  const layout = inputs.model.layout
  const dock = Layouts.docksOf(layout)[side]
  const hidden = Rail.hiddenOf(dock)
  return Rail.entries(dock, tabs, { hidden: 'skip' }).flatMap((entry): ReadonlyArray<RailShown> => {
    if (entry._tag === 'Panel') {
      const panel = layout.panels[entry.panel]
      return panel === undefined ? [] : [{ _tag: 'Panel', panel }]
    }
    const members = entry.folder.panels.flatMap(id => (hidden.includes(id) ? [] : (layout.panels[id] ?? [])))
    const first = members[0]
    if (first === undefined) return []
    return [{ _tag: 'Folder', folder: entry.folder, title: entry.folder.name === '' ? inputs.titleOf(first) : entry.folder.name, members }]
  })
}

/** What the layout view lends a popover: its builders, its Model, and the look of its own rows. */
/** A kind as the `+` lists it. */
interface ListedKind {
  readonly id: string
  readonly title: string
  readonly plugin?: string
  /** More words the rail's search matches (`PanelKind.keywords`). */
  readonly keywords?: string
  readonly newTab?: boolean
  readonly instanceKey?: string
  readonly params?: ReadonlyArray<string>
  readonly needs?: ReadonlyArray<string>
  readonly opensIn?: string
  readonly rail?: boolean
}

export interface RailPopoverInputs<M, R> {
  readonly h: Html.H<M>
  readonly model: LayoutModel
  readonly wrap: (message: Messages) => M
  /** The layout's Message constructors, lent so this chunk shares no module with the page's first load. */
  readonly messages: typeof Messages
  readonly kinds: ReadonlyArray<ListedKind>
  /** The thread the page has focused (`''` when none): a thread view is offered while one is focused and opens on it. */
  readonly focusedThreadId: string
  readonly iconOf: (kind: string | undefined) => string
  /** The icons a folder may wear, as the host declares them (`LayoutViewInputs.folderIcons`). */
  readonly folderIcons: ReadonlyArray<{ readonly name: string; readonly icon: string }>
  readonly titleOf: (panel: Panel) => string
  readonly badgeOf: (panel: Panel) => LayoutChild<M, R>
  readonly menuItem: (options: {
    readonly label: string
    readonly message: Messages
    readonly data: readonly [string, string]
    readonly icon: 'close' | 'layout' | 'folder'
  }) => LayoutChild<M, R>
  readonly classes: {
    readonly menuItem: string
    readonly icon: string
    readonly grow: string
    readonly railIcon: string
    readonly railLabel: string
    readonly heading: string
    readonly chevron: string
    readonly folderStack: string
    readonly folderMini: string
  }
}

/** The views a folder shows and its name, as its tile reads them. */
interface FolderShown {
  readonly side: 'left' | 'right'
  readonly group: Group
  readonly folder: RailFolder
  readonly members: ReadonlyArray<Panel>
  /** The name a folder has until renamed: its first view's. */
  readonly fallback: string
  readonly collapsed: boolean
}

/** The folder's icon picker: Auto (the preview of its views, its default), then each icon the host declares. */
const iconPicker = <M, R>(inputs: RailPopoverInputs<M, R>, shown: FolderShown): LayoutChild<M, R> => {
  const { h, wrap, messages: LayoutMessage } = inputs
  if (inputs.folderIcons.length === 0) return null
  const choice = (options: { readonly name: string; readonly label: string; readonly glyph: LayoutChild<M, R> }) =>
    h.button
      .key(options.name)
      .attr('type', 'button')
      .class(styles.iconChoice)
      .attr('data-wb-folder-icon', options.name)
      .attr('aria-label', options.label)
      .attr('aria-pressed', String((shown.folder.icon ?? '') === options.name))
      .on(
        'click',
        wrap(
          LayoutMessage.EditedRail({
            edit:
              options.name === '' ? { _tag: 'SetFolderIcon', folder: shown.folder.id } : { _tag: 'SetFolderIcon', folder: shown.folder.id, icon: options.name },
          }),
        ),
      )
      .children(options.glyph)
  return h.div
    .class(styles.icons)
    .attr('role', 'group')
    .attr('aria-label', 'Folder icon')
    .children(
      choice({
        name: '',
        label: 'Folder icon: its views',
        glyph: h.span
          .class(inputs.classes.folderStack)
          .attr('aria-hidden', 'true')
          .children(shown.members.slice(0, 4).map(panel => h.span.class(inputs.classes.folderMini).children(h.span.class(inputs.iconOf(panel.kind))))),
      }),
      ...inputs.folderIcons.map(each =>
        choice({
          name: each.name,
          label: `Folder icon: ${each.name}`,
          glyph: h.span.class(inputs.classes.railIcon).attr('aria-hidden', 'true').children(h.span.class(each.icon)),
        }),
      ),
    )
}

/**
 * A folder opened in place (iOS): its name as a field at the top (Enter or leaving it renames), its views in a grid (a
 * click shows one, a press drags it out onto the rail or anywhere else), then Ungroup and Organize rail.
 */
const folderContents = <M, R>(inputs: RailPopoverInputs<M, R>, shown: FolderShown): ReadonlyArray<LayoutChild<M, R>> => {
  const { h, wrap, model, messages: LayoutMessage } = inputs
  const rename = wrap(LayoutMessage.EditedRail({ edit: { _tag: 'RenameFolder', folder: shown.folder.id, name: model.menuText } }))
  const dragging = model.gesture.value === 'dragging' ? model.gesture.context : undefined
  const target = dragging?.target
  const insertAt = target?._tag === 'Folder' && target.onto === shown.folder.id ? target.index : undefined
  const atOf = (panel: Panel) => shown.folder.panels.indexOf(panel.id)
  const lastAt = Math.max(-1, ...shown.members.map(atOf))
  const insert = (panel: Panel) => {
    if (insertAt === undefined) return undefined
    if (atOf(panel) === insertAt) return 'before'
    return insertAt > lastAt && atOf(panel) === lastAt ? 'after' : undefined
  }
  return [
    h.input
      .attr('id', `wb-folder-name-${shown.folder.id}`)
      .attr('type', 'text')
      .class(styles.field)
      .attr('aria-label', 'Folder name')
      .attr('placeholder', shown.fallback)
      .attr('data-wb-folder-name', shown.folder.id)
      .value(model.menuText)
      .on('input', ({ value }) => wrap(LayoutMessage.TypedMenuText({ value })))
      .on('blur', rename)
      .on('keydown', key => {
        if (key.key === 'Enter') return rename
        return undefined
      }),
    iconPicker(inputs, shown),
    shown.members.length === 0
      ? h.p.class(styles.note).attr('data-wb-folder-empty', '').children('Drag a rail icon onto this folder to add it.')
      : h.div
          .class(styles.grid)
          .attr('data-wb-folder-end', String(shown.folder.panels.length))
          .children(
            shown.members.map(panel =>
              h.button
                .key(panel.id)
                .attr('type', 'button')
                .class(styles.view)
                .attr('data-wb-folder-view', panel.id)
                .attr('data-wb-folder-at', String(atOf(panel)))
                .attr('data-dragging', String(dragging?.panel === panel.id))
                .attr('data-insert', insert(panel))
                .attr('aria-current', String(shown.group.active === panel.id && !shown.collapsed))
                .on('pointerdown', pointer =>
                  wrap(LayoutMessage.PressedTab({ panel: panel.id, x: pointer.x, y: pointer.y, button: pointer.pointerType === 'mouse' ? pointer.button : 0 })),
                )
                .on('click', wrap(LayoutMessage.ClickedRail({ panel: panel.id })))
                .children(
                  h.span
                    .class(styles.toneIcon, viewToneOf(kindPluginOf(inputs, panel.kind)).tint)
                    .attr('aria-hidden', 'true')
                    .children(h.span.class(inputs.iconOf(panel.kind))),
                  h.span.class(inputs.classes.railLabel).children(inputs.titleOf(panel)),
                  inputs.badgeOf(panel),
                ),
            ),
          ),
    h.div.class(styles.foot).children(
      inputs.menuItem({
        label: 'Ungroup',
        message: LayoutMessage.EditedRail({ edit: { _tag: 'DeleteFolder', folder: shown.folder.id } }),
        data: ['data-wb-folder-ungroup', shown.folder.id],
        icon: 'close',
      }),
      inputs.menuItem({
        label: 'Organize rail…',
        message: LayoutMessage.RequestedRailOrganize({ side: shown.side }),
        data: ['data-wb-rail-organize', shown.side],
        icon: 'layout',
      }),
    ),
  ]
}

const kindOfPanel = (inputs: { readonly kinds: ReadonlyArray<ListedKind> }, kind: string): ListedKind | undefined =>
  inputs.kinds.find(candidate => candidate.id === kind)

const kindPluginOf = (inputs: { readonly kinds: ReadonlyArray<ListedKind> }, kind: string): string => kindOfPanel(inputs, kind)?.plugin ?? kind

/**
 * What the rail `+` lists: every offer the shared registry policy allows (a thread view while one is focused, never one
 * needing a named value), not on this rail yet, the ones shown most recently first.
 */
const addableKinds = <M, R>(inputs: RailPopoverInputs<M, R>, onRail: ReadonlyArray<string>) => {
  const recent = inputs.model.recent.flatMap(id => inputs.model.layout.panels[id]?.kind ?? [])
  const rank = (id: string) => {
    const at = recent.indexOf(id)
    return at === -1 ? recent.length : at
  }
  return PanelOffers.railAdd(inputs.kinds, { threadId: inputs.focusedThreadId, onRail }).toSorted(
    (a, b) => rank(a.id) - rank(b.id) || a.title.localeCompare(b.title),
  )
}

/** The icon a folder picked, beside its name on a phone's sheet; none while it previews its views. */
const folderGlyph = <M, R>(inputs: RailPopoverInputs<M, R>, folder: RailFolder): LayoutChild<M, R> => {
  const icon = inputs.folderIcons.find(each => each.name === folder.icon)?.icon
  return icon === undefined
    ? null
    : inputs.h.span.class(inputs.classes.icon).attr('aria-hidden', 'true').attr('data-wb-folder-glyph', folder.icon).children(inputs.h.span.class(icon))
}

/**
 * The rail's views on a phone's sheet: a view is a row that shows it, a folder a section that opens in place (collapsed
 * until tapped, as iOS Files' sidebar sections), its views indented under it.
 */
const railRows = <M, R>(inputs: RailPopoverInputs<M, R>, rail: ReadonlyArray<RailShown>): ReadonlyArray<LayoutChild<M, R>> => {
  const { h, wrap, messages: LayoutMessage } = inputs
  const row = (panel: Panel, member: boolean) =>
    h.button
      .key(panel.id)
      .attr('type', 'button')
      .attr('role', 'menuitem')
      .class(inputs.classes.menuItem)
      .attr('data-wb-rail-row', panel.id)
      .on('click', wrap(LayoutMessage.ActivatedTab({ panel: panel.id })))
      .children(
        member && h.span.class(styles.indent).attr('aria-hidden', 'true'),
        h.span
          .class(styles.toneIcon, viewToneOf(kindPluginOf(inputs, panel.kind)).tint)
          .attr('aria-hidden', 'true')
          .children(h.span.class(inputs.iconOf(panel.kind))),
        h.span.class(inputs.classes.grow).children(inputs.titleOf(panel)),
        inputs.badgeOf(panel),
      )
  return rail.map(entry =>
    entry._tag === 'Panel'
      ? row(entry.panel, false)
      : h.details
          .key(entry.folder.id)
          .class(styles.folder)
          .attr('data-wb-rail-section', entry.folder.id)
          .children(
            h.summary
              .class(inputs.classes.menuItem)
              .attr('data-wb-rail-section-head', entry.folder.id)
              .children(
                h.span
                  .class(inputs.classes.icon)
                  .attr('aria-hidden', 'true')
                  .children(h.span.class(inputs.classes.chevron, styles.chevron).attr('data-wb-chevron', '')),
                folderGlyph(inputs, entry.folder),
                h.span.class(inputs.classes.grow).children(entry.title),
                h.span.class(styles.count).children(String(entry.members.length)),
              ),
            ...entry.members.map(panel => row(panel, true)),
          ),
  )
}

/**
 * The rail `+` (Raycast's and Arc's compact launcher): a search, every view it can add (recent first) in a list that
 * scrolls, then New folder and Organize rail. A pick opens the view as the rail's last item. On a phone, which draws no
 * rail, the sheet first lists the rail's own views and folders, so it is the way to every view.
 */
const addContents = <M, R>(
  inputs: RailPopoverInputs<M, R>,
  options: { readonly side: 'left' | 'right'; readonly end: number; readonly onRail: ReadonlyArray<string>; readonly tabs: ReadonlyArray<string> },
): ReadonlyArray<LayoutChild<M, R>> => {
  const { h, wrap, model, messages: LayoutMessage } = inputs
  // A phone draws no rail: its sheet lists the rail's views and folders first.
  const rail = model.phone && model.menuText.trim() === '' ? railShown(inputs, options.side, options.tabs) : []
  const onRail = rail.length > 0
  const query = model.menuText.trim().toLowerCase()
  const kinds = addableKinds(inputs, options.onRail).filter(
    kind => query === '' || [kind.title, kind.id, kind.keywords ?? ''].some(words => words.toLowerCase().includes(query)),
  )
  // A view open elsewhere (one instance) moves onto the rail: the + adds to the sidebar, it does not only show.
  const openKind = (kind: ListedKind | string) => {
    const found = typeof kind === 'string' ? kindOfPanel(inputs, kind) : kind
    const id = typeof kind === 'string' ? kind : kind.id
    return wrap(
      LayoutMessage.OpenedPanel({
        kind: id,
        params: found === undefined ? {} : PanelOffers.params(found, { threadId: inputs.focusedThreadId }),
        to: { _tag: 'Dock', side: options.side, index: options.end },
        move: true,
      }),
    )
  }
  // The views hidden from this rail come first, each one click from coming back (owner round 33 item 9).
  const titled = (panel: Panel) => query === '' || inputs.titleOf(panel).toLowerCase().includes(query)
  const hidden = Rail.hiddenOf(Layouts.docksOf(model.layout)[options.side])
    .flatMap(id => model.layout.panels[id] ?? [])
    .filter(titled)
  // A wide page's list is a checklist of every view (VS Code's activity-bar menu): the ones on the strip checked, and
  // unchecking one removes it from the strip. A phone's sheet lists them to open instead (`rail` above).
  const strip = model.phone
    ? []
    : railShown(inputs, options.side, options.tabs)
        .flatMap(entry => (entry._tag === 'Panel' ? [entry.panel] : entry.members))
        .filter(titled)
  const showHidden = (panel: Panel) => wrap(LayoutMessage.EditedRail({ edit: { _tag: 'SetHidden', panel: panel.id, hidden: false } }))
  const checkRow = (panel: Panel, checked: boolean) =>
    h.button
      .key(`${checked ? 'on' : 'hidden'}-${panel.id}`)
      .attr('type', 'button')
      .attr('role', 'menuitemcheckbox')
      .attr('aria-checked', String(checked))
      .class(inputs.classes.menuItem)
      .attr(checked ? 'data-wb-rail-check' : 'data-wb-rail-hidden-row', panel.id)
      .on('click', wrap(LayoutMessage.EditedRail({ edit: { _tag: 'SetHidden', panel: panel.id, hidden: checked } })))
      .children(
        h.span
          .class(styles.toneIcon, viewToneOf(kindPluginOf(inputs, panel.kind)).tint)
          .attr('aria-hidden', 'true')
          .children(h.span.class(inputs.iconOf(panel.kind))),
        h.span.class(inputs.classes.grow).children(inputs.titleOf(panel)),
        h.span.class(styles.check).attr('aria-hidden', 'true'),
      )
  return [
    h.input
      .attr('type', 'search')
      .class(styles.field)
      .attr('aria-label', 'Search views')
      .attr('placeholder', 'Search views')
      .attr('data-wb-rail-add-search', options.side)
      .value(model.menuText)
      .on('input', ({ value }) => wrap(LayoutMessage.TypedMenuText({ value })))
      .on('keydown', key => {
        if (key.key !== 'Enter') return undefined
        const [firstHidden] = hidden
        if (firstHidden !== undefined) return showHidden(firstHidden)
        const first = kinds[0]
        return first === undefined ? undefined : openKind(first)
      }),
    h.div
      .attr('role', 'menu')
      .attr('aria-label', 'Views')
      .class(styles.list)
      .children(
        (onRail || strip.length > 0) && h.p.class(inputs.classes.heading).attr('aria-hidden', 'true').children('On the rail'),
        ...railRows(inputs, rail),
        ...strip.map(panel => checkRow(panel, true)),
        hidden.length !== 0 && h.p.class(inputs.classes.heading).attr('aria-hidden', 'true').children('Hidden'),
        ...hidden.map(panel => checkRow(panel, false)),
        (onRail || strip.length > 0 || hidden.length > 0) &&
          kinds.length > 0 &&
          h.p.class(inputs.classes.heading).attr('aria-hidden', 'true').children('Add to the rail'),
        kinds.length === 0
          ? onRail || strip.length > 0 || hidden.length > 0
            ? null
            : h.p.class(styles.note).children(`No view matches “${model.menuText.trim()}”.`)
          : kinds.map(kind =>
              h.button
                .key(kind.id)
                .attr('type', 'button')
                .attr('role', 'menuitem')
                .class(inputs.classes.menuItem)
                .attr('data-wb-rail-add-kind', kind.id)
                .on('click', openKind(kind))
                .children(
                  h.span
                    .class(styles.toneIcon, viewToneOf(kind.plugin ?? kind.id).tint)
                    .attr('aria-hidden', 'true')
                    .children(h.span.class(inputs.iconOf(kind.id))),
                  h.span.class(inputs.classes.grow).children(kind.title),
                ),
            ),
      ),
    h.div.class(styles.foot).children(
      // A phone draws no rail to drop views into a folder: it offers none to make.
      !model.phone &&
        inputs.menuItem({
          label: 'New folder',
          message: LayoutMessage.EditedRail({ edit: { _tag: 'CreateFolder', side: options.side, name: '' } }),
          data: ['data-wb-rail-new-folder', options.side],
          icon: 'folder',
        }),
      inputs.menuItem({
        label: 'Organize rail…',
        message: LayoutMessage.RequestedRailOrganize({ side: options.side }),
        data: ['data-wb-rail-organize', options.side],
        icon: 'layout',
      }),
    ),
  ]
}

/** What `view.ts` asks of one rail popover: where it hangs, what it holds, and the control that opened it. */
interface RailPopoverShown<M, R> {
  readonly id: string
  readonly label: string
  readonly data: readonly [string, string]
  readonly trigger: string
  readonly side: 'left' | 'right'
  readonly open: boolean
  readonly contents: ReadonlyArray<LayoutChild<M, R>>
}

/**
 * The kit's Popover around a rail popover's contents: beside its control (right of the left rail, left of the right
 * one), closed by a press outside or Escape, the focus back on the control. A press on the control is its own toggle.
 */
const popover = <M, R>(inputs: RailPopoverInputs<M, R>, shown: RailPopoverShown<M, R>): LayoutChild<M, R> => {
  const { h } = inputs
  return Popover(h, {
    key: shown.id,
    props: {
      open: shown.open,
      id: shown.id,
      triggerId: shown.trigger,
      anchor: shown.trigger,
      side: shown.side === 'left' ? 'inline-end' : 'inline-start',
      align: 'start',
      sideOffset: 4,
      collisionPadding: 8,
      // A phone opens its sheet by a tap: the kit then focuses the sheet, not its search field, so the software keyboard
      // waits for the person to choose to search (dogfood 2026-12-05 d-phone #4). A desktop's search takes the caret.
      openMethod: inputs.model.phone ? 'touch' : null,
    },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: ({ reason }) => (reason === 'trigger-press' ? undefined : inputs.wrap(inputs.messages.ToggledMenu({ menu: null }))),
      Settled: () => undefined,
    },
    view: parts => {
      const portal = parts.portal(h.dialog.class(styles.floating))
      return h.span.children(
        ...(portal === undefined
          ? []
          : [
              portal.children(
                parts.positioner(h.div.class(styles.positioner)).children(
                  parts
                    .popup(h.div)
                    .attr('aria-label', shown.label)
                    .attr(shown.data[0], shown.data[1])
                    .class(styles.popup)
                    // A click inside that no row takes (between two views, the one a drop just left) is the popover's own,
                    // never its folder tile's toggle: the popover sits inside the tile.
                    .on('click', () => undefined)
                    // A right click inside is its own (a field's paste menu), never the rail's beneath it.
                    .on('contextmenu', () => undefined)
                    .children(shown.contents),
                ),
              ),
            ]),
      )
    },
  })
}

/** The rail popovers' contents and the kit popover they hang in, loaded on first open. */
export class RailPopovers {
  static readonly folderContents = folderContents
  static readonly addContents = addContents
  static readonly popover = popover
}
