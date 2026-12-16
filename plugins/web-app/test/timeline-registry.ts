import type { CodeBlockAction, MenuItem, PathOpener, ToolView } from '@notrecode/runtime-contracts/ui'
import { pageCodeBlockActions } from '@notrecode/web-plugin/code-block-actions'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pageRegistry as pluginPageRegistry } from '@notrecode/web-plugin/page-registry'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { pageToolViews } from '@notrecode/web-plugin/page-sources'

const toolViews: Array<ToolView> = []
const menuItems: Array<MenuItem> = []
const pathOpeners: Array<PathOpener> = []
const codeBlockActions: Array<CodeBlockAction> = []
const listeners = new Set<() => void>()
let version = 0

const changed = () => {
  version += 1
  for (const listener of listeners) listener()
}

pageToolViews.provide(tool => toolViews.find(view => view.tool === tool))
pageMenuItems.provide(() => menuItems)
pagePathOpeners.provide(() => pathOpeners)
pageCodeBlockActions.provide(() => codeBlockActions)
pluginPageRegistry.provide({
  hasItems: () => false,
  groups: () => false,
  toolView: tool => toolViews.find(view => view.tool === tool),
  version: () => version,
  subscribe: listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
})

const register = <T>(items: Array<T>, value: T) => {
  items.push(value)
  changed()
  return () => {
    const at = items.indexOf(value)
    if (at < 0) return
    items.splice(at, 1)
    changed()
  }
}

export const registerToolView = (view: ToolView) => register(toolViews, view)
export const registerMenuItem = (item: MenuItem) => register(menuItems, item)
export const registerPathOpener = (opener: PathOpener) => register(pathOpeners, opener)
export const registerCodeBlockAction = (action: CodeBlockAction) => register(codeBlockActions, action)
