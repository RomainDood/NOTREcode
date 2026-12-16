// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { offerParams, panelOffers, railAddOffers } from '@notrecode/web-plugin/panel-offers'
import { Effect } from 'effect'

/**
 * Every panel a built-in plugin contributes is reachable from both views menus: the rail `+` and the new tab's
 * "Choose a view" launcher. Both read the same registry through `panelOffers`; this test reads every `ui-metadata`
 * module the plugins ship, so a new kind that neither menu would list fails here the day it lands.
 *
 * Two declarations are deliberately not bare offers: the new-tab picker itself (`newTab`: the launcher) and a kind
 * that needs a named value (`plugin`: its detail view opens from a plugin row).
 */

declare global {
  interface ImportMeta {
    readonly glob: (pattern: string) => Record<string, () => Promise<object>>
  }
}

const metadata: Record<string, () => Promise<object>> = import.meta.glob('/plugins/*/src/ui-metadata.ts')

interface PanelKindEntry {
  readonly _tag: 'PanelKind'
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly newTab?: boolean | undefined
  readonly params?: ReadonlyArray<string> | undefined
  readonly needs?: ReadonlyArray<string> | undefined
  readonly instanceKey?: string | undefined
  readonly rail?: boolean | undefined
}

const isPanelKind = (entry: unknown): entry is PanelKindEntry =>
  typeof entry === 'object' && entry !== null && '_tag' in entry && entry._tag === 'PanelKind' && 'id' in entry && typeof entry.id === 'string'

const kindsLoaded = Effect.promise(() =>
  Promise.all(Object.values(metadata).map(load => load())).then(modules =>
    modules.flatMap(module => (typeof module === 'object' && module !== null ? Object.values(module) : [])).filter(isPanelKind),
  ),
)

const bareOffer = (kind: PanelKindEntry) => kind.newTab !== true && !(kind.needs ?? []).some(param => param !== 'threadId')

describe('panel reachability', () => {
  it.effect('every contributed panel is offered by the rail + and the new tab launcher, from the same registry policy', () =>
    Effect.gen(function* () {
      const kinds = yield* kindsLoaded
      assert.isAbove(kinds.length, 40, `only ${kinds.length} panel kinds were read from the plugins`)
      const expected = kinds.filter(bareOffer)
      const focused = 'thread-1'
      const launcher = panelOffers(kinds, { threadId: focused })
      const rail = railAddOffers(kinds, { threadId: focused, onRail: [] })
      const launcherIds = new Set(launcher.map(kind => kind.id))
      const railIds = new Set(rail.map(kind => kind.id))
      assert.deepStrictEqual(
        expected.filter(kind => !launcherIds.has(kind.id)).map(kind => kind.id),
        [],
        'the new tab launcher is missing a contributed panel',
      )
      assert.deepStrictEqual(
        expected.filter(kind => !railIds.has(kind.id)).map(kind => kind.id),
        [],
        'the rail + menu is missing a contributed panel',
      )
      // The Branch map (params: ['threadId']) is the case the owner found missing: it opens on the focused thread.
      assert.include(launcherIds, 'branch-map')
      assert.include(railIds, 'branch-map')
      assert.deepStrictEqual(offerParams(kinds.find(kind => kind.id === 'branch-map') ?? kinds[0]!, { threadId: focused }), {
        threadId: focused,
      })
      // With no thread focused a thread view is left out (it would open blank), and the two non-bare kinds stay out too.
      const bare = panelOffers(kinds, { threadId: '' }).map(kind => kind.id)
      assert.notInclude(bare, 'branch-map')
      assert.notInclude(bare, 'launcher')
      assert.notInclude(bare, 'plugin')
      assert.include(bare, 'discover')
    }),
  )
})
