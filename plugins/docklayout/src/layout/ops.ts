import { Match, Record } from 'effect'
import {
  type BottomDock,
  bottomHeightBounds,
  emptyBottom,
  type Branch,
  type Child,
  type Dock,
  type Docks,
  type DockEdge,
  type DockSide,
  type DockStack,
  dockSplitBounds,
  dockWidthBounds,
  type DropTarget,
  emptyDocks,
  type Edge,
  type Group,
  type GroupId,
  type Layout,
  minimumFraction,
  type Orientation,
  type Panel,
  type PanelId,
  type Rect,
  type SplitNode,
} from './schema.ts'
import { Rail } from './rail.ts'

/**
 * Layout operations as pure functions: each takes a valid layout and returns a valid one. A request that names a
 * panel or group the layout does not hold, or that would change nothing, returns the layout it was given (the same
 * object), so a caller can tell a no-op by identity.
 */

/** The ids the next operation would mint, so a caller can address what it is about to open. */
const nextPanelId = (layout: Layout): PanelId => `p${layout.seq}`
const nextGroupId = (layout: Layout): GroupId => `g${layout.seq}`

const orientationOf = (edge: Edge): Orientation => (edge === 'left' || edge === 'right' ? 'row' : 'column')
const isLeading = (edge: Edge) => edge === 'left' || edge === 'top'

const leaves = (node: SplitNode | null): ReadonlyArray<GroupId> =>
  node === null ? [] : node._tag === 'Leaf' ? [node.group] : node.children.flatMap(child => leaves(child.node))

const docksOf = (layout: Layout): Docks => layout.docks ?? emptyDocks

const dockSides: ReadonlyArray<DockSide> = ['left', 'right']

/** A dock's groups, top to bottom: none, its group, or its group and the one stacked above or below it. */
const dockGroups = (layout: Layout, side: DockSide): ReadonlyArray<GroupId> => {
  const dock = docksOf(layout)[side]
  if (dock.group === null) return []
  if (dock.stack === undefined) return [dock.group]
  return dock.stack.edge === 'top' ? [dock.stack.group, dock.group] : [dock.group, dock.stack.group]
}

/** The side whose dock shows `group`, if it is a dock's group (its own or the stacked one). */
const dockOf = (layout: Layout, group: GroupId): DockSide | undefined => dockSides.find(side => dockGroups(layout, side).includes(group))

const bottomOf = (layout: Layout): BottomDock => layout.bottom ?? emptyBottom

const bottomGroups = (layout: Layout): ReadonlyArray<GroupId> => {
  const group = bottomOf(layout).group
  return group === null ? [] : [group]
}

const isBottom = (layout: Layout, group: GroupId) => bottomOf(layout).group === group

const withBottom = (layout: Layout, change: Partial<BottomDock>): Layout => {
  const before = bottomOf(layout)
  const after = { ...before, ...change }
  if (
    after.group === before.group &&
    after.collapsed === before.collapsed &&
    after.height === before.height &&
    (after.maximized ?? false) === (before.maximized ?? false)
  )
    return layout
  return { ...layout, bottom: after }
}

/**
 * Showing something in `group` reveals where it lives: a collapsed side dock opens, the hidden bottom panel shows, and a
 * main-area view gives the stage back from a maximized bottom panel (VS Code restores its Panel when an editor opens).
 */
const revealGroup = (layout: Layout, group: GroupId): Layout => {
  const side = dockOf(layout, group)
  if (side !== undefined) return withDock(layout, side, { collapsed: false })
  if (isBottom(layout, group)) return withBottom(layout, { collapsed: false })
  return bottomOf(layout).maximized === true ? withBottom(layout, { maximized: false }) : layout
}

/** The group on a stacked dock's `edge` half; `undefined` while the dock shows fewer than two groups. */
const stackedGroup = (layout: Layout, side: DockSide, edge: DockEdge): GroupId | undefined => {
  const groups = dockGroups(layout, side)
  return groups.length < 2 ? undefined : groups[edge === 'top' ? 0 : 1]
}

/** Sets or removes (`undefined`) the group stacked in a dock. */
const withStack = (layout: Layout, side: DockSide, stack: DockStack | undefined): Layout => {
  const docks = docksOf(layout)
  const { stack: before, ...rest } = docks[side]
  if (before === stack) return layout
  return { ...layout, docks: { ...docks, [side]: stack === undefined ? rest : { ...rest, stack } } }
}

const withDock = (layout: Layout, side: DockSide, change: Partial<Dock>): Layout => {
  const docks = docksOf(layout)
  const before = docks[side]
  const changed = { ...before, ...change }
  // A dock that shows another group (or none) has another rail: the old one's folders and hidden tabs go with it.
  const dock = changed.group === before.group ? changed : Rail.withRail(changed, { folders: [], hidden: [] })
  if (
    dock.group === before.group &&
    dock.collapsed === before.collapsed &&
    dock.width === before.width &&
    dock.folders === before.folders &&
    dock.hidden === before.hidden
  )
    return layout
  return { ...layout, docks: { ...docks, [side]: dock } }
}

