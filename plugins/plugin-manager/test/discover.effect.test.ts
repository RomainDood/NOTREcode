// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { afterEach, assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { MarketEntry, PluginAnatomy } from '../src/contracts.ts'
import {
  CheckSource,
  DiscoverMessage,
  DiscoverNoDeps,
  InstallFromIndex,
  installInputOf,
  LoadAnatomy,
  LoadCatalog,
  LoadImpact,
  LoadShot,
  LoadSteps,
  ConfirmCatalog,
  RefreshSource,
  discoverUrl,
  ExpireToast,
  Toggle,
  WriteSource,
} from '../src/ui/discover/discover.ts'

/**
 * Discover as the marketplace (owner round 28 item 5; research/marketplace-2026-12-05.md): every plugin
 * `plugins.catalog` answers is a card with its pitch, its features and a one-click switch; search and categories narrow
 * the grid; a plugin's page shows its screenshots, what it adds (`plugins.anatomy`) and what turning it off takes
 * (`plugins.impact`). Each read is settled with the answer its operation gives, so the panel is tested as the shell
 * mounts it, and two panels are two mounts.
 */

const entry = (id: string, extra: Partial<MarketEntry> = {}): MarketEntry => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  description: `${id} does a thing`,
  kind: 'builtin',
  status: 'enabled',
  version: '1.0.0',
  source: 'builtin',
  area: 'general',
  tags: [],
  icon: null,
  core: false,
  onboarding: 0,
  pitch: null,
  useCases: [],
  features: [],
  screenshots: [],
  install: null,
  path: null,
  integrity: null,
  signature: null,
  signer: null,
  listedBy: null,
  recommended: false,
  updatedAt: null,
  ...extra,
})

const backlog = entry('backlog', {
  status: 'disabled',
  tags: ['collaboration', 'agents'],
  pitch: 'A kanban board shared by people and agents.',
  useCases: ['**Let agents pick up the next ticket**: an agent claims an item.'],
  features: [
    { id: 'board', title: 'The board', summary: 'Columns of items you move with the keyboard.', surfaces: ['web', 'cli'] },
    { id: 'review-gate', title: 'A review gate before done', summary: 'A finished run lands in review.', surfaces: ['web'] },
  ],
  screenshots: [{ desktop: 'apps/web/artifacts/backlog-desktop-01-board.png', phone: 'apps/web/artifacts/backlog-phone-01-board.png' }],
})
const goals = entry('goals', { tags: ['agents'], pitch: 'Keep a goal in view while you work.' })
const threads = entry('threads', { core: true, tags: ['collaboration'] })
const catalog = [backlog, goals, threads]

const anatomy: PluginAnatomy = {
  id: 'backlog',
  name: 'Backlog',
  area: 'general',
  status: 'disabled',
  operations: ['backlog.list', 'backlog.create'],
  contributions: [],
  ui: [{ plugin: 'backlog', kind: 'panel', id: 'board', title: 'Board', slot: null }],
  cli: [{ command: 'backlog', summary: 'The board in a terminal.' }],
  tui: [],
  settings: ['backlog.columns'],
  requires: [],
  calls: [],
  dependents: { turnsOff: [], degrades: [] },
}

const changed = (id: string) => ({
  id,
  files: [{ file: 'installation/config.json', change: 'wrote' }],
  generation: { generation: 7, added: [], removed: [], changed: [id] },
})

const backlogShot = 'apps/web/artifacts/backlog-desktop-01-board.png'
const backlogPhone = 'apps/web/artifacts/backlog-phone-01-board.png'
const png = 'data:image/png;base64,iVBORw0KGgo='
/** Backlog's card screenshot, which the grid reads as it draws. */
const thumb = DiscoverMessage.ShotLoaded({ file: backlogShot, src: png })

/** The panel as it opens: its own URL state (`discoverUrl`, the card size) read first, at its defaults. */
const scene = () => Effect.map(HtmlScene.make(DiscoverNoDeps, {}), s => s.resolve(discoverUrl.reading, discoverUrl.defaults))
const card = (id: string) => Locator.attr('data-plugin', id)

afterEach(() => globalThis.history.replaceState(null, '', '/'))

