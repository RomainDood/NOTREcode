import type { IslandParams } from '@notrecode/web-plugin'
import type { Registry } from '@notrecode/docklayout/ui/body'
import { documentVersion, type Layout, type LayoutDocument, type Panel } from '@notrecode/docklayout/tree'
import { islands } from '../effect-ui/islands.ts'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { KernelClient } from '../kernel-client.ts'

/**
 * The shell's layout: the kinds the shell draws itself, the arrangement a device with no saved layout shows, and the
 * upgrade of a layout saved before the sidebar was a dock.
 */

/** What a panel body may need: the page's connection and the panel's params. */
export type ShellBodyRequirements = KernelClient | IslandParams

export type ShellRegistry = Registry<ShellBodyRequirements>

/** The panel kinds the shell draws itself. */
export const shellKinds = {
  thread: 'thread',
  settings: 'settings',
  /** One Settings section on its own, so it can be kept on the rail (DSH's settings ⋯ › Keep in sidebar). */
  settingsSection: 'settings-section',
  railOrganize: 'rail-organize',
} as const

/** The threads plugin's list (its `ui-metadata.ts`): the left sidebar a new device starts with holds it. */
const threadListKind = 'threads'

/** The thread a thread tab shows; `''` is the new-thread page. */
const threadOf = (panel: Pick<Panel, 'params'>): string => {
  const threadId = panel.params['threadId']
  return typeof threadId === 'string' ? threadId : ''
}

/**
 * The agent a new-thread tab opened with (`page.thread.new { agent }`, the Agents panel's Start thread): its first
 * message runs that agent on its own model. `undefined` for any other tab.
 */
const agentOf = (panel: Pick<Panel, 'params'> | undefined): { readonly id: string; readonly model: string } | undefined => {
  const agent = panel?.params['agent']
  return typeof agent === 'string' && agent !== '' ? { id: agent, model: '' } : undefined
}

/** The folder a new-thread tab opened in (`page.thread.new { project }`); `''` for the server's own folder. */
const projectOf = (panel: Pick<Panel, 'params'> | undefined): string => {
  const project = panel?.params['project']
  return typeof project === 'string' ? project : ''
}

/** The named slots the shell draws; a plugin adds items with `contributeUi` (plugins/docklayout README, "Slots"). */
export const shellSlots = {
  threadHeader: 'thread.header.actions',
  /** DSH's top bar, start group: what the thread is doing (its plan's progress, the ports its processes listen on). */
  threadHeaderLead: 'thread.header.lead',
  settings: 'settings.sections',
  sidebar: 'sidebar.sections',
  statusbar: 'statusbar.items',
  palette: 'palette.actions',
} as const

/**
 * The slots that fold their items past a budget into the thread's ⋯ (`tab-menu.ts`, one menu with the thread's own
 * entries). Owner round 38 and its council: a plugin's header action defaults to the ⋯ and earns the bar by declaring
 * `placement: 'bar'` (the diff stat, Land, Share), each drawing nothing without news; the model and who else is watching
 * are pinned (`SlotItem.pinned`). Five fit a wide bar; a phone keeps the header one line (the drawer, the title, the
 * pinned marks, the ⋯) and folds the rest, the diff stat first in the ⋯: the council gave the diff the phone's one free
 * place, but at 390 px it cut the title to 144 px, and the title's room was the owner's earlier call. The start chips all
 * draw on a wide page and fold on a phone.
 */
const overflowing = {
  [shellSlots.threadHeader]: { wide: 5, phone: 0, placement: 'menu' },
  [shellSlots.threadHeaderLead]: { wide: Number.POSITIVE_INFINITY, phone: 0, placement: 'bar' },
} as const

/** The budget a slot declares, or none: every item draws. */
export const slotBudget = (slot: string) => (slot === shellSlots.threadHeader || slot === shellSlots.threadHeaderLead ? overflowing[slot] : undefined)