/** Replaces a dock's rail (its folders and hidden tabs) with the result of `edit`. */
const editRail = (layout: Layout, side: DockSide, edit: (dock: Dock) => Dock): Layout => {
  const before = docksOf(layout)[side]
  const after = edit(before)
  return after === before ? layout : { ...layout, docks: { ...docksOf(layout), [side]: after } }
}

/**
 * The left dock, the split tree in reading order, the bottom dock, the right dock, then floating groups: the order
 * keyboard focus and the phone switcher follow.
 */
const groupOrder = (layout: Layout): ReadonlyArray<GroupId> => [
  ...dockGroups(layout, 'left'),
  ...leaves(layout.root),
  ...bottomGroups(layout),
  ...dockGroups(layout, 'right'),
  ...layout.floating.map(entry => entry.group),
]

/** Every panel in group order, each group's tabs left to right. */
const panelOrder = (layout: Layout): ReadonlyArray<Panel> =>
  groupOrder(layout).flatMap(id => (layout.groups[id]?.panels ?? []).flatMap(panel => layout.panels[panel] ?? []))

const groupOf = (layout: Layout, panel: PanelId): Group | undefined => Object.values(layout.groups).find(group => group.panels.includes(panel))

const isFloating = (layout: Layout, group: GroupId) => layout.floating.some(entry => entry.group === group)

/** The panel keyboard commands act on: the focused group's active tab. */
const activePanel = (layout: Layout): Panel | undefined => {
  const group = layout.active === null ? undefined : layout.groups[layout.active]
  return group === undefined ? undefined : layout.panels[group.active]
}

/**
 * Restores the tree invariants after an edit: drops emptied children, collapses a branch left with one child, merges
 * a branch into a parent of the same orientation (scaling its sizes) and rescales sizes to sum to 1.
 */
const normalize = (node: SplitNode | null): SplitNode | null => {
  if (node === null || node._tag === 'Leaf') return node
  const children: Array<Child> = []
  for (const child of node.children) {
    const next = normalize(child.node)
    if (next === null) continue
    if (next._tag === 'Branch' && next.orientation === node.orientation)
      children.push(...next.children.map(inner => ({ size: inner.size * child.size, node: inner.node })))
    else children.push({ size: child.size, node: next })
  }
  if (children.length === 0) return null
  const [only] = children
  if (children.length === 1 && only !== undefined) return only.node
  const total = children.reduce((sum, child) => sum + child.size, 0)
  return { _tag: 'Branch', orientation: node.orientation, children: children.map(child => ({ size: child.size / total, node: child.node })) }
}

const mapLeaf = (node: SplitNode, group: GroupId, replace: (leaf: SplitNode) => SplitNode | null): SplitNode | null => {
  if (node._tag === 'Leaf') return node.group === group ? replace(node) : node
  return {
    _tag: 'Branch',
    orientation: node.orientation,
    children: node.children.flatMap(child => {
      const next = mapLeaf(child.node, group, replace)
      return next === null ? [] : [{ size: child.size, node: next }]
    }),
  }
}

const split = (options: { readonly existing: SplitNode; readonly added: GroupId; readonly edge: Edge; readonly addedSize: number }): Branch => {
  const added: Child = { size: options.addedSize, node: { _tag: 'Leaf', group: options.added } }
  const existing: Child = { size: 1 - options.addedSize, node: options.existing }
  return { _tag: 'Branch', orientation: orientationOf(options.edge), children: isLeading(options.edge) ? [added, existing] : [existing, added] }
}

const withRoot = (layout: Layout, root: SplitNode | null): Layout => ({ ...layout, root: normalize(root) })

/** Takes `group` out of its dock: a stacked dock losing one of its two groups shows the other alone. */
const undock = (layout: Layout, side: DockSide, group: GroupId): Layout => {
  const dock = docksOf(layout)[side]
  if (dock.stack === undefined) return withDock(layout, side, { group: null })
  if (dock.stack.group === group) return withStack(layout, side, undefined)
  return withDock(withStack(layout, side, undefined), side, { group: dock.stack.group })
}

/** Removes a group wherever it is placed, and the references to it. Its panel records are the caller's to drop. */
const removeGroup = (layout: Layout, group: GroupId): Layout => {
  const { [group]: _removed, ...groups } = layout.groups
  const root = layout.root === null ? null : normalize(mapLeaf(layout.root, group, () => null))
  const side = dockOf(layout, group)
  const undocked = side === undefined ? layout : undock(layout, side, group)
  const docked = isBottom(undocked, group) ? withBottom(undocked, { group: null }) : undocked
  const remaining = [
    ...leaves(root),
    ...layout.floating.filter(entry => entry.group !== group).map(entry => entry.group),
    ...dockGroups(docked, 'left'),
    ...dockGroups(docked, 'right'),
    ...bottomGroups(docked),
  ]
  return {
    ...docked,
    root,
    groups,
    floating: layout.floating.filter(entry => entry.group !== group),
    active: layout.active === group ? (remaining[0] ?? null) : layout.active,
    maximized: layout.maximized === group ? null : layout.maximized,
  }
}

