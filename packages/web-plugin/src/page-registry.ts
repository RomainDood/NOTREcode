import type { ToolView } from '@notrecode/runtime-contracts/ui'

/**
 * What a plugin's view reads of the page's one registry of kinds and slot items, named by the shell at boot
 * (`apps/web/src/web/shell/page-registry.ts`): whether a slot holds an item a view draws inside itself, and how a tool's
 * row draws. The registry itself stays the shell's (`@notrecode/docklayout/ui/body`): a package that only reads it names
 * no plugin type, so the thread panel moves out of the shell without dragging the layout with it. Outside a page, and
 * before the shell names one, nothing holds an item and no tool declares a view, so a view with its own fallback draws
 * the fallback (the settings form's `SettingControl` chain).
 */
export interface PageRegistry {
  /** Whether `slot` holds an item that draws, so a view with its own fallback can choose it first. */
  readonly hasItems: (slot: string) => boolean
  /** Whether the item of `slot` draws once for a run of consecutive same-kind parts (`SlotItem.group`). */
  readonly groups: (slot: string) => boolean
  /** How the timeline draws a tool's row (`ToolView`), by the tool the call names. */
  readonly toolView: (tool: string) => ToolView | undefined
  /** Increments on every registration change; `subscribe` calls back after each, so a draw follows a view that joined late. */
  readonly version: () => number
  readonly subscribe: (listener: () => void) => () => void
}

const empty: PageRegistry = { hasItems: () => false, groups: () => false, toolView: () => undefined, version: () => 0, subscribe: () => () => undefined }

let registry: PageRegistry = empty

/** The page's registry as a view reads it: one small module, since the page's entry carries it. */
export const pageRegistry = {
  of: (): PageRegistry => registry,
  provide: (next: PageRegistry): void => {
    registry = next
  },
}
