// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { WebMcpBridge } from '@notrecode/webmcp/bridge'
import { pagePanels } from '@notrecode/web-plugin/page-panels'
import { Effect } from 'effect'
import { emptyLayout, Layouts } from '@notrecode/docklayout/tree'
import { pageRegistry as registry } from '../src/web/shell/page-registry.ts'
import { PanelActions } from '../src/web/shell/panel-actions.ts'
import { PanelPlacesStore } from '../src/web/shell/panel-places.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { loadShellActions } from '../src/web/views/palette.ts'
import { PaletteRows } from '../src/web/views/palette-rows.ts'
import { shellPageActions } from '../src/web/page-actions.ts'
import { type PaletteQuery, shellActions } from '../src/web/shell-actions.ts'
import { ThreadPanelMessage, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { bootModel } from './fixtures/shell-root.ts'

const everything: PaletteQuery = {
  query: '',
  threadId: 't1',
  followedThreadId: 't1',
  runId: 'run-1',
  busy: true,
  runFailed: true,
  pendingApproval: { runId: 'run-1', approval: 'a1' },
  composerOpen: true,
  canSend: true,
  canAttach: true,
  enabledPlugins: [],
  pluginsLoaded: false,
}

/** The shell with one thread tab focused, its message box holding `draft`. */
const withThread = (draft: string) => {
  const shell = bootModel()
  const panel = ThreadPanelPart.init().model
  return { ...shell, currentPanel: 'p1', threads: { p1: { ...panel, threadView: { ...panel.threadView, threadId: 't1', draft } } } }
}

const tools = (model: () => ReturnType<typeof withThread>) => {
  const dispatched: Array<unknown> = []
  const page = { dispatch: (messages: ReadonlyArray<unknown>) => Effect.sync(() => void dispatched.push(...messages)), state: () => ({}) }
  const list = shellPageActions(ShellMessage, model).map(action => WebMcpBridge.pageTool({ action, page }))
  return { list, dispatched, byName: (name: string) => list.find(tool => tool.name === name) }
}

describe('shell actions: one list for the palette and WebMCP', () => {
  it('lists panel kinds registered after the palette loads, without loading their bodies, and removes them when unregistered', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.tasks',
      title: 'Tasks',
      plugin: 'test',
      body: () => Promise.reject(new Error('Listing a panel must not load its body')),
    })
    try {
      const rows = PaletteRows.rows({ query: 'tasks', context: everything, actions })
      const row = rows.find(row => row.label === 'Open Tasks')
      assert.deepStrictEqual(row?.action, { _tag: 'Page', name: 'panel.open', input: { kind: 'test.tasks' } })
      const opener = actions.find(action => action.name === 'panel.open')
      assert.deepStrictEqual(opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks' }, correlationId: '' }), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.tasks', params: {} } }),
      ])
      remove()
      assert.notInclude(
        PaletteRows.rows({ query: 'tasks', context: everything, actions }).map(row => row.label),
        'Open Tasks',
      )
      const refused = opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks' }, correlationId: '' })
      assert.isString(refused)
    } finally {
      remove()
    }
  })

  it('lists each declared panel action as a row of its view, which runs the action’s page command as its button does', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.tasks',
      title: 'Tasks',
      plugin: 'test',
      actions: [
        { id: 'new', title: 'New task', command: 'page.palette.tool', input: { operation: 'tasks.add' }, primary: true },
        { id: 'archive', title: 'Show archived', command: 'page.panel.open', input: { kind: 'test.tasks' } },
      ],
    })
    try {
      // Rows for a query only, so a view's actions never crowd the resting list.
      assert.notInclude(
        PaletteRows.rows({ query: '', context: everything, actions }).map(row => row.label),
        'Tasks: New task',
      )
      const rows = PaletteRows.rows({ query: 'tasks', context: everything, actions })
      assert.deepStrictEqual(
        rows.filter(row => row.label.startsWith('Tasks: ')).map(row => [row.label, row.action]),
        [
          ['Tasks: New task', { _tag: 'Page', name: 'panel.action', input: { kind: 'test.tasks', action: 'new' } }],
          ['Tasks: Show archived', { _tag: 'Page', name: 'panel.action', input: { kind: 'test.tasks', action: 'archive' } }],
        ],
      )
      const runner = actions.find(action => action.name === 'panel.action')
      assert.deepStrictEqual(runner?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks', action: 'new' }, correlationId: '' }), [
        ShellMessage.PressedCommand({ command: { id: 'page.palette.tool', input: { operation: 'tasks.add' } } }),
      ])
      assert.isString(runner?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks', action: 'gone' }, correlationId: '' }))
    } finally {
      remove()
    }
  })

  it('an action opening a view no plugin registers is dimmed in the frame with the way to turn it on, and not offered in the palette', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const removeUsage = registry.registerKind({
      id: 'test.usage',
      title: 'Spend',
      plugin: 'test',
      actions: [{ id: 'traces', title: 'Show spans', command: 'page.panel.open', input: { kind: 'test.spans' }, primary: true }],
    })
    const layout = Layouts.openPanel(emptyLayout, { kind: 'test.usage', params: {} })
    const panel = Object.values(layout.panels)[0]
    if (panel === undefined) throw new Error('the layout opened the panel')
    const frame = () => PanelActions.of({ registry, panel, threadId: '', run: command => command })
    const rowLabels = () => PaletteRows.rows({ query: 'spend', context: everything, actions }).map(row => row.label)
    try {
      assert.strictEqual(frame()[0]?.disabled, 'Show spans: turn on the plugin that adds it in Settings › Plugins')
      assert.notInclude(rowLabels(), 'Spend: Show spans')
      const removeSpans = registry.registerKind({ id: 'test.spans', title: 'Spans', plugin: 'test' })
      try {
        assert.isUndefined(frame()[0]?.disabled)
        assert.include(rowLabels(), 'Spend: Show spans')
      } finally {
        removeSpans()
      }
    } finally {
      removeUsage()
    }
  })

  it('offers a view that follows a thread while that thread is off screen (a phone showing its thread list), not once no thread was focused', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.follows', title: 'Follower', plugin: 'test', params: ['threadId'] })
    const labels = (context: Pick<PaletteQuery, 'threadId' | 'followedThreadId'>) =>
      PaletteRows.rows({ query: 'follower', context: { ...everything, ...context }, actions }).map(row => row.label)
    try {
      assert.include(labels({ threadId: '', followedThreadId: 't1' }), 'Open Follower')
      assert.notInclude(labels({ threadId: '', followedThreadId: '' }), 'Open Follower')
    } finally {
      remove()
    }
  })

  it('a kind that needs a param is never offered bare: no palette row, no launcher view, and a bare open names the param', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.plugin', title: 'Plugin', plugin: 'test', params: ['plugin'], needs: ['plugin'] })
    try {
      assert.notInclude(
        PaletteRows.rows({ query: 'plugin', context: everything, actions }).map(row => row.label),
        'Open Plugin',
      )
      const opener = actions.find(action => action.name === 'panel.open')
      const bare = opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.plugin' }, correlationId: '' })
      assert.isString(bare)
      assert.match(String(bare), /params\.plugin/u)
      assert.deepStrictEqual(
        opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.plugin', params: { plugin: 'usage' } }, correlationId: '' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.plugin', params: { plugin: 'usage' } } })],
      )
      const views = await pagePanels.views()
      assert.isUndefined(
        views.find(view => view.kind === 'test.plugin'),
        'the launcher leaves a view needing a named value out',
      )
    } finally {
      remove()
    }
  })

  // Files is keyed by the path it shows (`instanceKey`), so VS Code's ⌘P — a Go to file open naming no path — would add a
  // second Files tab beside the one open. A keyless open of a keyed kind reuses the instance open for that thread, and
  // hands it the opener's params (its own kept: the panel keeps the file it shows); none open, it opens one.
  it('a keyless open of a kind keyed by one param reuses the instance open for that thread', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.files',
      title: 'Files',
      plugin: 'test',
      multiple: true,
      params: ['threadId', 'path'],
      instanceKey: 'path',
    })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const shell = withThread('')
      const layout = Layouts.openPanel(shell.panels.layout, { kind: 'test.files', params: { threadId: 't1', path: 'src/a.ts' } })
      const model = { ...shell, panels: { ...shell.panels, layout } }
      const goToFile = (from: ReturnType<typeof withThread>) =>
        opener?.run({ m: ShellMessage, model: from, input: { kind: 'test.files', params: { threadId: 't1' } }, correlationId: '' })
      assert.deepStrictEqual(goToFile(model), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.files', params: { threadId: 't1', path: 'src/a.ts' } } }),
      ])
      assert.deepStrictEqual(goToFile(shell), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.files', params: { threadId: 't1' } } }),
      ])
    } finally {
      remove()
    }
  })

  // The VCS graph's rail tab opens with no thread and follows the focused one. Its thread header icon and the Changes
  // card open it on the focused thread: they showed a second VCS graph beside the rail's (owner, 2026-12-13).
  it('an open on the focused thread shows the panel that follows focus instead of adding one beside it', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.graph',
      title: 'Graph',
      plugin: 'test',
      multiple: true,
      rail: true,
      threadLauncher: true,
    })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const shell = withThread('')
      const layout = Layouts.openPanel(shell.panels.layout, { kind: 'test.graph', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } })
      const rail = Object.values(layout.panels).find(panel => panel.kind === 'test.graph')?.id ?? ''
      const railed = { ...shell, panels: { ...shell.panels, layout } }
      const open = (model: ReturnType<typeof withThread>, params: Record<string, string>) =>
        opener?.run({ m: ShellMessage, model, input: { kind: 'test.graph', params }, correlationId: '' })
      assert.deepStrictEqual(
        open(railed, { threadId: 't1' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: {}, panel: rail } })],
        'the rail tab is shown and keeps following: it is not pinned to the thread',
      )
      assert.deepStrictEqual(
        open(railed, { threadId: 't1', revision: 'abc' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { revision: 'abc' }, panel: rail } })],
        'it takes what else the opener names',
      )
      // The Changes card's places chevron: a pick reuses only a panel already there, so the rail tab stays in the rail.
      const pick = (to: 'main' | 'left') =>
        opener?.run({ m: ShellMessage, model: railed, input: { kind: 'test.graph', params: { threadId: 't1' }, to }, correlationId: '' })
      const main = Layouts.mainGroups(layout)[0] ?? ''
      assert.deepStrictEqual(
        pick('main'),
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { threadId: 't1' }, to: { _tag: 'Center', group: main }, move: true },
          }),
        ],
        'Main area opens one there and leaves the rail tab where it is',
      )
      assert.deepStrictEqual(
        pick('left'),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: {}, panel: rail } })],
        'Left sidebar is where the rail tab sits: it is shown',
      )
      PanelPlacesStore.forget('test.graph')
      assert.deepStrictEqual(
        open(railed, { threadId: 't2' }),
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { threadId: 't2' }, to: { _tag: 'Dock', side: 'left', index: 0 } },
          }),
        ],
        'another thread than the focused one gets its own, where the kind sits',
      )
      const pinned = Layouts.openPanel(layout, { kind: 'test.graph', params: { threadId: 't1' } })
      const pinnedId = Object.values(pinned.panels).find(panel => panel.kind === 'test.graph' && panel.params['threadId'] === 't1')?.id ?? ''
      assert.deepStrictEqual(
        open({ ...shell, panels: { ...shell.panels, layout: pinned } }, { threadId: 't1' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { threadId: 't1' }, panel: pinnedId } })],
        'one pinned to the thread (a pick of Main area) wins, and a second click shows it instead of a third',
      )
    } finally {
      remove()
    }
  })

  it('opens a view that declares the main area there, moving its tab out of a side area’s rail', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.dashboard', title: 'Dashboard', plugin: 'test', multiple: false, rail: true, opensIn: 'main' })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const open = (model: ReturnType<typeof withThread>) => opener?.run({ m: ShellMessage, model, input: { kind: 'test.dashboard' }, correlationId: '' })
      const shell = withThread('')
      const layout = shell.panels.layout
      const left = Layouts.docksOf(layout).left.group ?? ''
      const main = Layouts.mainGroups(layout)[0] ?? ''
      const railPanels: readonly [string, ...string[]] = [...layout.groups[left]!.panels, 'p9']
      const railed = {
        ...shell,
        panels: {
          ...shell.panels,
          layout: {
            ...layout,
            groups: { ...layout.groups, [left]: { ...layout.groups[left]!, panels: railPanels } },
            panels: { ...layout.panels, p9: { id: 'p9', kind: 'test.dashboard', params: {} } },
          },
        },
      }
      assert.deepStrictEqual(
        open(railed),
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.dashboard', params: {}, to: { _tag: 'Center', group: main }, move: true },
          }),
        ],
        'the open tab in the sidebar moves to the main area instead of being shown 240 px wide',
      )
      assert.deepStrictEqual(
        open(shell),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.dashboard', params: {}, to: { _tag: 'Center', group: main } } })],
        'with no tab open it opens in the main area, even when a side area has the focus',
      )
    } finally {
      remove()
    }
  })

  it('lists one opener per built-in: Processes once while its plugin owns the kind, Settings with its tab row', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const labels = (query: string) => PaletteRows.rows({ query, context: everything, actions }).map(row => row.label)
    // The generic opener lists the kind once the processes plugin registers it; no curated row duplicates it.
    const remove = registry.registerKind({ id: 'processes', title: 'Processes', plugin: 'processes', multiple: false })
    try {
      assert.deepStrictEqual(
        labels('processes').filter(label => label === 'Open Processes'),
        ['Open Processes'],
      )
      // The generic opener stays a declared, callable action: only its duplicate row goes.
      assert.isDefined(
        actions.find(action => action.name === 'panel.open'),
        'page.panel.open stays callable',
      )
    } finally {
      remove()
    }
    // Plugin disabled: its kind is gone, and so is its row.
    assert.deepStrictEqual(labels('processes'), [])
    const settings = labels('settings')
    assert.deepStrictEqual(
      settings.filter(label => label.toLowerCase() === 'open settings'),
      ['Open settings'],
    )
    assert.include(settings, 'Open settings as a tab')
  })

  it('every shell action is a palette row, or says why the palette leaves it out', () => {
    const listed = new Set([
      ...['', 'theme', 'profile', 'tab', 'attach'].flatMap(query =>
        shellActions.filter(action => action.palette({ ...everything, query }).length > 0).map(action => action.name),
      ),
      // The new-thread page's own rows (where it works) show only there.
      ...shellActions.filter(action => action.palette({ ...everything, threadId: '', busy: false, runId: '' }).length > 0).map(action => action.name),
      // A replaying thread's own rows (step, back to live) show only while it replays.
      ...shellActions.filter(action => action.palette({ ...everything, replaying: true, query: 'replay' }).length > 0).map(action => action.name),
    ])
    const names = shellActions.map(action => action.name)
    assert.deepStrictEqual(new Set(names).size, names.length, 'names are unique')
    for (const action of shellActions)
      assert.isTrue(
        listed.has(action.name) !== (action.paletteless !== undefined),
        `${action.name}: list it in the palette or say why not in its \`paletteless\``,
      )
  })

  it('offers local actions but keeps approvals and downstream writes in the human UI', () => {
    const { list } = tools(() => withThread(''))
    const names = list.map(tool => tool.name)
    assert.includeMembers(names, ['page.composer.type', 'page.layout.open', 'page.thread.open'])
    for (const name of ['approval.approve', 'approval.reject', 'composer.send', 'run.interrupt', 'theme.choose']) {
      assert.notInclude(names, `page.${name}`)
      assert.isDefined(
        shellActions.find(action => action.name === name),
        'the human action still exists',
      )
    }
  })

  it('lets the paired browser type but not submit a draft', async () => {
    const { byName, dispatched } = tools(() => withThread(''))
    await byName('page.composer.type')?.execute({ text: 'hello' })
    assert.isUndefined(byName('page.composer.send'))
    assert.deepStrictEqual(dispatched, [
      ShellMessage.GotThreadsMessage({
        key: 'p1',
        message: ThreadPanelMessage.GotThreadViewMessage({ message: { _tag: 'UpdatedDraft', value: 'hello' } }),
      }),
    ])
    const refused = await byName('page.composer.removeattachment')?.execute({ index: 0 })
    assert.isTrue(refused?.isError)
    assert.lengthOf(dispatched, 1)
  })
})