/** Takes a panel out of its group, removing the group when it was its last tab. The panel record stays. */
const detach = (layout: Layout, panel: PanelId): Layout => {
  const group = groupOf(layout, panel)
  if (group === undefined) return layout
  const index = group.panels.indexOf(panel)
  const [first, ...rest] = group.panels.filter(id => id !== panel)
  if (first === undefined) return removeGroup(layout, group.id)
  const active = group.active === panel ? (group.panels[index + 1] ?? group.panels[index - 1] ?? first) : group.active
  const side = dockOf(layout, group.id)
  const tidied = side === undefined ? layout : editRail(layout, side, dock => Rail.withoutPanel(dock, panel))
  return { ...tidied, groups: { ...layout.groups, [group.id]: { id: group.id, panels: [first, ...rest], active } } }
}

/**
 * Puts a panel (already detached) into the dock's rail as a folder with `onto`: a folder id, a tab in a folder (its
 * folder), or a lone tab (a new folder of the two, named after its first view until it is renamed).
 */
const placeInFolder = (layout: Layout, panel: PanelId, to: Extract<DropTarget, { _tag: 'Folder' }>): Layout => {
  const dock = docksOf(layout)[to.side]
  const group = dock.group === null ? undefined : layout.groups[dock.group]
  if (group === undefined) return placeAt(layout, panel, { _tag: 'Dock', side: to.side, index: 0 })
  const folders = Rail.foldersOf(dock)
  const folder = folders.find(each => each.id === to.onto) ?? Rail.folderOf(dock, to.onto)
  if (folder === undefined) {
    if (!group.panels.includes(to.onto)) return insertTab(layout, { group: group.id, panel, index: group.panels.length })
    const placed = insertTab(layout, { group: group.id, panel, index: group.panels.indexOf(to.onto) + 1 })
    const created = { id: `f${placed.seq}`, name: '', panels: [to.onto, panel] }
    return editRail({ ...placed, seq: placed.seq + 1 }, to.side, current =>
      Rail.withRail(current, { folders: [...folders, created], hidden: Rail.hiddenOf(current) }),
    )
  }
  const last = group.panels.findLastIndex(id => folder.panels.includes(id))
  const placed = insertTab(layout, { group: group.id, panel, index: last === -1 ? group.panels.length : last + 1 })
  const at = to.index ?? folder.panels.length
  return editRail(placed, to.side, current =>
    Rail.withRail(current, {
      folders: folders.map(each => (each.id === folder.id ? { ...each, panels: [...each.panels.slice(0, at), panel, ...each.panels.slice(at)] } : each)),
      hidden: Rail.hiddenOf(current),
    }),
  )
}

const insertTab = (
  layout: Layout,
  options: { readonly group: GroupId; readonly panel: PanelId; readonly index: number; readonly background?: boolean },
): Layout => {
  const group = layout.groups[options.group]
  if (group === undefined) return layout
  const index = Math.min(options.index, group.panels.length)
  const [first, ...rest] = [...group.panels.slice(0, index), options.panel, ...group.panels.slice(index)]
  if (first === undefined) return layout
  const background = options.background === true && group.panels.length > 0
  return {
    ...revealGroup(layout, group.id),
    groups: { ...layout.groups, [group.id]: { id: group.id, panels: [first, ...rest], active: background ? group.active : options.panel } },
    active: background && layout.active !== null ? layout.active : group.id,
    maximized: layout.maximized === null || layout.maximized === group.id ? layout.maximized : null,
  }
}

/** Places a panel (already detached) into a new group at a target that is not an existing tab strip. */
const placeInNewGroup = (layout: Layout, panel: PanelId, place: (layout: Layout, group: GroupId) => Layout): Layout => {
  const id = nextGroupId(layout)
  const withGroup: Layout = { ...layout, seq: layout.seq + 1, groups: { ...layout.groups, [id]: { id, panels: [panel], active: panel } } }
  return { ...place(withGroup, id), active: id }
}

