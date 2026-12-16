// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, shellRegistry } from './fixtures/shell-root.ts'

/**
 * An app-bound Cmd/Ctrl shortcut cancels the browser's own command synchronously: Cmd+P must not open print, Cmd+F the
 * browser's find, Cmd+K the link/search bar. The central keydown dispatcher calls `preventDefault` before it returns,
 * not in a later stream step, so `defaultPrevented` is already true when `dispatchEvent` returns.
 */
describe('app-bound Cmd/Ctrl shortcuts cancel the browser default', () => {
  it.effect('preventDefault is true synchronously for Mod+K, Mod+F and a plugin command’s Mod+P', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      const remove = registry.registerPageCommand({
        _tag: 'PageCommand',
        plugin: 'scratchpad',
        id: 'page.scratchpad.note',
        title: 'New note',
        description: 'Open a new note.',
        input: { type: 'object', properties: {} },
        authority: 'any',
        run: { _tag: 'OpenPanel', kind: 'threads', params: {} },
        keys: ['Mod+P'],
      })
      try {
        const page = yield* bootShell({ registry })
        const draft = yield* appeared(page.element, '#message-draft')
        const press = (init: KeyboardEventInit): KeyboardEvent => {
          const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
          draft.dispatchEvent(event)
          return event
        }
        assert.isTrue(press({ key: 'k', code: 'KeyK', metaKey: true }).defaultPrevented, 'Mod+K')
        assert.isTrue(press({ key: 'f', code: 'KeyF', metaKey: true }).defaultPrevented, 'Mod+F')
        assert.isTrue(press({ key: 'p', code: 'KeyP', metaKey: true }).defaultPrevented, 'Mod+P')
      } finally {
        remove()
      }
    }).pipe(Effect.scoped),
  )
})