/**
 * Registers the shell's kinds and one kind per island that opens as a panel, with the same fields a plugin's `PanelKind`
 * declares: a view with params opens one tab per value of its first param, a view without params one. Every New thread
 * tab is its own draft (its thread id is empty, so it has no instance key); a thread has one tab.
 */
const registerShellKinds = (registry: ShellRegistry): void => {
  // The thread id is the tab's own, never the focused thread's: `instanceKey` without `params`, so opening it fills nothing.
  registry.registerKind({ id: shellKinds.thread, title: 'Thread', icon: iconMasks.chat, instanceKey: 'threadId' })
  registry.registerKind({
    id: shellKinds.settings,
    title: 'Settings',
    icon: iconMasks.settings,
    // One Settings tab: an open focuses it. `copies` still lets a person ask for a second one on purpose (a rail item's
    // ⌘/Ctrl-click, a sidebar's Open in a new tab), each panel keeping its own section list width.
    multiple: false,
    copies: true,
  })
  registry.registerKind({
    id: shellKinds.settingsSection,
    title: 'Settings section',
    icon: iconMasks.settings,
    params: ['section'],
    needs: ['section'],
    instanceKey: 'section',
  })
  registry.registerKind({
    id: shellKinds.railOrganize,
    title: 'Organize rail',
    icon: iconMasks.sidebar,
    multiple: false,
    paletteLabel: 'Organize rail…',
    opensIn: 'main',
  })
  for (const entry of islands) {
    if (entry.place !== 'panel') continue
    registry.registerKind({
      id: entry.id,
      title: entry.label,
      icon: entry.icon,
      multiple: false,
      // Each island draws per panel (`shell-view.ts` keys it by the panel), so a ⌘-drag may open a second one.
      copies: true,
    })
  }
}

/** A 240 px thread column beside its 60 px rail, no right edge (owner round 12; resizable, kept per device with the layout). */
const leftDock = { collapsed: false, width: 240 } as const
const rightDock = { group: null, collapsed: false, width: 320 } as const

/**
 * The left sidebar's rail holds Threads (the thread list shown), the main area the new-thread page. A plugin's kind with
 * `rail: true` (Usage, Traces) joins the rail once per device while its plugin is on (`rail-offers.ts`).
 */
const defaultLayout: Layout = {
  root: { _tag: 'Leaf', group: 'g1' },
  groups: { g1: { id: 'g1', panels: ['p1'], active: 'p1' }, g2: { id: 'g2', panels: ['p2'], active: 'p2' } },
  panels: {
    p1: { id: 'p1', kind: shellKinds.thread, params: { threadId: '' } },
    p2: { id: 'p2', kind: threadListKind, params: {} },
  },
  floating: [],
  active: 'g1',
  maximized: null,
  docks: { left: { ...leftDock, group: 'g2' }, right: rightDock },
  seq: 5,
}

const defaultDocument = (): LayoutDocument => ({ version: documentVersion, layout: defaultLayout, states: {} })

/** A layout saved before the sidebar was a dock (no `docks`): the thread list goes into the left sidebar. */
const upgradeLayout = (layout: Layout): Layout => {
  if (layout.docks !== undefined) return layout
  const group = `g${layout.seq}`
  const panel = `p${layout.seq + 1}`
  return {
    ...layout,
    groups: { ...layout.groups, [group]: { id: group, panels: [panel], active: panel } },
    panels: { ...layout.panels, [panel]: { id: panel, kind: threadListKind, params: {} } },
    docks: { left: { ...leftDock, group }, right: rightDock },
    seq: layout.seq + 2,
  }
}

/** The shell's layout: its kinds, the thread a tab shows, the arrangement a new device starts from and its upgrade. */
export class ShellLayout {
  static readonly threadOf = threadOf
  static readonly agentOf = agentOf
  static readonly projectOf = projectOf
  static readonly registerKinds = registerShellKinds
  static readonly defaultDocument = defaultDocument
  static readonly upgrade = upgradeLayout
}