const placeAt = (layout: Layout, panel: PanelId, to: DropTarget, background = false): Layout => {
  return Match.valueTags(to, {
    Tab: to => insertTab(layout, { group: to.group, panel, index: to.index, background }),
    Center: to => insertTab(layout, { group: to.group, panel, index: layout.groups[to.group]?.panels.length ?? 0, background }),
    Edge: to => {
      if (layout.root === null || !leaves(layout.root).includes(to.group))
        return insertTab(layout, { group: to.group, panel, index: layout.groups[to.group]?.panels.length ?? 0 })
      const root = layout.root
      return placeInNewGroup(layout, panel, (next, id) =>
        withRoot(
          { ...next, maximized: null },
          mapLeaf(root, to.group, leaf => split({ existing: leaf, added: id, edge: to.edge, addedSize: 0.5 })),
        ),
      )
    },
    Root: to => {
      return placeInNewGroup(layout, panel, (next, id) => {
        if (next.root === null) return { ...next, root: { _tag: 'Leaf', group: id } }
        const siblings = next.root._tag === 'Branch' && next.root.orientation === orientationOf(to.edge) ? next.root.children.length : 1
        return withRoot({ ...next, maximized: null }, split({ existing: next.root, added: id, edge: to.edge, addedSize: 1 / (siblings + 1) }))
      })
    },
    Float: to => placeInNewGroup(layout, panel, (next, id) => ({ ...next, floating: [...next.floating, { group: id, rect: to.rect }] })),
    Dock: to => {
      const group = docksOf(layout)[to.side].group
      if (group !== null) return insertTab(layout, { group, panel, index: to.index })
      return placeInNewGroup(layout, panel, (next, id) => withDock(next, to.side, { group: id, collapsed: false }))
    },
    Bottom: to => {
      const group = bottomOf(layout).group
      if (group !== null) return insertTab(layout, { group, panel, index: to.index })
      return placeInNewGroup(layout, panel, (next, id) => withBottom(next, { group: id, collapsed: false }))
    },
    Folder: to => placeInFolder(layout, panel, to),
    DockEdge: to => {
      const half = stackedGroup(layout, to.side, to.edge)
      if (half !== undefined) return insertTab(layout, { group: half, panel, index: layout.groups[half]?.panels.length ?? 0 })
      const group = docksOf(layout)[to.side].group
      return placeInNewGroup(layout, panel, (next, id) => {
        const shown = withDock(next, to.side, group === null ? { group: id, collapsed: false } : { collapsed: false })
        return group === null ? shown : withStack(shown, to.side, { group: id, edge: to.edge, split: 0.5 })
      })
    },
  })
}

const targetExists = (layout: Layout, to: DropTarget) => {
  if (to._tag === 'Root' || to._tag === 'Float' || to._tag === 'Dock' || to._tag === 'DockEdge' || to._tag === 'Bottom') return true
  if (to._tag !== 'Folder') return layout.groups[to.group] !== undefined
  const dock = docksOf(layout)[to.side]
  const group = dock.group === null ? undefined : layout.groups[dock.group]
  return group !== undefined && (group.panels.includes(to.onto) || Rail.foldersOf(dock).some(folder => folder.id === to.onto))
}

/**
 * A member dropped at `index` inside its own open folder: it moves to that place among the folder's views (an insertion
 * slot counted before it leaves, as a tab strip's). `undefined` when the panel is not in that folder.
 */
const reorderInFolder = (layout: Layout, panel: PanelId, to: Extract<DropTarget, { _tag: 'Folder' }>): Layout | undefined => {
  const dock = docksOf(layout)[to.side]
  const folder = Rail.foldersOf(dock).find(each => each.id === to.onto) ?? Rail.folderOf(dock, to.onto)
  const from = folder === undefined ? -1 : folder.panels.indexOf(panel)
  if (folder === undefined || from === -1 || to.index === undefined) return undefined
  const others = folder.panels.filter(id => id !== panel)
  const at = Math.min(to.index > from ? to.index - 1 : to.index, others.length)
  if (at === from) return layout
  const panels = [...others.slice(0, at), panel, ...others.slice(at)]
  return editRail(layout, to.side, current =>
    Rail.withRail(current, {
      folders: Rail.foldersOf(current).map(each => (each.id === folder.id ? { ...each, panels } : each)),
      hidden: Rail.hiddenOf(current),
    }),
  )
}

/** A folder drop that would change nothing: the panel onto itself, or onto the folder it is already in. */
const alreadyFolded = (layout: Layout, panel: PanelId, to: Extract<DropTarget, { _tag: 'Folder' }>): boolean => {
  const dock = docksOf(layout)[to.side]
  const folder = Rail.folderOf(dock, panel)
  return to.onto === panel || (folder !== undefined && (folder.id === to.onto || folder.panels.includes(to.onto)))
}

/**
 * A drop on a dock that already shows a group is a drop on that group's strip; a stacked dock's half is its group's
 * centre; a dock group's top or bottom edge is its dock's half (the keyboard's Split down stacks a sidebar).
 */
const resolveDock = (layout: Layout, to: DropTarget): DropTarget => {
  if (to._tag === 'Dock') {
    const group = docksOf(layout)[to.side].group
    return group === null ? to : { _tag: 'Tab', group, index: to.index }
  }
  if (to._tag === 'DockEdge') {
    const half = stackedGroup(layout, to.side, to.edge)
    return half === undefined ? to : { _tag: 'Center', group: half }
  }
  if (to._tag === 'Bottom') {
    const group = bottomOf(layout).group
    return group === null ? to : { _tag: 'Tab', group, index: to.index }
  }
  if (to._tag !== 'Edge' || (to.edge !== 'top' && to.edge !== 'bottom')) return to
  const side = dockOf(layout, to.group)
  return side === undefined ? to : resolveDock(layout, { _tag: 'DockEdge', side, edge: to.edge })
}

/**
 * Opens a new panel instance (`nextPanelId` is its id) at `to`, or as a tab of the focused group; with no group at
 * all it becomes the root.
 */