describe('Discover marketplace', () => {
  it.effect('shows every plugin the build catalogs as a card with its pitch and features, never "no catalog"', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.expect(Locator.attr('data-discover-loading', ''))
        .toExist()
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.attr('data-panel-count', '3'))
        .toExist()
        .expect(Locator.inside(card('backlog'), Locator.text('A kanban board shared by people and agents.')))
        .toExist()
        .expect(Locator.inside(card('backlog'), Locator.text('2 features')))
        .toExist()
        .expect(Locator.inside(card('goals'), Locator.text('Keep a goal in view while you work.')))
        .toExist()
        // A core plugin has no switch: it cannot be turned off.
        .expect(Locator.inside(card('threads'), Locator.attr('data-state', 'core')))
        .toExist()
        .expect(Locator.text('no catalog'))
        .toBeAbsent()
    }),
  )

  it.effect('a catalog row says what arrived since its last fetch, and refreshes only that source', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      const source = (name: string, releases: number, arrived: number) => ({
        name,
        url: `https://${name}.test/notrecode.catalog.json`,
        state: 'fresh' as const,
        fetchedAt: 1,
        releases,
        new: arrived,
        shadowed: [],
        detail: null,
      })
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog, sources: [source('notrecode', 1, 0), source('team', 3, 2)] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.attr('data-catalog-new'))
        .toHaveText('+2')
        .click(HtmlLocator.role('button', { name: 'Refresh catalog team' }))
        .expectHas(RefreshSource)
        .resolve(RefreshSource, DiscoverMessage.SourcesWritten())
        .expectHas(LoadCatalog)
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog, sources: [source('notrecode', 1, 0), source('team', 3, 0)] }))
    }),
  )

  it.effect('an index install carries the hash its registry published, and only when it has one', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(installInputOf({ source: 'npm:notrecode-linear-sync@1.2.0', path: null, grant: [], integrity: 'sha256-abc' }), {
        source: 'npm:notrecode-linear-sync@1.2.0',
        expectedIntegrity: 'sha256-abc',
      })
      // A monorepo layout: the source is the repository, the path names the plugin inside it.
      assert.deepStrictEqual(installInputOf({ source: 'github:ada/monorepo#v2.0.0', path: 'plugins/greeter', grant: ['net'], integrity: null }), {
        source: 'github:ada/monorepo#v2.0.0',
        path: 'plugins/greeter',
        grant: ['net'],
      })
    }),
  )

  it.effect('the seeded release is an Install card that names its registry and installs from its path and hash', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      const seed = {
        name: 'seed',
        url: 'https://raw.githubusercontent.com/astahmer/NOTREcode/main/plugins/plugin-manager/registry/notrecode.catalog.json',
        state: 'fresh' as const,
        fetchedAt: 1,
        releases: 1,
        new: 0,
        shadowed: [],
        detail: null,
      }
      const other = { ...seed, name: 'community', url: 'https://community.test/notrecode.catalog.json' }
      const scratchpad = entry('scratchpad', {
        name: 'Scratchpad',
        kind: 'index',
        status: 'available',
        install: 'github:astahmer/NOTREcode#33dd4953c8db3424e10cb76dd7a18f4e22810486',
        path: 'docs/guide/hello-panel',
        integrity: 'sha256-1f1da625223c46a4fc35d104c32380047cdb7bcd7c0ab1a05a4b98d915dfc014',
        signature: 'unsigned',
        listedBy: 'seed',
      })
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [...catalog, scratchpad], sources: [seed, other] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(card('scratchpad'), Locator.attr('data-plugin-catalog', 'seed')))
        .toHaveText('seed')
        .click(HtmlLocator.role('button', { name: 'Install Scratchpad' }))
        .expectHas(InstallFromIndex)
        .resolve(InstallFromIndex, DiscoverMessage.Toggled({ id: 'scratchpad', result: changed('scratchpad'), enable: true, adds: [], undo: false }))
        .resolve(
          LoadCatalog,
          DiscoverMessage.CatalogLoaded({
            entries: [...catalog, { ...scratchpad, kind: 'installed', status: 'enabled', install: null }],
            sources: [seed, other],
          }),
        )
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .expect(card('scratchpad'))
        .toExist()
        .resolve(ExpireToast, DiscoverMessage.ToastExpired({ id: 1 }))
    }),
  )

  it.effect('the Registry facet narrows the grid to the plugins one catalog lists, and Group by registry says who lists what', () =>
    Effect.gen(function* () {
      const grouped = yield* HtmlScene.make(DiscoverNoDeps, {}).pipe(
        Effect.map(s => s.resolve(discoverUrl.reading, { ...discoverUrl.defaults, group: 'registry' })),
      )
      const source = (name: string, releases: number) => ({
        name,
        url: `https://${name}.test/notrecode.catalog.json`,
        state: 'fresh' as const,
        fetchedAt: 1,
        releases,
        new: 0,
        shadowed: [],
        detail: null,
      })
      const jira = entry('jira-sync', { kind: 'index', status: 'available', install: 'npm:jira-sync@1.0.0', listedBy: 'team' })
      const linear = entry('linear-sync', { kind: 'index', status: 'available', install: 'npm:linear-sync@1.0.0', listedBy: 'notrecode' })
      grouped
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [...catalog, jira, linear], sources: [source('notrecode', 1), source('team', 1)] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        // Grouped by registry: one section per catalog, then the plugins no catalog lists.
        .expect(Locator.inside(Locator.attr('data-group', 'team'), card('jira-sync')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-group', 'notrecode'), card('linear-sync')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-group', 'none'), card('goals')))
        .toExist()
        // The Registry facet: two catalogs offer one box each, and a plugin no catalog lists offers its own.
        .expect(Locator.inside(Locator.attr('data-filter-group', 'registries'), Locator.attr('data-filter-option', 'team')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-filter-group', 'registries'), Locator.attr('data-filter-option', 'none')))
        .toExist()
        .click(Locator.attr('data-filter-option', 'team'))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('jira-sync'))
        .toExist()
        .expect(card('linear-sync'))
        .toBeAbsent()
        .expect(card('goals'))
        .toBeAbsent()
    }),
  )

  it.effect('search reads feature text, a category and the state narrow the grid, and an empty result offers to clear', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .type(Locator.attr('id', 'discover-search'), 'review gate')
        .resolve(discoverUrl.writing, undefined)
        .expect(card('backlog'))
        .toExist()
        .expect(card('goals'))
        .toBeAbsent()
        .type(Locator.attr('id', 'discover-search'), '')
        .resolve(discoverUrl.writing, undefined)
        .click(Locator.attr('data-filter-option', 'agents'))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('goals'))
        .toExist()
        .expect(card('threads'))
        .toBeAbsent()
        .click(Locator.attr('data-filter-option', 'off'))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('backlog'))
        .toExist()
        .expect(card('goals'))
        .toBeAbsent()
        .type(Locator.attr('id', 'discover-search'), 'zzz')
        .resolve(discoverUrl.writing, undefined)
        .expect(Locator.attr('data-discover-empty', ''))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Clear filters' }))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('threads'))
        .toExist()
    }),
  )

  it.effect(
    'a card enables a plugin in one click and keeps saying Enabling… until the catalog shows it enabled, then a toast names what it added with Undo (owner round 34 item 5, round 36)',
    () =>
      Effect.gen(function* () {
        const s = yield* scene()
        s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
          .resolve(LoadShot, thumb)
          .click(HtmlLocator.role('button', { name: 'Enable Backlog' }))
          .expectHas(Toggle)
          .expect(HtmlLocator.role('button', { name: 'Enabling… Backlog' }))
          .toExist()
          .resolve(Toggle, DiscoverMessage.Toggled({ id: 'backlog', result: changed('backlog'), enable: true, adds: ['Board', '2 commands'], undo: false }))
          // The write answered, the plugins have not reloaded yet: the button still says it is working, no toast yet.
          .expect(HtmlLocator.role('button', { name: 'Enabling… Backlog' }))
          .toExist()
          .expect(Locator.attr('id', 'discover-toast'))
          .toBeAbsent()
          // A catalog read during the generation swap still lists it disabled: it never flips back to Enable.
          .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
          .expect(HtmlLocator.role('button', { name: 'Enabling… Backlog' }))
          .toExist()
          .expect(HtmlLocator.role('button', { name: 'Enable Backlog' }))
          .toBeAbsent()
          .resolve(ConfirmCatalog, DiscoverMessage.CatalogLoaded({ entries: [{ ...backlog, status: 'enabled' }, goals, threads] }))
          .expect(HtmlLocator.role('button', { name: 'Disable Backlog' }))
          .toExist()
          .expect(Locator.attr('id', 'discover-toast'))
          .toHaveText(/^Backlog enabledAdds Board, 2 commandsUndo$/)
          .expect(Locator.text('installation/config.json', { exact: false }))
          .toBeAbsent()
          .expect(Locator.text('generation', { exact: false }))
          .toBeAbsent()
          .keepPending(ExpireToast)
          // Undo is the same switch the other way; its own toast offers no second Undo.
          .click(HtmlLocator.role('button', { name: 'Undo' }))
          .expectHas(Toggle.make({ id: 'backlog', enable: false, undo: true }))
          .resolve(Toggle, DiscoverMessage.Toggled({ id: 'backlog', result: changed('backlog'), enable: false, adds: [], undo: true }))
          .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
          .expect(Locator.attr('id', 'discover-toast'))
          .toHaveText('Backlog disabled')
          // The first toast's timer, ending late, leaves the newer toast standing; the newer one's own timer takes it.
          .resolve(ExpireToast.make({ id: 1 }), DiscoverMessage.ToastExpired({ id: 1 }))
          .expect(Locator.attr('id', 'discover-toast'))
          .toExist()
          .resolve(ExpireToast.make({ id: 2 }), DiscoverMessage.ToastExpired({ id: 2 }))
          .expect(Locator.attr('id', 'discover-toast'))
          .toBeAbsent()
      }),
  )

  it.effect('a plugin that never shows enabled stops saying Enabling… and says what to do', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .click(HtmlLocator.role('button', { name: 'Enable Backlog' }))
        .resolve(Toggle, DiscoverMessage.Toggled({ id: 'backlog', result: changed('backlog'), enable: true, adds: [], undo: false }))
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(ConfirmCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(ConfirmCatalog, DiscoverMessage.CatalogLoaded({ entries: [{ ...backlog, status: 'failed' }, goals, threads] }))
        .expect(HtmlLocator.role('button', { name: 'Enable Backlog' }))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'discover-notice'), Locator.attr('data-tone', 'error')))
        .toHaveText(/Backlog did not enable: it failed to load\. Open Settings › Plugins to see why\./)
        .expect(Locator.attr('id', 'discover-toast'))
        .toBeAbsent()
    }),
  )

  it.effect('shows the refusal a switch answers with, not a success', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .click(HtmlLocator.role('button', { name: 'Enable Backlog' }))
        .resolve(Toggle, DiscoverMessage.FailedWrite({ message: 'backlog needs the key backlog.token: notre plugins configure backlog' }))
        .expect(Locator.inside(Locator.attr('id', 'discover-notice'), Locator.attr('data-tone', 'error')))
        .toExist()
        .expect(Locator.text('backlog needs the key backlog.token'))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Enable Backlog' }))
        .toExist()
    }),
  )

  it.effect('a plugin page reads like a store page: summary, screenshot strip, key features, the long parts folded (owner round 34 item 1)', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .keepPending(LoadShot)
        .click(Locator.attr('id', 'discover-open-backlog'))
        .resolve(discoverUrl.writing, undefined)
        .expect(Locator.attr('data-view', 'detail'))
        .toExist()
        .expect(Locator.attr('data-shot', backlogShot))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'backlog', anatomy }))
        // The card's read is the page's: one read per screenshot, whichever asked first; the phone shot follows it.
        .resolve(LoadShot, thumb)
        .resolve(LoadShot, DiscoverMessage.ShotLoaded({ file: backlogPhone, src: png }))
        .expect(Locator.attr('id', 'discover-summary'))
        .toHaveText('A kanban board shared by people and agents.')
        .expect(Locator.inside(Locator.attr('id', 'discover-shots'), Locator.tag('img')))
        .toHaveCount(2)
        // Key features are their titles, short bullets; the paragraphs behind them are folded.
        .expect(Locator.inside(Locator.attr('id', 'discover-features'), Locator.attr('data-feature', 'review-gate')))
        .toHaveText('A review gate before done')
        .expect(Locator.inside(Locator.attr('id', 'discover-features'), Locator.text('A finished run lands in review.')))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('id', 'discover-technical'), Locator.text('notre backlog')))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'discover-technical'), Locator.text('A finished run lands in review.')))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'discover-use-cases'), Locator.text('Let agents pick up the next ticket', { exact: false })))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'discover-detail'), Locator.attr('open')))
        .toBeAbsent()
        // A screenshot opens the gallery full screen: ← walks back to the desktop shot, and Close shuts it.
        .click(Locator.attr('data-shot-open', backlogPhone))
        .expect(Locator.attr('data-gallery-image', backlogPhone))
        .toExist()
        .click(Locator.attr('aria-label', 'Previous screenshot'))
        .expect(Locator.attr('data-gallery-image', backlogShot))
        .toExist()
        .click(Locator.attr('id', 'image-gallery-close'))
        .expect(Locator.attr('data-gallery-image'))
        .toBeAbsent()
        .click(Locator.attr('id', 'discover-back'))
        .resolve(discoverUrl.writing, undefined)
        .expect(Locator.attr('id', 'discover-plugins'))
        .toExist()
    }),
  )

  it.effect(
    'a plugin with no screenshot shows its glyph on its tint, its category’s when it declares none, never a letter; Back sits on the title row; a screenshot that fails leaves the strip (owner round 38 item 7, r69)',
    () =>
      Effect.gen(function* () {
        const bell = entry('bell-ring', { name: 'Bell ring', icon: 'bell', pitch: 'Rings.' })
        const s = yield* scene()
        s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [...catalog, bell] }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
          .resolve(LoadShot, thumb)
          .expect(Locator.inside(card('goals'), Locator.attr('data-plugin-glyph', 'bot')))
          .toExist()
          .expect(Locator.inside(card('bell-ring'), Locator.attr('data-plugin-glyph', 'bell')))
          .toExist()
          .click(Locator.attr('data-discover-layout', 'list'))
          .resolve(discoverUrl.writing, undefined)
          .expect(Locator.inside(card('goals'), Locator.attr('data-plugin-tile')))
          .toHaveText('')
          .click(Locator.attr('id', 'discover-open-backlog'))
          .resolve(discoverUrl.writing, undefined)
          .expect(Locator.inside(Locator.attr('data-panel-header'), Locator.attr('id', 'discover-back')))
          .toExist()
          .expect(Locator.inside(Locator.inside(Locator.attr('id', 'discover-detail'), Locator.attr('data-plugin-tile')), Locator.attr('data-plugin-glyph')))
          .toExist()
          .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'backlog', anatomy }))
          .resolve(LoadShot, DiscoverMessage.ShotFailed({ file: backlogPhone, message: 'ENOENT: no such file' }))
          .expect(Locator.attr('data-shot', backlogPhone))
          .toBeAbsent()
          .expect(Locator.text('ENOENT', { exact: false }))
          .toBeAbsent()
      }),
  )

  it.effect('a panel opened on a plugin (the Agent toolkit’s owner link) shows that plugin’s page once the catalog loads', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog, select: 'threads' }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .expect(Locator.inside(Locator.attr('id', 'discover-detail'), Locator.attr('data-plugin-glyph')))
        .toExist()
        .expect(Locator.attr('id', 'discover-detail'))
        .toHaveText(/^Threads/)
        .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'threads', anatomy: { ...anatomy, id: 'threads' } }))
        .resolve(LoadImpact, DiscoverMessage.ImpactLoaded({ id: 'threads', impact: { id: 'threads', core: true, turnsOff: [], degrades: [], ui: [] } }))
    }),
  )

  it.effect('a category or Core on a plugin page shows the grid filtered by it', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .click(Locator.attr('id', 'discover-open-threads'))
        .resolve(discoverUrl.writing, undefined)
        .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'threads', anatomy: { ...anatomy, id: 'threads' } }))
        .resolve(LoadImpact, DiscoverMessage.ImpactLoaded({ id: 'threads', impact: { id: 'threads', core: true, turnsOff: [], degrades: [], ui: [] } }))
        .click(Locator.attr('data-facet', 'core'))
        .expect(card('goals'))
        .toBeAbsent()
        .expect(card('threads'))
        .toExist()
        .resolve(discoverUrl.writing, undefined)
        .expect(Locator.attr('data-filter-option', 'core'))
        .toBeChecked(true)
        // The plugin's page closed on the way back to the grid.
        .expect(Locator.attr('data-view', 'detail'))
        .toBeAbsent()
    }),
  )

  it.effect('an enabled plugin page says what turning it off takes with it', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .click(Locator.attr('id', 'discover-open-goals'))
        .resolve(discoverUrl.writing, undefined)
        .expectHas(LoadImpact)
        .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'goals', anatomy: { ...anatomy, id: 'goals', ui: [], cli: [] } }))
        .resolve(
          LoadImpact,
          DiscoverMessage.ImpactLoaded({ id: 'goals', impact: { id: 'goals', core: false, turnsOff: ['plans'], degrades: ['backlog'], ui: [] } }),
        )
        .expect(Locator.attr('id', 'discover-impact'))
        .toHaveText('Disabling it also disables plans. backlog loses a feature.')
    }),
  )

  it.effect('two panels keep their own search and their own open plugin', () =>
    Effect.gen(function* () {
      const first = yield* scene()
      const second = yield* scene()
      for (const panel of [first, second])
        panel
          .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
          .resolve(LoadShot, thumb)
      first.type(Locator.attr('id', 'discover-search'), 'kanban').resolve(discoverUrl.writing, undefined)
      second
        .click(Locator.attr('id', 'discover-open-goals'))
        .resolve(discoverUrl.writing, undefined)
        .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'goals', anatomy: { ...anatomy, id: 'goals' } }))
        .resolve(LoadImpact, DiscoverMessage.ImpactLoaded({ id: 'goals', impact: { id: 'goals', core: false, turnsOff: [], degrades: [], ui: [] } }))
      first.expect(card('goals')).toBeAbsent()
      first.expect(Locator.attr('data-view', 'detail')).toBeAbsent()
      second.expect(Locator.inside(Locator.attr('id', 'discover-detail'), Locator.text('Keep a goal in view while you work.'))).toExist()
      assert.notStrictEqual(first, second)
    }),
  )

  it.effect('a plugin page says its steps are being read, then shows the steps onboarding.status answers', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadShot, thumb)
        .click(Locator.attr('id', 'discover-open-goals'))
        .resolve(discoverUrl.writing, undefined)
        .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'goals', anatomy: { ...anatomy, id: 'goals' } }))
        .resolve(LoadImpact, DiscoverMessage.ImpactLoaded({ id: 'goals', impact: { id: 'goals', core: false, turnsOff: [], degrades: [], ui: [] } }))
        .expect(Locator.attr('id', 'discover-steps'))
        .toHaveText('Reading setup steps…')
        .resolve(
          LoadSteps,
          DiscoverMessage.LoadedSteps({
            steps: [
              {
                plugin: 'goals',
                id: 'key',
                title: 'Store a model key',
                status: 'todo',
                optional: false,
                unattended: 'leave',
                hint: 'notre setup stores it',
                command: 'notre setup',
                action: null,
              },
            ],
          }),
        )
        .expect(Locator.inside(Locator.attr('id', 'discover-steps'), Locator.attr('data-step', 'key')))
        .toExist()
        .expect(Locator.text('Store a model key'))
        .toExist()
    }),
  )

  // Owner round 36, item 4: relay turned on still said 'relay.url is not set' with nowhere to go.
  it.effect('turning on a plugin that needs setup opens its page on Setup, and Set up… runs Settings on the setting', () =>
    Effect.gen(function* () {
      const relay = entry('relay', { status: 'disabled', onboarding: 1 })
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [relay, goals] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .click(HtmlLocator.role('button', { name: 'Enable Relay' }))
        .resolve(Toggle, DiscoverMessage.Toggled({ id: 'relay', result: changed('relay'), enable: true, adds: [], undo: false }))
        .resolve(discoverUrl.writing, undefined)
        .expect(Locator.attr('id', 'discover-detail'))
        .toExist()
        .resolve(LoadAnatomy, DiscoverMessage.AnatomyLoaded({ id: 'relay', anatomy: { ...anatomy, id: 'relay' } }))
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [{ ...relay, status: 'enabled' }, goals] }))
        .resolve(
          LoadSteps,
          DiscoverMessage.LoadedSteps({
            steps: [
              {
                plugin: 'relay',
                id: 'relay-url',
                title: 'Choose the relay to dial',
                status: 'todo',
                optional: false,
                unattended: 'leave',
                hint: 'relay.url is the wss:// address of the relay',
                command: 'notre config set relay.url wss://<relay host>',
                action: { operation: 'config.set', input: { key: 'relay.url', value: '{{url}}' }, label: 'Use this relay', prompts: [] },
              },
            ],
          }),
        )
        .expect(Locator.text('Choose the relay to dial'))
        .toExist()
        .keepPending(ExpireToast)
        .click(HtmlLocator.role('button', { name: 'Set up relay.url…' }))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'relay.url' } }))
        .resolve(LoadImpact, DiscoverMessage.ImpactLoaded({ id: 'relay', impact: { id: 'relay', core: false, turnsOff: [], degrades: [], ui: [] } }))
        .resolve(ExpireToast.make({ id: 1 }), DiscoverMessage.ToastExpired({ id: 1 }))
    }),
  )

  it.effect('a failed catalog read says what to do and retries', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogFailed({ message: 'plugins.catalog is not served' }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .expect(Locator.attr('id', 'discover-error'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectHas(LoadCatalog)
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadShot, thumb)
        .expect(card('goals'))
        .toExist()
    }),
  )

  it.effect('a plugin from the public catalog shows its signature verdict and installs from its source, asking for what it needs', () =>
    Effect.gen(function* () {
      const linear = entry('linear-sync', {
        name: 'Linear sync',
        kind: 'index',
        status: 'available',
        source: 'npm:notrecode-linear-sync@1.2.0',
        install: 'npm:notrecode-linear-sync@1.2.0',
        integrity: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
        signature: 'verified',
        signer: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
        pitch: 'Your Linear issues, in the backlog.',
      })
      const forged = entry('forged', { name: 'Forged', kind: 'index', status: 'available', install: 'npm:forged@2.0.0', signature: 'mismatch' })
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [...catalog, linear, forged] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(card('linear-sync'), Locator.attr('data-signature', 'verified')))
        .toHaveText('Verified')
        .expect(Locator.inside(card('forged'), Locator.attr('data-signature', 'mismatch')))
        .toHaveText('Signature mismatch')
        // A built-in ships with this installation: no verdict to show.
        .expect(Locator.inside(card('goals'), Locator.attr('data-signature', 'verified')))
        .toBeAbsent()
        .click(Locator.attr('data-filter-option', 'available'))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('goals'))
        .toBeAbsent()
        .expect(card('linear-sync'))
        .toExist()
        // A mismatch never blocks: its Install is there like any other.
        .expect(HtmlLocator.role('button', { name: 'Install Forged' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Install Linear sync' }))
        .expectHas(InstallFromIndex)
        .resolve(
          InstallFromIndex,
          DiscoverMessage.AskedGrant({
            id: 'linear-sync',
            source: 'npm:notrecode-linear-sync@1.2.0',
            path: null,
            missing: ['net'],
            integrity: 'sha256-1111111111111111111111111111111111111111111111111111111111111111',
          }),
        )
        .expect(Locator.attr('id', 'discover-grant'))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'discover-grant'), Locator.text('net')))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Allow and install' }))
        .expectHas(InstallFromIndex)
        .resolve(InstallFromIndex, DiscoverMessage.Toggled({ id: 'linear-sync', result: changed('linear-sync'), enable: true, adds: [], undo: false }))
        .expect(Locator.attr('id', 'discover-grant'))
        .toBeAbsent()
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [...catalog, { ...linear, kind: 'installed', status: 'enabled', install: null }] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .expect(Locator.attr('id', 'discover-toast'))
        .toHaveText('Linear sync installed')
        .resolve(ExpireToast, DiscoverMessage.ToastExpired({ id: 1 }))
    }),
  )

  it.effect('with two catalogs a card names its catalog, and the Catalogs group removes and adds a source', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      const source = (name: string, releases: number) => ({
        name,
        url: `https://${name}.test/notrecode.catalog.json`,
        state: 'fresh' as const,
        fetchedAt: 1,
        releases,
        new: 0,
        shadowed: [],
        detail: null,
      })
      const jira = entry('jira-sync', { kind: 'index', status: 'available', install: 'npm:jira-sync@1.0.0', signature: 'unsigned', listedBy: 'team' })
      const linear = entry('linear-sync', {
        kind: 'index',
        status: 'available',
        install: 'npm:linear-sync@1.0.0',
        signature: 'unsigned',
        listedBy: 'notrecode',
      })
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [...catalog, jira, linear], sources: [source('notrecode', 1), source('team', 1)] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(card('jira-sync'), Locator.attr('data-plugin-catalog', 'team')))
        .toHaveText('team')
        .expect(Locator.inside(Locator.attr('id', 'discover-catalogs'), Locator.attr('data-catalog-source', 'notrecode')))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Remove catalog team' }))
        .expectHas(WriteSource.make({ remove: 'team' }))
        .resolve(WriteSource, DiscoverMessage.SourcesWritten())
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: [...catalog, linear], sources: [source('notrecode', 1)] }))
        // One catalog left: nothing to tell apart, so cards stop naming it.
        .expect(Locator.inside(card('linear-sync'), Locator.attr('data-plugin-catalog', 'notrecode')))
        .toBeAbsent()
        .type(Locator.attr('id', 'discover-catalog-url'), 'github:someone/plugins')
        .click(HtmlLocator.role('button', { name: 'Add' }))
        .expectHas(CheckSource.make({ url: 'github:someone/plugins' }))
        .resolve(
          CheckSource,
          DiscoverMessage.SourceChecked({
            url: 'github:someone/plugins',
            check: {
              source: source('someone/plugins', 1),
              adds: [],
              shadowed: [{ id: 'linear-sync', name: 'Linear sync' }],
            },
          }),
        )
        .click(HtmlLocator.role('button', { name: 'Add registry' }))
        .expectHas(WriteSource.make({ add: 'github:someone/plugins' }))
        .resolve(WriteSource, DiscoverMessage.SourceFailed({ message: 'github:someone/plugins is already a catalog source' }))
        .expect(Locator.inside(Locator.attr('id', 'discover-catalogs'), HtmlLocator.role('alert')))
        .toHaveText('github:someone/plugins is already a catalog source')
    }),
  )

  it.effect('adding a registry previews what it lists before it is saved, then saves it or lets it go', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      const url = 'https://team.test/notrecode.catalog.json'
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog, sources: [] }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .type(Locator.attr('id', 'discover-catalog-url'), url)
        .click(HtmlLocator.role('button', { name: 'Add' }))
        .expectHas(CheckSource.make({ url }))
        .resolve(
          CheckSource,
          DiscoverMessage.SourceChecked({
            url,
            check: {
              source: { name: 'team.test', url, state: 'fresh', fetchedAt: 1, releases: 2, new: 0, shadowed: [], detail: null },
              adds: [
                { id: 'jira-sync', name: 'Jira sync' },
                { id: 'sentry-triage', name: 'Sentry triage' },
              ],
              shadowed: [{ id: 'linear-sync', name: 'Linear sync' }],
            },
          }),
        )
        .expect(Locator.attr('id', 'discover-source-check'))
        .toHaveText(/team\.test: 2 plugins · 2 new · 1 already listed/u)
        .click(HtmlLocator.role('button', { name: 'Add registry' }))
        .expectHas(WriteSource.make({ add: url }))
        .resolve(WriteSource, DiscoverMessage.SourcesWritten())
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog, sources: [] }))
        // A registry that answered nothing is still addable on purpose, and says why before it is.
        .type(Locator.attr('id', 'discover-catalog-url'), 'https://mirror.test/notrecode.catalog.json')
        .click(HtmlLocator.role('button', { name: 'Add' }))
        .resolve(
          CheckSource,
          DiscoverMessage.SourceChecked({
            url: 'https://mirror.test/notrecode.catalog.json',
            check: {
              source: {
                name: 'mirror.test',
                url: 'https://mirror.test/notrecode.catalog.json',
                state: 'unreachable',
                fetchedAt: null,
                releases: 0,
                new: 0,
                shadowed: [],
                detail: 'https://mirror.test/notrecode.catalog.json did not answer. Check the address, then try again.',
              },
              adds: [],
              shadowed: [],
            },
          }),
        )
        .expect(Locator.attr('id', 'discover-source-check'))
        .toHaveText(/did not answer/u)
        .click(HtmlLocator.role('button', { name: 'Cancel' }))
        .expect(Locator.attr('id', 'discover-source-check'))
        .toBeAbsent()
    }),
  )

  it.effect('an index that did not answer says so above the grid and fetches again on Refresh', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(
        LoadCatalog,
        DiscoverMessage.CatalogLoaded({
          entries: catalog,
          sources: [
            {
              name: 'notrecode',
              url: 'https://example.test/notrecode.catalog.json',
              state: 'stale',
              fetchedAt: 1,
              releases: 4,
              new: 0,
              shadowed: [],
              detail: 'https://example.test/notrecode.catalog.json did not answer.',
            },
          ],
        }),
      )
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.attr('id', 'discover-index'))
        .toExist()
        .expect(Locator.inside(Locator.attr('id', 'discover-index'), Locator.text('https://example.test/notrecode.catalog.json did not answer.')))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Refresh' }))
        .expectHas(LoadCatalog)
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .expect(Locator.attr('id', 'discover-index'))
        .toBeAbsent()
    }),
  )

  it.effect('a catalog that never answered is one quiet line to retry later, never the address or a config key', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(
        LoadCatalog,
        DiscoverMessage.CatalogLoaded({
          entries: catalog,
          sources: [
            {
              name: 'notrecode',
              url: 'https://example.test/notrecode.catalog.json',
              state: 'unreachable',
              fetchedAt: null,
              releases: 0,
              new: 0,
              shadowed: [],
              detail: 'https://example.test/notrecode.catalog.json did not answer. Check the address with `notre plugins catalog sources`.',
            },
          ],
        }),
      )
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(Locator.attr('id', 'discover-index'), Locator.text('notrecode could not load. Try again later.')))
        .toExist()
        .expect(Locator.text('https://example.test/notrecode.catalog.json did not answer.', { exact: false }))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Retry' }))
        .toExist()
    }),
  )
  it.effect('a card leads with its first desktop screenshot, read as the grid draws; one without a screenshot shows its name', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .expectExact(LoadShot.make({ id: 'backlog', file: backlogShot }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(card('backlog'), Locator.attr('data-thumb', backlogShot)))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-thumb', backlogShot), Locator.tag('img')))
        .toExist()
        // No screenshot: Obsidian's card, the plugin's glyph square beside its name, no empty picture frame.
        .expect(Locator.inside(card('goals'), Locator.attr('data-compact')))
        .toExist()
        .expect(Locator.inside(card('goals'), Locator.attr('data-plugin-glyph', 'bot')))
        .toExist()
        .expect(Locator.inside(card('goals'), Locator.attr('data-thumb')))
        .toBeAbsent()
    }),
  )

  it.effect('card size: Small, Medium or Large, kept in the panel’s own URL state, two panels keep their own (owner r69)', () =>
    Effect.gen(function* () {
      assert.strictEqual(discoverUrl.nameOf({ instance: 'p3', name: 'size' }), 'p.discover.p3.size')
      assert.deepStrictEqual(discoverUrl.decode({ instance: 'p4', search: '?p.discover.p3.size=large' }), discoverUrl.defaults)
      assert.deepStrictEqual(discoverUrl.decode({ instance: 'p3', search: '?p.discover.p3.size=large' }), { ...discoverUrl.defaults, size: 'large' })
      const first = yield* scene()
      const second = yield* scene()
      for (const s of [first, second])
        s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
          .resolve(LoadShot, thumb)
          .expect(Locator.attr('data-size', 'medium'))
          .toExist()
      first
        .click(Locator.attr('data-discover-size', 'large'))
        .expectHas(discoverUrl.writing.make({ texts: { size: 'large' }, mode: 'replace' }))
        .resolve(discoverUrl.writing, undefined)
        .expect(Locator.attr('data-size', 'large'))
        .toExist()
      second.expect(Locator.attr('data-size', 'medium')).toExist().expect(Locator.attr('data-size', 'large')).toBeAbsent()
      // A link that names a size opens on it.
      const linked = yield* HtmlScene.make(DiscoverNoDeps, {})
      linked
        .resolve(discoverUrl.reading, { ...discoverUrl.defaults, size: 'small' })
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .expect(Locator.attr('data-size', 'small'))
        .toExist()
        // Small is VS Code's Marketplace tile: the glyph beside the name, no screenshot drawn, and none read (the scene
        // ends with no LoadShot left unsettled).
        .expect(Locator.inside(card('backlog'), Locator.attr('data-thumb')))
        .toBeAbsent()
        .expect(Locator.inside(card('backlog'), Locator.attr('data-plugin-glyph')))
        .toExist()
    }),
  )

  it.effect('the filter column counts every box under the filters beside it, and two boxes in one facet widen (owner r75)', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        // One box per state, source and badge the catalog holds; two plugins are on and one is off.
        .expect(Locator.inside(Locator.attr('data-filter-group', 'states'), Locator.text('Enabled')))
        .toExist()
        .expect(Locator.attr('data-filter-option', 'on'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-filter-group', 'sources'), Locator.text('Built in')))
        .toExist()
        .expect(Locator.attr('data-filter-option', 'collaboration'))
        .toExist()
        .expect(Locator.attr('data-filter-option', 'agents'))
        .toExist()
        // Disabled leaves backlog alone, and the categories keep their own counts beside it.
        .click(Locator.attr('data-filter-option', 'off'))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('backlog'))
        .toExist()
        .expect(card('goals'))
        .toBeAbsent()
        // Two boxes in one facet widen: backlog (off), goals (on) and threads (on) are all back.
        .click(Locator.attr('data-filter-option', 'on'))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('backlog'))
        .toExist()
        .expect(card('goals'))
        .toExist()
        .expect(card('threads'))
        .toExist()
        // Both boxes stay checked, and the write is this panel's own state (the address bar proves it in the browser test).
        .expect(Locator.attr('data-filter-option', 'off'))
        .toBeChecked(true)
        .expect(Locator.attr('data-filter-option', 'on'))
        .toBeChecked(true)
    }),
  )

  it.effect('Core and every badge a card wears filter the grid from the column (owner round 34 item 3)', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(Locator.attr('data-filter-group', 'badges'), Locator.text('Core')))
        .toExist()
        .click(Locator.attr('data-filter-option', 'core'))
        .resolve(discoverUrl.writing, undefined)
        .expect(card('threads'))
        .toExist()
        .expect(card('goals'))
        .toBeAbsent()
    }),
  )
  it.effect('a list row leads with the card’s screenshot, small; groups split the plugins by state or category (owner round 34 item 4, r69)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DiscoverNoDeps, {})
      s.resolve(discoverUrl.reading, { ...discoverUrl.defaults, layout: 'list' })
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        // A list opened from a link reads the same screenshot the grid would.
        .expectExact(LoadShot.make({ id: 'backlog', file: backlogShot }))
        .resolve(LoadShot, thumb)
        .expect(Locator.attr('data-layout', 'list'))
        .toExist()
        .expect(Locator.inside(Locator.inside(card('backlog'), Locator.attr('data-thumb', backlogShot)), Locator.tag('img')))
        .toExist()
        // No screenshot: the glyph tile, never the name in a grey box.
        .expect(Locator.inside(card('goals'), Locator.attr('data-plugin-glyph')))
        .toExist()
        .expect(Locator.inside(card('goals'), Locator.attr('data-plugin-tile')))
        .toHaveText('')
      // Grouped, as a link names it: by state, then by category.
      const byState = yield* HtmlScene.make(DiscoverNoDeps, {})
      byState
        .resolve(discoverUrl.reading, { ...discoverUrl.defaults, layout: 'list', group: 'state' })
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(Locator.attr('data-group', 'on'), card('goals')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-group', 'off'), card('backlog')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-group', 'on'), Locator.tag('h3')))
        .toHaveText('Enabled2')
      const byCategory = yield* HtmlScene.make(DiscoverNoDeps, {})
      byCategory
        .resolve(discoverUrl.reading, { ...discoverUrl.defaults, group: 'category' })
        .resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
        .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
        .resolve(LoadShot, thumb)
        .expect(Locator.inside(Locator.attr('data-group', 'collaboration'), card('threads')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-group', 'agents'), card('goals')))
        .toExist()
    }),
  )

  it.effect(
    'Display options sit inline in the toolbar (view, card size, grouping) and fold into the Display button at narrow widths; Escape closes the folded menu',
    () =>
      Effect.gen(function* () {
        const s = yield* scene()
        s.resolve(LoadCatalog, DiscoverMessage.CatalogLoaded({ entries: catalog }))
          .resolve(LoadSteps, DiscoverMessage.LoadedSteps({ steps: [] }))
          .resolve(LoadShot, thumb)
          // Inline, the controls are in the toolbar with the Display button closed; Escape closes the narrow popover's state.
          .expect(Locator.inside(Locator.attr('id', 'discover-display'), Locator.attr('data-discover-layout', 'list')))
          .toExist()
          .expect(Locator.inside(Locator.attr('id', 'discover-display'), Locator.attr('data-discover-size', 'medium')))
          .toExist()
          .expect(Locator.attr('id', 'discover-display'))
          .toHaveAttribute('data-open', 'false')
          .expect(Locator.attr('id', 'discover-display-toggle'))
          .toHaveAttribute('aria-expanded', 'false')
          .click(Locator.attr('id', 'discover-display-toggle'))
          .expect(Locator.attr('id', 'discover-display'))
          .toHaveAttribute('data-open', 'true')
          .keydown(Locator.attr('id', 'discover-display-toggle'), 'Escape')
          .expect(Locator.attr('id', 'discover-display'))
          .toHaveAttribute('data-open', 'false')
          // The column's boxes, for a phone: a sheet behind the toolbar's Filters button, closed again by Show.
          .expect(Locator.attr('id', 'discover-filters'))
          .toExist()
          .click(Locator.attr('id', 'discover-filters-toggle'))
          .expect(Locator.attr('data-part', 'discover-sheet'))
          .toExist()
          .expect(Locator.inside(Locator.attr('id', 'discover-filters-sheet'), Locator.attr('data-filter-option', 'agents')))
          .toExist()
          .click(Locator.attr('data-part', 'discover-sheet-apply'))
          .expect(Locator.attr('data-part', 'discover-sheet'))
          .toBeAbsent()
      }),
  )
})
