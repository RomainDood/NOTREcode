import { assert, describe, it } from '@effect/vitest'
import { prefetchThreadSlots } from '../../../plugins/threads/src/ui/thread-prefetch.ts'

/**
 * A thread row's intent starts every slot item the thread panel and the timeline's row parts would draw for that
 * thread, through the registry's own loaders: the first click then comes from cache instead of waiting on 27 chunks.
 */
describe('thread row prefetch', () => {
  it('starts the thread and timeline slot items for the hovered thread through their loaders', async () => {
    const loads: Array<{ slot: string; id: string }> = []
    const source = {
      ordered: (slot: string) => (slot.startsWith('thread.') || slot.startsWith('timeline.') ? [{ id: `${slot}.item` }] : []),
      load: (slot: string, id: string) => {
        loads.push({ slot, id })
        return Promise.resolve(undefined)
      },
      version: () => 1,
    }
    await Promise.all(prefetchThreadSlots(source, 't-1'))
    assert.includeMembers(
      loads.map(entry => entry.slot),
      ['thread.header', 'thread.body', 'thread.composer', 'thread.context', 'timeline.turn.footer'],
    )
    assert.isTrue(
      loads.every(entry => entry.id === `${entry.slot}.item`),
      'every offered item of each thread slot was started',
    )
    assert.isFalse(
      loads.some(entry => entry.slot === 'shell.statusbar' || entry.slot === 'sidebar.sections'),
      'other slots are not loaded',
    )
  })
})