const openPanel = (
  layout: Layout,
  options: {
    readonly kind: string
    readonly params?: Panel['params']
    readonly title?: string
    readonly to?: DropTarget
    readonly copy?: boolean
    readonly preview?: boolean
    readonly background?: boolean
  },
): Layout => {
  const id = nextPanelId(layout)
  const titled: Panel = { id, kind: options.kind, params: options.params ?? {}, ...(options.title === undefined ? {} : { title: options.title }) }
  const panel: Panel = {
    ...titled,
    ...(options.copy === true ? { copy: true } : {}),
    ...(options.preview === true ? { preview: true } : {}),
  }
  const withPanel: Layout = { ...layout, seq: layout.seq + 1, panels: { ...layout.panels, [id]: panel } }
  const fallback: DropTarget = layout.active === null ? { _tag: 'Root', edge: 'right' } : { _tag: 'Center', group: layout.active }
  const to = options.to !== undefined && targetExists(layout, options.to) ? options.to : fallback
  return placeAt(withPanel, id, resolveDock(layout, to), options.background === true)
}

const closePanel = (layout: Layout, options: { readonly panel: PanelId }): Layout => {
  if (layout.panels[options.panel] === undefined) return layout
  const { [options.panel]: _closed, ...panels } = layout.panels
  return foldClosedDockView(layout, { ...detach(layout, options.panel), panels }, options.panel)
}

/**
 * A sidebar shows nothing in place of the view it showed when that view closes (owner round 33, r33-img1→img2: closing
 * Terminal showed Processes), as closing a JetBrains tool window hides its area: a dock showing one group folds to its
 * rail, a stacked half goes away and its other views join the rail of the half that stays, which keeps what it shows.
 * A tab strip keeps showing the next tab, as an editor's does.
 */
const foldClosedDockView = (before: Layout, after: Layout, panel: PanelId): Layout => {
  const group = groupOf(before, panel)
  const side = group === undefined ? undefined : dockOf(before, group.id)
  if (group === undefined || side === undefined || group.active !== panel || group.panels.length < 2) return after
  const stayed = dockGroups(after, side).find(id => id !== group.id)
  if (stayed === undefined) return withDock(after, side, { collapsed: true })
  const merged = (after.groups[group.id]?.panels ?? []).reduce((next, id) => movePanel(next, { panel: id, to: { _tag: 'Center', group: stayed } }), after)
  return activatePanel(merged, { panel: before.groups[stayed]?.active ?? '' })
}

/** Closes a group and every tab in it. */
const closeGroup = (layout: Layout, options: { readonly group: GroupId }): Layout => {
  const group = layout.groups[options.group]
  if (group === undefined) return layout
  const panels = Record.filter(layout.panels, (_, id) => !group.panels.includes(id))
  return { ...removeGroup(layout, group.id), panels }
}

const activatePanel = (layout: Layout, options: { readonly panel: PanelId }): Layout => {
  const group = groupOf(layout, options.panel)
  if (group === undefined) return layout
  // Showing a panel of a collapsed dock opens the dock.
  const opened = revealGroup(layout, group.id)
  if (group.active === options.panel && layout.active === group.id) return opened
  return {
    ...opened,
    groups: { ...layout.groups, [group.id]: { ...group, active: options.panel } },
    active: group.id,
    maximized: layout.maximized === null || layout.maximized === group.id ? layout.maximized : null,
  }
}

/** Focuses a group; focusing another group than the maximized one restores the tree. */
const focusGroup = (layout: Layout, options: { readonly group: GroupId }): Layout => {
  if (layout.groups[options.group] === undefined || layout.active === options.group) return layout
  return { ...layout, active: options.group, maximized: layout.maximized === options.group ? layout.maximized : null }
}

/** Focuses the next (`step: 1`) or previous (`-1`) group in `groupOrder`, wrapping around. */
const focusAdjacent = (layout: Layout, options: { readonly step: 1 | -1 }): Layout => {
  const order = groupOrder(layout)
  if (order.length === 0) return layout
  const current = layout.active === null ? -1 : order.indexOf(layout.active)
  const next = order[(current + options.step + order.length) % order.length]
  return next === undefined ? layout : focusGroup(layout, { group: next })
}

/** Activates the next or previous tab of the focused group, wrapping around. */
const cycleTab = (layout: Layout, options: { readonly step: 1 | -1 }): Layout => {
  const group = layout.active === null ? undefined : layout.groups[layout.active]
  if (group === undefined || group.panels.length < 2) return layout
  const index = group.panels.indexOf(group.active)
  const next = group.panels[(index + options.step + group.panels.length) % group.panels.length]
  return next === undefined ? layout : activatePanel(layout, { panel: next })
}

/**
 * A panel dropped on a rail's foot: it joins that dock's rail first when it is elsewhere, then the views kept in the foot
 * at `index` (out of any folder: the foot holds none).
 */
const toFoot = (layout: Layout, panel: PanelId, to: Extract<DropTarget, { _tag: 'Dock' }>): Layout => {
  if (layout.panels[panel] === undefined) return layout
  const group = docksOf(layout)[to.side].group
  const onRail = group !== null && (layout.groups[group]?.panels.includes(panel) ?? false)
  const railed = onRail ? layout : movePanel(layout, { panel, to: { _tag: 'Dock', side: to.side, index: Number.MAX_SAFE_INTEGER } })
  const dock = docksOf(railed)[to.side]
  const foot = Rail.placedIn(Rail.footOf(dock), panel, { in: true, index: to.index })
  if (foot.join() === Rail.footOf(dock).join()) return railed
  return editRail(railed, to.side, current => Rail.withSections(Rail.withoutPanel(current, panel), { foot, lifted: Rail.liftedOf(current) }))
}

