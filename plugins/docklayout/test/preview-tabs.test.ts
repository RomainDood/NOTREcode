// @vitest-environment happy-dom
import { describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { makeLayoutPart } from '../src/ui/update.ts'

/**
 * Preview tabs (VS Code): a single click on a thread row opens it in the focused group's preview tab (italic title),
 * and the next single click replaces that tab's thread. Double-clicking the row or tab, typing in the composer, a new
 * tab (⌘Enter, middle click) or a drag keeps it (`KeptTab`). `web.maxTabs` caps the main area's tabs; beyond it the
 * oldest closes, previews first, then unpinned kept tabs, then pinned ones, never the tab just opened or one asking
 * before it closes. A phone has one tab visible: no preview, its replace behaviour stays.
 */
const setup = async () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  await registry.load('notes')
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const send = (message: LayoutMessage) => {
    model = part.layoutUpdate(model, message).model
    return model
  }
  return { send, current: () => model }
}

const opened = (threadId: string, extra: Partial<Parameters<typeof LayoutMessage.OpenedPanel>[0]> = {}) =>
  LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId }, ...extra })

const threadPanels = (model: LayoutModel) => Object.values(model.layout.panels).filter(panel => panel.kind === 'thread')

describe('preview tabs', () => {
  it('a single click previews a then b in one preview tab showing b', async () => {
    const { send, current } = await setup()
    send(opened('a', { preview: true }))
    expect(threadPanels(current())).toHaveLength(1)
    expect(threadPanels(current())[0]?.preview).toBe(true)
    send(opened('b', { preview: true }))
    const panels = threadPanels(current())
    expect(panels).toHaveLength(1)
    expect(panels[0]?.params['threadId']).toBe('b')
    expect(panels[0]?.preview).toBe(true)
  })

  it('keeping the preview tab then previewing c opens a second tab', async () => {
    const { send, current } = await setup()
    send(opened('a', { preview: true }))
    const [previewed] = threadPanels(current())
    send(LayoutMessage.KeptTab({ panel: previewed?.id ?? '' }))
    expect(threadPanels(current())[0]?.preview).toBeUndefined()
    send(opened('c', { preview: true }))
    expect(threadPanels(current())).toHaveLength(2)
  })

  it('opening the previewed thread without preview keeps it, clearing the flag and opening no tab', async () => {
    const { send, current } = await setup()
    send(opened('a', { preview: true }))
    const before = threadPanels(current()).length
    send(opened('a'))
    const panels = threadPanels(current())
    expect(panels).toHaveLength(before)
    expect(panels[0]?.preview).toBeUndefined()
  })

  it('SetMaxTabs closes the least recent unpinned tab, and a pinned tab survives', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.SetMaxTabs({ max: 3 }))
    send(opened('a'))
    const a = threadPanels(current())[0]
    send(LayoutMessage.PinnedTab({ panel: a?.id ?? '', pinned: true }))
    send(opened('b'))
    send(opened('c'))
    send(opened('d'))
    const panels = threadPanels(current())
    const threads = panels.map(panel => panel.params['threadId'])
    expect(panels).toHaveLength(3)
    expect(threads).toContain('a')
    expect(panels.find(panel => panel.params['threadId'] === 'a')?.pinned).toBe(true)
    expect(threads).not.toContain('b')
    expect(threads).toContain('d')
  })

  it('a pinned tab is never replaced by another open: the new thread opens in a tab of its own', async () => {
    const { send, current } = await setup()
    send(opened('a'))
    const a = threadPanels(current())[0]
    send(LayoutMessage.PinnedTab({ panel: a?.id ?? '', pinned: true }))
    send(opened('b', { replace: true }))
    const panels = threadPanels(current())
    expect(panels).toHaveLength(2)
    expect(panels.find(panel => panel.id === a?.id)).toMatchObject({ params: { threadId: 'a' }, pinned: true })
    expect(panels.find(panel => panel.params['threadId'] === 'b')).toBeDefined()
    expect(panels.find(panel => panel.params['threadId'] === 'b')?.pinned).toBeUndefined()
    expect(current().layout.groups.g1?.active).toBe(panels.find(panel => panel.params['threadId'] === 'b')?.id)
  })

  it('a pinned tab that was previewed is kept as a normal tab, so a later preview opens beside it', async () => {
    const { send, current } = await setup()
    send(opened('a', { preview: true }))
    const a = threadPanels(current())[0]
    send(LayoutMessage.PinnedTab({ panel: a?.id ?? '', pinned: true }))
    expect(threadPanels(current())[0]).toMatchObject({ pinned: true })
    expect(threadPanels(current())[0]?.preview).toBeUndefined()
    send(opened('b', { preview: true }))
    const panels = threadPanels(current())
    expect(panels).toHaveLength(2)
    expect(panels.find(panel => panel.id === a?.id)).toMatchObject({ params: { threadId: 'a' }, pinned: true })
    expect(panels.find(panel => panel.params['threadId'] === 'b')?.preview).toBe(true)
  })

  it('on a phone a preview open replaces the focused tab and is not marked preview', async () => {
    const { send, current } = await setup()
    send(LayoutMessage.ChangedViewport({ phone: true }))
    send(opened('a'))
    send(opened('b', { preview: true, replace: true }))
    const panels = threadPanels(current())
    expect(panels).toHaveLength(1)
    expect(panels[0]?.params['threadId']).toBe('b')
    expect(panels[0]?.preview).toBeUndefined()
  })
})
