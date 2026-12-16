// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { type ComposerFacts, sameComposerFactsBesidesDraft } from '@notrecode/threads/web/composer-facts'
import { openThread, ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/**
 * A composer keystroke already lives in the field: the thread view records the draft for the page's commands, but its
 * facts render is the same composer, so it does not publish the draft straight back (one less render per key).
 */
describe('composer keystroke facts', () => {
  it('marks a composer-originated draft as local and clears it on the next update', () => {
    const opened = openThread(ThreadViewPart.init().model, 't1', 'One', undefined)
    const typed = ThreadViewPart.update(opened, ThreadViewMessage.ComposerTyped({ value: 'ab' }))
    assert.strictEqual(typed.model.draft, 'ab')
    assert.isTrue(typed.model.composerTyped)
    const command = ThreadViewPart.update(typed.model, ThreadViewMessage.UpdatedDraft({ value: 'from a command' }))
    assert.strictEqual(command.model.draft, 'from a command')
    assert.isFalse(command.model.composerTyped)
    const other = ThreadViewPart.update(typed.model, ThreadViewMessage.GotAnswering({ as: '' }))
    assert.isFalse(other.model.composerTyped, 'another update draws the composer facts again')
  })

  it('compares the facts a composer draw reads without its draft', () => {
    const base: ComposerFacts = {
      scope: '',
      threadId: 't1',
      draft: 'a',
      recalling: false,
      busy: false,
      subagentWorking: false,
      answerWait: false,
      runId: '',
      pending: [],
      preparing: 0,
      busyEnter: 'queue',
    }
    assert.isTrue(sameComposerFactsBesidesDraft(base, { ...base, draft: 'ab' }))
    assert.isFalse(sameComposerFactsBesidesDraft(base, { ...base, busy: true }))
  })
})