/**
 * Moves a panel to a drop target: reorder within its tab strip, merge into another group, split a group at an edge,
 * dock at the layout edge or float. Splitting the only tab of a group off itself changes nothing.
 */
const movePanel = (layout: Layout, options: { readonly panel: PanelId; readonly to: DropTarget }): Layout => {
  if (options.to._tag === 'Dock' && options.to.section === 'foot') return toFoot(layout, options.panel, options.to)
  const source = groupOf(layout, options.panel)
  const to = resolveDock(layout, options.to)
  if (source === undefined || !targetExists(layout, to)) return layout
  const reordered = to._tag === 'Folder' ? reorderInFolder(layout, options.panel, to) : undefined
  if (reordered !== undefined) return reordered
  if (to._tag === 'Folder' && alreadyFolded(layout, options.panel, to)) return layout
  // Stacking a dock's only tab above or below itself changes nothing, as splitting a one-tab group off itself.
  if (to._tag === 'DockEdge' && source.panels.length === 1 && dockGroups(layout, to.side).includes(source.id)) return layout
  const side = dockOf(layout, source.id)
  // A view in a folder or in the rail's foot leaves it when dropped back on the rail, even where it already was.
  const folded =
    side !== undefined && (Rail.folderOf(docksOf(layout)[side], options.panel) !== undefined || Rail.footOf(docksOf(layout)[side]).includes(options.panel))
  if ((to._tag === 'Tab' || to._tag === 'Center' || to._tag === 'Edge') && to.group === source.id) {
    if (to._tag === 'Center') return activatePanel(layout, { panel: options.panel })
    if (to._tag === 'Edge' && source.panels.length === 1) return layout
    // A folder's view dropped back on the rail leaves its folder, even where it already was.
    if (to._tag === 'Tab' && !folded) {
      const from = source.panels.indexOf(options.panel)
      const index = Math.min(to.index > from ? to.index - 1 : to.index, source.panels.length - 1)
      if (index === from) return activatePanel(layout, { panel: options.panel })
    }
  }
  if (source.panels.length === 1 && isFloating(layout, source.id) && to._tag === 'Float') return moveFloating(layout, { group: source.id, rect: to.rect })
  if (source.panels.length === 1 && to._tag === 'Root' && layout.root?._tag === 'Leaf' && layout.root.group === source.id) return layout
  return placeAt(detach(layout, options.panel), options.panel, to._tag === 'Tab' && to.group === source.id ? sameStripIndex(source, options.panel, to) : to)
}

const sameStripIndex = (group: Group, panel: PanelId, to: Extract<DropTarget, { _tag: 'Tab' }>): DropTarget => {
  const from = group.panels.indexOf(panel)
  return { _tag: 'Tab', group: to.group, index: to.index > from ? to.index - 1 : to.index }
}

/** Splits the focused tab off its group toward `edge` (the keyboard "split" command). */
const splitActive = (layout: Layout, options: { readonly edge: Edge }): Layout => {
  const group = layout.active === null ? undefined : layout.groups[layout.active]
  if (group === undefined) return layout
  return movePanel(layout, { panel: group.active, to: { _tag: 'Edge', group: group.id, edge: options.edge } })
}

const branchAt = (node: SplitNode | null, path: ReadonlyArray<number>): Branch | undefined => {
  if (node === null || node._tag === 'Leaf') return undefined
  const [head, ...rest] = path
  if (head === undefined) return node
  return branchAt(node.children[head]?.node ?? null, rest)
}

const replaceBranch = (node: SplitNode, path: ReadonlyArray<number>, next: Branch): SplitNode => {
  const [head, ...rest] = path
  if (head === undefined || node._tag === 'Leaf') return next
  return {
    ...node,
    children: node.children.map((child, index) => (index === head ? { size: child.size, node: replaceBranch(child.node, rest, next) } : child)),
  }
}

/**
 * Moves the boundary after child `index` of the branch at `path` (child indexes from the root) by `delta`, a fraction
 * of that branch. Both neighbours keep at least `minimumFraction`.
 */
const resize = (layout: Layout, options: { readonly path: ReadonlyArray<number>; readonly index: number; readonly delta: number }): Layout => {
  const branch = branchAt(layout.root, options.path)
  const before = branch?.children[options.index]
  const after = branch?.children[options.index + 1]
  if (layout.root === null || branch === undefined || before === undefined || after === undefined || !Number.isFinite(options.delta)) return layout
  const pair = before.size + after.size
  const size = Math.min(Math.max(before.size + options.delta, minimumFraction), pair - minimumFraction)
  if (Math.abs(size - before.size) < 1e-9) return layout
  const children = branch.children.map((child, index) =>
    index === options.index ? { size, node: child.node } : index === options.index + 1 ? { size: pair - size, node: child.node } : child,
  )
  return { ...layout, root: replaceBranch(layout.root, options.path, { ...branch, children }) }
}

