import { assert, describe, it } from '@effect/vitest'
import { ThreadTitles } from '../src/contracts.ts'

/** A cluster that a UTF-16 slice can cut in two: one high surrogate with no low surrogate after it, or the reverse. */
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('a thread title from its first message', () => {
  it('drops an astral emoji that will not fit whole rather than keeping half of it', () => {
    // 58 letters, then the emoji: its two UTF-16 units straddle the 59th character the ellipsis leaves free.
    const title = ThreadTitles.fromMessage(`${'a'.repeat(58)}🦊 tail`)
    assert.strictEqual(title, `${'a'.repeat(58)}…`)
    assert.notMatch(title, loneSurrogate)
  })

  it('keeps an astral emoji that fits whole in the slot before the ellipsis', () => {
    assert.strictEqual(ThreadTitles.fromMessage(`${'a'.repeat(57)}🦊 tail`), `${'a'.repeat(57)}🦊…`)
  })

  it('takes the first non-blank line on one line, and cuts only what does not fit', () => {
    assert.strictEqual(ThreadTitles.fromMessage('a'.repeat(60)), 'a'.repeat(60))
    assert.strictEqual(ThreadTitles.fromMessage('a'.repeat(61)), `${'a'.repeat(59)}…`)
    assert.strictEqual(ThreadTitles.fromMessage('\n  Fix the login page\nmore'), 'Fix the login page')
    assert.strictEqual(ThreadTitles.fromMessage('  two\t\tspaced   words  '), 'two spaced words')
  })

  it('drops terminal escapes and invisible characters, and names an empty message untitled', () => {
    assert.strictEqual(ThreadTitles.fromMessage('\u001B[31mred\u001B[0m alert\u200B'), 'red alert')
    assert.strictEqual(ThreadTitles.fromMessage('\u202Egnp.exe'), 'gnp.exe')
    assert.strictEqual(ThreadTitles.fromMessage('\u001B[0m\n  \nsecond line'), 'second line')
    assert.strictEqual(ThreadTitles.fromMessage('   '), 'untitled')
  })

  it('reads a message whose first part is a call from its text, else the call and its argument', () => {
    assert.strictEqual(ThreadTitles.fromParts([{ _tag: 'Text', text: 'Fix the login page\nmore' }]), 'Fix the login page')
    assert.strictEqual(ThreadTitles.fromParts([{ _tag: 'ToolCall', tool: 'Bash', input: { command: 'jj status', description: 'status' } }]), 'Bash jj status')
    assert.strictEqual(ThreadTitles.fromParts([{ _tag: 'ToolResult' }]), 'untitled')
  })
})
