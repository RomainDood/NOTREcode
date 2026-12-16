import { resolveSlot } from '@notrecode/docklayout/order'
import { createRegistry, slotItemKey } from '@notrecode/docklayout/ui/body'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pagePanels } from '@notrecode/web-plugin/page-panels'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { pageCodeBlockActions } from '@notrecode/web-plugin/code-block-actions'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { pageSettingsFixes } from '@notrecode/web-plugin/settings-fix'
import { pageOperations, pageSlots, pageThemeDecorations, pageToolViews, pageTurns, type SlotSource } from '@notrecode/web-plugin/page-sources'
import { pageRegistry as pluginPageRegistry } from '@notrecode/web-plugin/page-registry'
import { Effect, Stream, Struct } from 'effect'
import { provideAgentReads } from './agent-reads.ts'
import { provideAttachmentReads } from './attachment-reads.ts'
import { provideFleetLink } from './fleet-link.ts'
import { registerSettingPickers } from './setting-pickers.ts'
import { ShellLayout, shellKinds, type ShellRegistry } from './shell-layout.ts'

/**
 * The page's one registry of panel kinds and slot items: the shell's own kinds, the islands that open as panels, and
 * what plugins contribute once connected. The entry mounts the root on it; the shell actions and the WebMCP glue read
 * the kinds it holds when they list them.
 */
export const pageRegistry: ShellRegistry = createRegistry()
ShellLayout.registerKinds(pageRegistry)
// The shell's IdPicker, the default setting control for the kinds it names, registered as a plugin's would be: a plugin
// replaces it with `replace: settingControls.pickerId(kind)` or draws first with a lower `rank`.
registerSettingPickers(pageRegistry)

// What a plugin's view may offer to open (the new tab's launcher, from the same offers the rail `+` lists): a thread tab
// as New thread, a thread view while one is focused, so it opens on that thread as `page.panel.open` does. The shell's
// descriptions, the offers policy and the focused-thread reader load with the list, never with the first paint.
pagePanels.provide(() =>
  Promise.all([import('./view-descriptions.ts'), import('@notrecode/web-plugin/panel-offers'), import('@notrecode/web-plugin/focused-thread')]).then(
    ([{ viewDescriptions }, { PanelOffers }, { focusedThread }]) =>
      PanelOffers.of(pageRegistry.kinds(), { threadId: focusedThread.current() }).map(kind => ({
        kind: kind.id,
        title: kind.id === shellKinds.thread ? 'New thread' : kind.title,
        ...Struct.pick(kind, ['icon', 'plugin', 'badge', 'keywords']),
        params: kind.params ?? [],
        thread: (kind.params ?? []).includes('threadId') || (kind.needs ?? []).includes('threadId'),
        description: kind.description ?? viewDescriptions.get(kind.id),
      })),
  ),
)

/**
 * The page's slots as a view reads them, built over one registry: an item draws for `params` when its `when` holds and an
 * enabled plugin serves every operation it `requires`; `declared` answers them all, so a view that supplies its own
 * fallback (the settings form) reads what a kind declares. One implementation for the shell and the tests that drive a
 * form.
 */
export const pageSlotSource = (registry: ShellRegistry): SlotSource => {
  /** The slot's items that hold for `params`, in their declared order, whether or not their operations are served. */
  const settled = (slot: string, params: Readonly<Record<string, string>>) =>
    resolveSlot(registry.slotItems(slot))
      .ordered.filter(item => slotWhenHolds({ when: item.when, params }))
      .map(item => ({ id: item.id, requires: item.requires, fallback: item.fallback }))
  return {
    ordered: (slot, params) => settled(slot, params).filter(item => pageOperations.serves(item.requires)),
    declared: settled,
    load: (slot, id) => registry.load(slotItemKey({ slot, id })),
    version: registry.version,
    subscribe: registry.subscribe,
  }
}

pageSlots.provide(pageSlotSource(pageRegistry))

// What a plugin's view reads of the same registry without importing the layout type (`@notrecode/web-plugin/page-registry`):
// whether a slot holds an item it must draw, and how a tool's row draws. The thread panel reads it after 4f-panel.
pluginPageRegistry.provide({
  hasItems: slot => pageRegistry.slotItems(slot).length > 0,
  toolView: pageRegistry.toolView,
  version: pageRegistry.version,
  subscribe: pageRegistry.subscribe,
})

// The entries plugins add to a context menu, which a plugin's own menu (a thread row's) lists after its entries.
pageMenuItems.provide(pageRegistry.menuItems)

// What opens a workspace file an answer links to: the plugins' openers, highest priority first.
pagePathOpeners.provide(pageRegistry.pathOpeners)

// The buttons plugins put in a fenced code block's bar, by the block's language.
pageCodeBlockActions.provide(pageRegistry.codeBlockActions)

// The answers a run waiting on a tool offers in place of Approve and Reject, by the tool it waits on.
pageApprovalViews.provide({ views: pageRegistry.approvalViews, subscribe: pageRegistry.subscribe })

// The Settings sections a plugin's view offers as the fix for a failure (`SettingsSection.fixes`), live.
pageSettingsFixes.provide({ sections: pageRegistry.settingsSections, subscribe: pageRegistry.subscribe })

// The view a tool declares (`ToolView`): what a run card reads of the call it waits on.
pageToolViews.provide(pageRegistry.toolView)

// The turns a plugin's thread list follows, read from `agent.events` only once a view subscribes.
pageTurns.provide(() => Stream.unwrap(Effect.promise(() => import('./turn-steps.ts')).pipe(Effect.map(module => module.turnSteps))))

// The theme cards' previews read the generated decorations table, which only the shell carries.
pageThemeDecorations.provide(() => import('../theme-decorations.gen.ts').then(module => module.themeDecorations))

// What a plugin's panel reads of the plugins that depend on `threads` itself (`fleet-link`, `agent-reads`,
// `attachment-reads`): the panel moves into `plugins/threads` (`4f-panel`), so the page names these views once at boot,
// as it names the registry above.
provideFleetLink()
provideAgentReads()
provideAttachmentReads()