/** Sets a branch's sizes outright (an equalize command, a restored drag); they are clamped and rescaled to sum to 1. */
const setSizes = (layout: Layout, options: { readonly path: ReadonlyArray<number>; readonly sizes: ReadonlyArray<number> }): Layout => {
  const branch = branchAt(layout.root, options.path)
  if (layout.root === null || branch === undefined || options.sizes.length !== branch.children.length || options.sizes.some(size => !Number.isFinite(size)))
    return layout
  const clamped = options.sizes.map(size => Math.max(size, minimumFraction))
  const total = clamped.reduce((sum, size) => sum + size, 0)
  const children = branch.children.map((child, index) => ({ size: (clamped[index] ?? minimumFraction) / total, node: child.node }))
  return { ...layout, root: replaceBranch(layout.root, options.path, { ...branch, children }) }
}

const defaultFloatRect: Rect = { x: 0.2, y: 0.15, width: 0.5, height: 0.6 }

/** Lifts a docked group out of the tree into a floating group. */
const floatGroup = (layout: Layout, options: { readonly group: GroupId; readonly rect?: Rect }): Layout => {
  const group = layout.groups[options.group]
  if (group === undefined || isFloating(layout, group.id)) return layout
  const removed = removeGroup(layout, group.id)
  return {
    ...removed,
    groups: { ...removed.groups, [group.id]: group },
    floating: [...removed.floating, { group: group.id, rect: options.rect ?? defaultFloatRect }],
    active: group.id,
  }
}

/** Docks a floating group back into the tree, at another group's edge or the layout edge (default: right). */
/** Where a floating group docks: next to a docked group, or at the layout edge when `group` is omitted. */
interface DockTarget {
  readonly group?: GroupId
  readonly edge: Edge
}

const dockGroup = (layout: Layout, options: { readonly group: GroupId; readonly to?: DockTarget }): Layout => {
  const group = layout.groups[options.group]
  if (group === undefined || !isFloating(layout, group.id)) return layout
  const floating = layout.floating.filter(entry => entry.group !== group.id)
  const to: DockTarget = options.to ?? { edge: 'right' }
  const target = to.group !== undefined && leaves(layout.root).includes(to.group) ? to.group : undefined
  if (layout.root === null) return { ...layout, floating, root: { _tag: 'Leaf', group: group.id }, active: group.id }
  const root =
    target === undefined
      ? split({ existing: layout.root, added: group.id, edge: to.edge, addedSize: 0.3 })
      : mapLeaf(layout.root, target, leaf => split({ existing: leaf, added: group.id, edge: to.edge, addedSize: 0.5 }))
  return withRoot({ ...layout, floating, active: group.id, maximized: null }, root)
}

const moveFloating = (layout: Layout, options: { readonly group: GroupId; readonly rect: Rect }): Layout => {
  if (!isFloating(layout, options.group)) return layout
  const rect = clampRect(options.rect)
  return { ...layout, floating: layout.floating.map(entry => (entry.group === options.group ? { group: entry.group, rect } : entry)), active: options.group }
}

/** Keeps a floating rect inside the layout, at least `minimumFraction` in each dimension. */
const clampRect = (rect: Rect): Rect => {
  const width = Math.min(Math.max(rect.width, minimumFraction), 1)
  const height = Math.min(Math.max(rect.height, minimumFraction), 1)
  return { width, height, x: Math.min(Math.max(rect.x, 0), 1 - width), y: Math.min(Math.max(rect.y, 0), 1 - height) }
}

/** Maximizes a docked group; maximizing the maximized group restores the tree. */
const toggleMaximize = (layout: Layout, options: { readonly group: GroupId }): Layout => {
  if (!leaves(layout.root).includes(options.group)) return layout
  return { ...layout, maximized: layout.maximized === options.group ? null : options.group, active: options.group }
}

/** Collapses or expands a dock's list (the rail stays); `collapsed` omitted toggles it. */
const toggleDock = (layout: Layout, options: { readonly side: DockSide; readonly collapsed?: boolean }): Layout =>
  withDock(layout, options.side, { collapsed: options.collapsed ?? !docksOf(layout)[options.side].collapsed })

/** Sets a dock's list width in pixels, clamped to `dockWidthBounds`. */
const resizeDock = (layout: Layout, options: { readonly side: DockSide; readonly width: number }): Layout =>
  Number.isFinite(options.width)
    ? withDock(layout, options.side, { width: Math.round(Math.min(Math.max(options.width, dockWidthBounds.minimum), dockWidthBounds.maximum)) })
    : layout

/** Sets a stacked dock's top group share of its height, clamped to `dockSplitBounds`. */
const resizeDockStack = (layout: Layout, options: { readonly side: DockSide; readonly split: number }): Layout => {
  const stack = docksOf(layout)[options.side].stack
  if (stack === undefined || !Number.isFinite(options.split)) return layout
  const split = Math.min(Math.max(options.split, dockSplitBounds.minimum), dockSplitBounds.maximum)
  return split === stack.split ? layout : withStack(layout, options.side, { ...stack, split })
}

