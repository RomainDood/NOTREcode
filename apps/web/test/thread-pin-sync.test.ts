// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { bootModel, commandMessages, shellUpdate } from './fixtures/shell-root.ts'

/**
 * One pin concept for a thread: the thread list's Pin thread / Unpin thread and a thread tab's own pin are the same
 * state. The list's facts reach the shell as `threadPinsChannel`'s map and pin or unpin the open thread tabs; a thread
 * tab opened while its thread is pinned takes the pin; and `page.tab.pin` on a thread tab marks the thread pinned too.
 */
const update = shellUpdate()

const opened = (model: ShellModel, threadId: string): ShellModel =>
  update.update(model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId }, title: threadId }) })).model

const panelOf = (model: ShellModel, threadId: string) =>
  Object.values(model.panels.layout.panels).find(panel => panel.kind === 'thread' && panel.params['threadId'] === threadId)

describe('one pin concept for threads', () => {
  it('pins and unpins the open thread tab from the list’s thread pins', () => {
    const model = opened(bootModel(), 't1')
    assert.isDefined(panelOf(model, 't1'))
    const pinned = update.update(model, ShellMessage.ReceivedThreadPins({ pins: { t1: true } })).model
    assert.isTrue(panelOf(pinned, 't1')?.pinned)
    const unpinned = update.update(pinned, ShellMessage.ReceivedThreadPins({ pins: { t1: false } })).model
    assert.notStrictEqual(panelOf(unpinned, 't1')?.pinned, true)
  })

  it('a thread tab opened while its thread is pinned takes the pin', () => {
    const known = update.update(bootModel(), ShellMessage.ReceivedThreadPins({ pins: { t2: true } })).model
    const model = opened(known, 't2')
    assert.isTrue(panelOf(model, 't2')?.pinned)
  })

  it('page.tab.pin on a thread tab pins the layout tab and marks the thread pinned', () => {
    const model = opened(bootModel(), 't1')
    const panel = panelOf(model, 't1')
    assert.isDefined(panel)
    const messages = commandMessages('tab.pin', model, { panel: panel?.id, pinned: true })
    assert.deepStrictEqual(
      messages.map(message => message._tag),
      ['GotPanelsMessage', 'ActedOnThread'],
    )
    assert.deepStrictEqual(messages[1], ShellMessage.ActedOnThread({ threadId: 't1', act: { _tag: 'Mark', mark: 'pin' } }))
  })

  it('page.tab.pin on a non-thread tab only pins the layout tab', () => {
    const model = update.update(bootModel(), ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'settings', params: {} }) })).model
    const panel = Object.values(model.panels.layout.panels).find(candidate => candidate.kind === 'settings')
    assert.isDefined(panel)
    const messages = commandMessages('tab.pin', model, { panel: panel?.id, pinned: true })
    assert.deepStrictEqual(
      messages.map(message => message._tag),
      ['GotPanelsMessage'],
    )
  })
})