/**
 * Hides the bottom dock whole or shows it again as it was (height and maximized state kept, VS Code's Toggle Panel);
 * `collapsed` omitted toggles it.
 */
const toggleBottom = (layout: Layout, options: { readonly collapsed?: boolean }): Layout =>
  withBottom(layout, { collapsed: options.collapsed ?? !bottomOf(layout).collapsed })

/** Lets the bottom dock fill the stage or gives the stage back (VS Code's Maximize Panel Size); it shows either way. */
const maximizeBottom = (layout: Layout, options: { readonly maximized?: boolean }): Layout =>
  bottomOf(layout).group === null ? layout : withBottom(layout, { collapsed: false, maximized: options.maximized ?? bottomOf(layout).maximized !== true })

/** Sets the bottom dock's height in pixels, clamped to `bottomHeightBounds`. */
const resizeBottom = (layout: Layout, options: { readonly height: number }): Layout =>
  Number.isFinite(options.height)
    ? withBottom(layout, { height: Math.round(Math.min(Math.max(options.height, bottomHeightBounds.minimum), bottomHeightBounds.maximum)) })
    : layout

/** Points a panel at another instance of its kind (the thread a sidebar click shows in the focused thread tab). */
const retargetPanel = (
  layout: Layout,
  options: { readonly panel: PanelId; readonly params: Panel['params']; readonly title?: string; readonly preview?: boolean },
): Layout => {
  const panel = layout.panels[options.panel]
  if (panel === undefined) return layout
  const { title: _previous, ...rest } = panel
  return {
    ...layout,
    panels: {
      ...layout.panels,
      [panel.id]: {
        ...rest,
        params: options.params,
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.preview === true ? { preview: true } : {}),
      },
    },
  }
}

const isPinned = (layout: Layout, panel: PanelId) => layout.panels[panel]?.pinned === true

/**
 * Pins or unpins a tab (a browser's pinned tab): a pinned tab goes after the pinned tabs of its strip, an unpinned one
 * first among the others, so the pinned ones lead the strip.
 */
const pinPanel = (layout: Layout, options: { readonly panel: PanelId; readonly pinned: boolean }): Layout => {
  const panel = layout.panels[options.panel]
  const group = groupOf(layout, options.panel)
  if (panel === undefined || group === undefined || (panel.pinned === true) === options.pinned) return layout
  const { pinned: _previous, preview: _preview, ...rest } = panel
  const others = group.panels.filter(id => id !== panel.id)
  const [first, ...tail] = [...others.filter(id => isPinned(layout, id)), panel.id, ...others.filter(id => !isPinned(layout, id))]
  if (first === undefined) return layout
  return {
    ...layout,
    panels: { ...layout.panels, [panel.id]: options.pinned ? { ...rest, pinned: true } : rest },
    groups: { ...layout.groups, [group.id]: { ...group, panels: [first, ...tail] } },
  }
}

/** Keeps a preview tab as a normal tab: clears `preview` (double-click, typing in its composer, Keep tab). */
const keepPanel = (layout: Layout, options: { readonly panel: PanelId }): Layout => {
  const panel = layout.panels[options.panel]
  if (panel === undefined || panel.preview !== true) return layout
  const { preview: _previous, ...rest } = panel
  return { ...layout, panels: { ...layout.panels, [panel.id]: rest } }
}

/**
 * An editor's Close Others (`others`: every tab of `panel`'s group but it) or Close to the Right (`right`: the tabs after
 * it in its strip). Pinned tabs stay; `panel` is shown when the group's shown tab closed.
 */
const closeTabs = (layout: Layout, options: { readonly panel: PanelId; readonly which: 'others' | 'right' }): Layout => {
  const group = groupOf(layout, options.panel)
  if (group === undefined) return layout
  const after = group.panels.slice(group.panels.indexOf(options.panel) + 1)
  const closing = (options.which === 'right' ? after : group.panels).filter(id => id !== options.panel && !isPinned(layout, id))
  if (closing.length === 0) return layout
  const closed = closing.reduce((next, id) => closePanel(next, { panel: id }), layout)
  return closing.includes(group.active) ? activatePanel(closed, { panel: options.panel }) : closed
}

/** The layout operations: pure, each returns a valid layout, the same object for a no-op. */
/** The split tree's groups in reading order (no dock, no floating group). */
const mainGroups = (layout: Layout): ReadonlyArray<GroupId> => leaves(layout.root)

export const Layouts = {
  nextPanelId,
  mainGroups,
  docksOf,
  dockOf,
  dockGroups,
  toggleDock,
  resizeDock,
  resizeDockStack,
  bottomOf,
  toggleBottom,
  maximizeBottom,
  resizeBottom,
  groupOrder,
  panelOrder,
  groupOf,
  isFloating,
  activePanel,
  openPanel,
  closePanel,
  closeGroup,
  activatePanel,
  focusGroup,
  focusAdjacent,
  cycleTab,
  movePanel,
  splitActive,
  resize,
  setSizes,
  floatGroup,
  dockGroup,
  moveFloating,
  clampRect,
  toggleMaximize,
  retargetPanel,
  pinPanel,
  keepPanel,
  closeTabs,
}
