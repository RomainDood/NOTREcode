// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import type { ContextCardView } from '@notrecode/runtime-contracts/context-cards'
import { Effect } from 'effect'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import {
  ContextColumnEvents,
  ContextColumnMessage,
  ContextColumnNoDeps,
  CopyFact,
  LoadCards,
  SheetCloseButton,
  StripButton,
} from '../src/web/views/context-column-component.ts'

/**
 * The thread's context column (owner round 39, t3code's and Claude's right-side cards): it draws the cards
 * `ui.contextCards` answers and decides nothing about them. What needs you comes first with why, the order holds while
 * the panel stays open, a fold and a row's press are page commands, and a phone's strip opens a sheet with every card.
 */

const card = (id: string, patch: Partial<ContextCardView> = {}): ContextCardView => ({
  id,
  plugin: id.split('.')[0] ?? id,
  title: id,
  icon: null,
  needs: null,
  summary: `${id} summary`,
  delta: null,
  deltaTip: null,
  deltaShort: null,
  facts: [],
  rows: [],
  actions: [],
  island: null,
  strip: 'always',
  ...patch,
})

const where = card('host-open.where', {
  title: 'Where',
  strip: 'never',
  facts: [
    { label: 'Machine', value: 'mac-1', tip: null, icon: 'monitor', copy: null, open: null },
    { label: 'Folder', value: 'postplan own workspace', tip: '/srv/postplan-threads/thread-9037b303', icon: 'folder', copy: null, open: null },
  ],
})
const changes = card('workspace.changes', {
  title: 'Changes',
  needs: 'A revision has conflicts: resolve them before landing',
  summary: 'main · 2 to land',
  actions: [
    { id: 'land', title: 'Land', icon: null, command: 'page.workspace.land', input: {}, primary: true, places: true, quiet: false },
    { id: 'review', title: 'Review', icon: null, command: 'page.panel.open', input: {}, primary: false, places: true, quiet: false },
  ],
})
const subagents = card('delegation.subagents', {
  title: 'Subagents',
  summary: '1 running',
  delta: '1 started since you looked',
  deltaTip: null,
  deltaShort: null,
  rows: [
    {
      label: 'Share link docs',
      detail: null,
      value: null,
      state: 'running',
      since: 1_000,
      new: false,
      divider: null,
      avatar: null,
      open: { command: 'page.thread.open', input: { threadId: 'c1' } },
      links: [],
    },
  ],
})

const props = { panel: 'p1', part: 'column', threadId: 't1', since: null, open: null, folded: [], width: 320, phone: true, answering: false } as const

const loaded = (
  cards: ReadonlyArray<ContextCardView>,
  patch: { readonly open?: boolean | null; readonly folded?: ReadonlyArray<string>; readonly phone?: boolean; readonly answering?: boolean } = {},
) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, ...patch })

    scene.subscription(Subscription.keyOf('read', ['t1', null]), ContextColumnMessage.Refresh())
    scene.expectHas(LoadCards.make({ threadId: 't1', since: null }))
    scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards }))
    return scene
  })

const cardIds = (scene: { readonly root: Parameters<typeof Locator.all>[0] }) =>
  Locator.all(scene.root, Locator.attr('data-context-card')).map(node => node.attrs?.['data-context-card'])

describe('the context column', () => {
  it.effect('while the run card answers a question in place, the Questions card is a quiet counter, out of Needs you', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', {
        title: 'Questions',
        needs: '1 question waits for your answer',
        summary: '0 answered of 1',
        answeredInPlace: '1 waiting',
        rows: [
          {
            label: 'Which style should the docs use?',
            detail: null,
            value: null,
            state: 'open',
            since: null,
            new: false,
            divider: null,
            avatar: null,
            open: null,
            links: [],
          },
        ],
      })
      const asking = yield* loaded([questions], { answering: true })
      asking
        .expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('1 waiting')
      asking.expect(Locator.text('Which style should the docs use?')).toBeAbsent()
      // Without a question on the run card the same card says what needs you and lists the question.
      const listed = yield* loaded([questions])
      listed
        .expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('1 question waits for your answer')
      listed.expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.text('Which style should the docs use?'))).toExist()
    }),
  )

  // Codex-ask12: after a one-click answer the folded Questions card kept "1 waiting" until the 30 s tick.
  it.effect('reads its cards again once the run card stops answering in place, and not on its first frame', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([], { answering: false })
      scene.subscription(Subscription.keyOf('answering', false), ContextColumnMessage.AnsweringChanged({ answering: false }))
      scene.expectNone()
      scene.props(current => ({ ...current, answering: true }))
      scene.subscription(Subscription.keyOf('answering', true), ContextColumnMessage.AnsweringChanged({ answering: true }))
      scene.expectNone()
      scene.props(current => ({ ...current, answering: false }))
      scene.subscription(Subscription.keyOf('answering', false), ContextColumnMessage.AnsweringChanged({ answering: false }))
      scene.expectHas(LoadCards.make({ threadId: 't1', since: null }))
      scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards: [] }))
    }),
  )

  it.effect('says first what needs you and why, then draws each card with its facts, rows and actions', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([changes, where, subagents])
      // What needs the person is the card's own header line, once: no second banner above the column.
      scene.expect(Locator.attr('data-part', 'context-attention')).toBeAbsent()
      scene.expect(Locator.attr('data-context-card', 'workspace.changes')).toHaveText(/A revision has conflicts: resolve them before landing/u)
      assert.deepStrictEqual(cardIds(scene), ['workspace.changes', 'host-open.where', 'delegation.subagents'])
      scene
        .expect(Locator.inside(Locator.attr('data-context-card', 'workspace.changes'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('A revision has conflicts: resolve them before landing')
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toHaveText(/Machine.*mac-1/su)
      // A folder reads by its name; its full path is the tooltip, always, not only when the name is cut.
      const folder = Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-tip', '/srv/postplan-threads/thread-9037b303'))
      scene.expect(folder).toHaveText('postplan own workspace')
      assert.deepStrictEqual(
        Locator.all(scene.root, folder).map(node => node.attrs?.['data-tip-when']),
        [undefined],
      )
      scene.expect(Locator.attr('data-part', 'context-card-delta')).toHaveText('1 started since you looked')
      // The card's main verb reads as one (GitHub's Merge, Linear's primary button): the rest stay quiet.
      scene.expect(Locator.attr('data-context-action', 'land')).toHaveAttribute('data-primary', '')
      assert.deepStrictEqual(
        Locator.all(scene.root, Locator.attr('data-context-action', 'review')).map(node => node.attrs?.['data-primary']),
        [undefined],
      )
      scene.click(Locator.attr('data-context-action', 'land')).emitted(ContextColumnEvents.Ran({ command: 'workspace.land', input: {} }))
      scene.click(Locator.attr('data-part', 'context-row')).emitted(ContextColumnEvents.Ran({ command: 'thread.open', input: { threadId: 'c1' } }))
    }),
  )

  it.effect('says an open card’s count in its header when it draws no rows or facts that would say it', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, { ...subagents, rows: [] }])
      scene
        .expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('1 running')
      // A card whose facts say it all keeps its open header to its title.
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-part', 'context-card-summary'))).toBeAbsent()
    }),
  )

  it.effect('draws a card body a plugin contributes (context.card:<card>) in place of its facts and rows', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: (slot, params) =>
          slot === 'context.card:delegation.subagents' && params.card === 'delegation.subagents' ? [{ id: 'delegation.subagents.body' }] : [],
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const scene = yield* loaded([subagents])
      scene.expect(Locator.attr('data-part', 'context-card-contributed')).toExist()
      scene.expect(Locator.attr('data-slot-item', 'delegation.subagents.body')).toExist()
      scene.expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-row'))).toBeAbsent()
    }),
  )

  it.effect('keeps the order it opened with: a card that needs you later is marked, not moved', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents])
      scene.subscription(Subscription.keyOf('every'), ContextColumnMessage.Refresh())
      scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards: [{ ...subagents, needs: 'A subagent asks you' }, where] }))
      assert.deepStrictEqual(cardIds(scene), ['host-open.where', 'delegation.subagents'])
      scene
        .expect(Locator.inside(Locator.attr('data-context-card', 'delegation.subagents'), Locator.attr('data-part', 'context-card-summary')))
        .toHaveText('A subagent asks you')
    }),
  )

  it.effect("folds a card to its one line and the column to its toggle through the page's commands", () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents])
      scene
        .click(Locator.inside(Locator.attr('data-context-card', 'host-open.where'), Locator.attr('data-part', 'context-card-head')))
        .emitted(ContextColumnEvents.Ran({ command: 'context.fold', input: { card: 'host-open.where', folded: true } }))
      scene.click(Locator.attr('data-part', 'context-fold')).emitted(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: false } }))
      const folded = yield* loaded([where], { folded: ['host-open.where'] })
      folded.expect(Locator.attr('data-part', 'context-card-summary')).toHaveText('host-open.where summary')
      folded.expect(Locator.attr('data-part', 'context-card-body')).toBeAbsent()
      const closed = yield* loaded([changes, where], { open: false })
      closed.expect(Locator.attr('data-part', 'context-badge')).toHaveText('1')
      closed.click(Locator.attr('data-part', 'context-open')).emitted(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: true } }))
    }),
  )

  it.effect('draws its frame with its cards still loading, so opening a thread never moves the thread beside it', () =>
    Effect.gen(function* () {
      // The first render, before the read answers: the frame is already there, and its cards take their place inside it.
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, props)
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-loading', '')
      scene.expect(Locator.attr('data-part', 'context-loading')).toHaveAttribute('aria-busy', 'true')
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-empty', false)
      scene.expect(Locator.attr('data-context-card')).toBeAbsent()
      scene.subscription(Subscription.keyOf('read', ['t1', null]), ContextColumnMessage.Refresh())
      scene.expectHas(LoadCards.make({ threadId: 't1', since: null }))
      scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards: [where] }))
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-loading', false)
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toExist()
    }),
  )

  it.effect('folds to its toggle on the first render, before any card answers', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, open: false })
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-folded', '')
      scene.expect(Locator.attr('data-part', 'context-open')).toExist()
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
    }),
  )

  // Owner 2026-12-14: folded, the column is a strip with one icon per card; resting on one floats that card, pressing pins
  // the column open on it.
  it.effect('folded, draws one icon per card, floats a card on hover and pins the column open on it when pressed', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([where, subagents], { open: false })
      scene.expect(Locator.attr('data-card', 'delegation.subagents')).toExist()
      scene.expect(Locator.attr('data-card', 'host-open.where')).toExist()
      scene.expect(Locator.attr('data-part', 'context-peek')).toBeAbsent()
      scene.fire(Locator.attr('data-card', 'delegation.subagents'), 'mouseenter')
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-peek'), Locator.attr('data-context-card', 'delegation.subagents'))).toExist()
      scene
        .click(Locator.attr('data-card', 'delegation.subagents'))
        .emitted(ContextColumnEvents.Ran({ command: 'context.fold', input: { card: 'delegation.subagents', folded: false } }))
        .emitted(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: true } }))
      scene.expect(Locator.attr('data-part', 'context-peek')).toBeAbsent()
    }),
  )

  it.effect('open, keeps an edge for its width handle; folded, it has none', () =>
    Effect.gen(function* () {
      const open = yield* loaded([where])
      open.expect(Locator.attr('data-part', 'context-edge')).toExist()
      const folded = yield* loaded([where], { open: false })
      folded.expect(Locator.attr('data-part', 'context-edge')).toBeAbsent()
    }),
  )

  it.effect('keeps its frame, and says so, for a thread no card has anything to say about', () =>
    Effect.gen(function* () {
      const scene = yield* loaded([])
      // Hiding the frame once the read came back empty would move the thread as late as the frame's first paint did.
      scene.expect(Locator.attr('data-part', 'context-column')).toHaveAttribute('data-empty', '')
      scene.expect(Locator.attr('data-part', 'context-empty')).toHaveText('Nothing to show for this thread yet.')
      scene.expect(Locator.attr('data-context-card')).toBeAbsent()
    }),
  )
})

it.effect('draws the work a row names under it, so a commit id reads as a link and is one', () =>
  Effect.gen(function* () {
    const answered = card('agent-loop.questions', {
      title: 'Questions',
      needs: '2 questions wait',
      rows: [
        {
          label: 'Keep the old API?',
          detail: 'Asked you · → no',
          value: null,
          state: null,
          since: null,
          new: false,
          divider: null,
          avatar: null,
          open: { command: 'page.panel.open', input: { kind: 'questions.questions', params: { thread: 't1', item: 'q:1' } } },
          links: [{ label: 'commit 940b0ff3', command: 'page.panel.open', input: { kind: 'vcs-history', params: { threadId: 't1', revision: '940b0ff3' } } }],
        },
        {
          label: 'Ship on Friday?',
          detail: 'Needs you',
          value: null,
          state: null,
          since: null,
          new: false,
          divider: null,
          avatar: null,
          open: null,
          links: [],
        },
      ],
    })
    const scene = yield* loaded([answered])
    scene
      .expect(Locator.inside(Locator.attr('data-context-card', 'agent-loop.questions'), Locator.attr('data-part', 'context-card-summary')))
      .toHaveText('2 questions wait')
    scene.expect(Locator.attr('data-part', 'context-row-link')).toHaveText('commit 940b0ff3')
    scene
      .click(Locator.attr('data-part', 'context-row-link'))
      .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'vcs-history', params: { threadId: 't1', revision: '940b0ff3' } } }))
  }),
)

it.effect('a row with an avatar has one leading marker and says who and when under its words, as the panel does', () =>
  Effect.gen(function* () {
    const row = { detail: null, since: null, new: false, divider: null, open: null, links: [] }
    const questions = card('agent-loop.questions', {
      title: 'Questions',
      rows: [{ ...row, label: 'Ship the composer behind a flag?', value: 'coder · 40m', state: null, avatar: { id: 'agent:coder', name: 'coder' } }],
    })
    const column = yield* loaded([questions])
    column.expect(Locator.attr('data-part', 'context-row-meta')).toHaveCount(1)
    column.expect(Locator.attr('data-part', 'context-row-avatar')).toHaveCount(1)
    // The avatar is the row's marker: no state glyph beside it, and no right-hand value column.
    column.expect(Locator.attr('data-part', 'context-row-mark')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-value')).toBeAbsent()
  }),
)

// Council round 8 (codex-ask17): the latest answer nested its answer under a rule and centred an orphan check beside it.
// Council round 9 (codex-ask18): one phrase for the record, in the transcript's order: "✓ You answered · Concise · now".
it.effect('a settled row with its answer reads as the transcript decision row: the asker mark, the question, then the check and the answer', () =>
  Effect.gen(function* () {
    const row = { since: null, new: false, divider: 'Latest answer', open: null, links: [] }
    const questions = card('agent-loop.questions', {
      title: 'Questions',
      rows: [
        {
          ...row,
          label: 'codex asked: Keep the old API?',
          detail: 'No',
          value: 'You answered · now',
          state: 'done',
          avatar: { id: 'agent:codex', name: 'codex' },
        },
      ],
    })
    const column = yield* loaded([questions])
    // Council round 10 (codex-ask20): "✓ You answered · now" on one line, the answer whole on its own line below.
    column.expect(Locator.attr('data-part', 'context-row-decision')).toHaveText('You answered·now')
    column.expect(Locator.attr('data-part', 'context-row-answer')).toHaveText('No')
    // Whole, never cut: no tip holds the rest of it.
    column.expect(Locator.attr('data-tip', 'No')).toBeAbsent()
    column.expect(Locator.inside(Locator.attr('data-part', 'context-row-decision'), Locator.attr('data-part', 'context-row-mark'))).toExist()
    column.expect(Locator.attr('data-part', 'context-row-asker')).toHaveAttribute('data-mark', 'codex')
    // One check, on the who line; no identity tile and no meta line or value column of its own.
    column.expect(Locator.attr('data-part', 'context-row-mark')).toHaveCount(1)
    column.expect(Locator.attr('data-part', 'context-row-avatar')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-meta')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-value')).toBeAbsent()
  }),
)

// A finished background job has no avatar: its check sits inline before the title, not as a Questions decision row.
it.effect('a passed row with a detail and no avatar keeps one row: glyph inline, title, muted detail, right-hand value', () =>
  Effect.gen(function* () {
    const row = { since: null, new: false, divider: null, open: null, links: [] }
    const jobs = card('delegation.background-jobs', {
      title: 'Background jobs',
      rows: [
        {
          ...row,
          label: 'Wake when any executor run finishes',
          detail: 'until s=$(notre runs list …',
          value: 'exit 0 · 4m 10s',
          state: 'passed',
          avatar: null,
        },
      ],
    })
    const column = yield* loaded([jobs])
    column.expect(Locator.attr('data-part', 'context-row-decision')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-answer')).toBeAbsent()
    column.expect(Locator.attr('data-part', 'context-row-mark')).toHaveCount(1)
    column.expect(Locator.attr('data-part', 'context-row-value')).toHaveText('exit 0 · 4m 10s')
  }),
)

describe("a phone's context strip", () => {
  // Council round 5 (codex-ask13): "1 answered of 1" wore the hollow pending ring.
  // Codex-ask14: the check comes from the card's declared `settled`, never from a "✓" at the end of its words.
  it.effect('reads Questions · answered with the answered check once every question is answered', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', summary: 'answered', settled: 'answered' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Questions · answered')
      strip.expect(Locator.attr('data-part', 'context-strip-mark')).toHaveAttribute('data-mark', 'done')
    }),
  )

  // Council round 8 (codex-ask17): on a phone "1 waiting" sat right under the card that asks, repeating it.
  it.effect('leaves out the card the run card answers in place while it asks', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', needs: '1 question waits for your answer', answeredInPlace: '1 waiting' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true, answering: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip')).toHaveAttribute('data-empty', '')
      strip.expect(Locator.text('1 waiting')).toBeAbsent()
    }),
  )

  it.effect('keeps the pending ring for a line that only ends in a check mark', () =>
    Effect.gen(function* () {
      const plan = card('plan.steps', { title: 'Plan', summary: 'step 2 ✓' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [plan] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('step 2 ✓')
      strip.expect(Locator.attr('data-part', 'context-strip-mark')).toHaveAttribute('data-mark', 'idle')
    }),
  )

  it.effect('leads a settled folded card with the answered check, and an unsettled one with none', () =>
    Effect.gen(function* () {
      const folded = ['agent-loop.questions']
      const settled = yield* loaded([card('agent-loop.questions', { title: 'Questions', summary: 'answered', settled: 'answered' })], { folded })
      settled.expect(Locator.attr('data-part', 'context-card-summary')).toHaveText('answered')
      settled.expect(Locator.attr('data-part', 'context-card-settled')).toHaveCount(1)
      const open = yield* loaded([card('agent-loop.questions', { title: 'Questions', summary: '1 answered of 2' })], { folded })
      open.expect(Locator.attr('data-part', 'context-card-settled')).toBeAbsent()
    }),
  )

  it.effect('names the card of a need that starts with a count, and leaves a need that names its subject as it is', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', { title: 'Questions', needs: '3 waiting' })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Questions · 3 waiting')
    }),
  )

  it.effect('says what is new as a short count with its short anchor beside it, the whole anchor in the header tip and a quiet line', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', {
        title: 'Questions',
        needs: '3 waiting',
        delta: '1 new',
        deltaTip: 'since today 18:06, your last visit',
        deltaShort: 'since 18:06',
      })
      const strip = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      strip.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [questions] }))
      strip.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('3 waiting · 1 new')
      // The short anchor shows on the line, apart from the count, so the line cuts it before the count.
      strip.expect(Locator.attr('data-part', 'context-strip-anchor')).toHaveText('since 18:06')
      // Its accessible name and its tip carry the whole anchor its "new" counts from.
      const named = 'Thread context: Questions · 3 waiting · 1 new, since today 18:06, your last visit'
      strip.expect(Locator.attr('data-context-strip')).toHaveAttribute('aria-label', named)
      strip.expect(Locator.attr('data-context-strip')).toHaveAttribute('data-tip', 'Questions · 3 waiting · 1 new, since today 18:06, your last visit')
      const column = yield* loaded([questions])
      column.expect(Locator.attr('data-part', 'context-card-delta')).toHaveAttribute('data-tip', 'since today 18:06, your last visit')
      column.expect(Locator.attr('data-part', 'context-card-anchor')).toHaveText('since today 18:06, your last visit')
    }),
  )

  it.effect('leaves to the bar what a narrow pane’s header already shows, and keeps it on a phone whose ⋯ folds it', () =>
    Effect.gen(function* () {
      const landing = { ...changes, needs: null, summary: '2 to land', strip: 'phone' as const }
      const narrow = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: false })
      narrow.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [landing, subagents] }))
      // A count alone names no subject: the line adds its card's name.
      narrow.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Subagents · 1 running')
      const phone = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      phone.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [landing, subagents] }))
      phone.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Changes · 2 to land · Subagents · 1 running')
      // With nothing else to say, the line names the cards its sheet opens.
      const quiet = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: false })
      quiet.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [landing, where] }))
      quiet.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Changes · Where')
      // A card that says nothing, only a way elsewhere (Subagents since round 6), is not named: the stack says it.
      const linkOnly = { ...subagents, summary: null, delta: null, rows: [], strip: 'never' as const }
      const phoneQuiet = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip', phone: true })
      phoneQuiet.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [where, linkOnly] }))
      phoneQuiet.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('Where')
    }),
  )

  it.effect('says what needs you, then the next card that belongs in it, and opens a sheet with every card that Escape closes', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      scene.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [changes, where, subagents] }))
      // Where the thread runs stays out of the line (`strip: false`); the sheet still shows it.
      scene.expect(Locator.attr('data-part', 'context-strip-text')).toHaveText('A revision has conflicts: resolve them before landing · Subagents · 1 running')
      // The sheet takes the focus as it opens and gives it back to the strip as it closes.
      scene
        .click(Locator.inside(Locator.attr('data-part', 'context-strip'), Locator.tag('button')))
        .expectExact(HtmlCommand.Focus.make({ ref: SheetCloseButton }))
      scene.resolve(HtmlCommand.Focus, { found: true })
      scene.expect(Locator.attr('data-part', 'context-sheet')).toExist()
      scene.expect(Locator.attr('data-part', 'context-sheet-title')).toHaveText('Context')
      assert.deepStrictEqual(cardIds(scene), ['workspace.changes', 'host-open.where', 'delegation.subagents'])
      // The first card's actions are pinned in the sheet's footer, drawn once, so the first stop never cuts them.
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-sheet-footer'), Locator.attr('data-context-action', 'land'))).toExist()
      scene.expect(Locator.attr('data-context-action', 'land')).toHaveCount(1)
      scene.keydown(Locator.attr('data-part', 'context-sheet'), 'Escape').expectExact(HtmlCommand.Focus.make({ ref: StripButton }))
      scene.resolve(HtmlCommand.Focus, { found: true })
      scene.expect(Locator.attr('data-part', 'context-sheet')).toBeAbsent()
    }),
  )

  it.effect("a sheet with one card adds no title of its own: the card's header names it, once", () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, { ...props, part: 'strip' })
      scene.subscription(Subscription.keyOf('cards'), ContextColumnMessage.Received({ cards: [changes] }))
      scene
        .click(Locator.inside(Locator.attr('data-part', 'context-strip'), Locator.tag('button')))
        .expectExact(HtmlCommand.Focus.make({ ref: SheetCloseButton }))
      scene.resolve(HtmlCommand.Focus, { found: true })
      scene.expect(Locator.attr('data-part', 'context-sheet-title')).toBeAbsent()
      scene.expect(Locator.attr('data-part', 'context-sheet-close')).toExist()
      scene.expect(Locator.inside(Locator.attr('data-part', 'context-sheet'), Locator.text('Changes', { exact: true }))).toHaveCount(1)
    }),
  )

  // r54 (Linear's issue properties, GitHub's PR sidebar, VS Code's Open to the Side): a name with its path on hover and in
  // the copy, a count that opens its view, and a panel action whose chevron offers every place the dock has.
  it.effect('draws label and value rows: the path on hover and in the copy, a count that opens its view', () =>
    Effect.gen(function* () {
      const folder = card('host-open.where', {
        title: 'Where',
        facts: [
          {
            label: 'Folder',
            value: 'notrecode own workspace',
            icon: 'folder',
            tip: '/w/notrecode-threads/thread-1',
            copy: '/w/notrecode-threads/thread-1',
            open: null,
          },
          {
            label: 'Files',
            value: '3',
            icon: 'file',
            tip: null,
            copy: null,
            open: { command: 'page.panel.open', input: { kind: 'review', params: { threadId: 't1' } } },
          },
        ],
      })
      const scene = yield* loaded([folder])
      scene.expect(Locator.attr('data-context-fact', 'Folder')).toHaveText(/Folder.*notrecode own workspace/su)
      scene.expect(Locator.attr('data-context-fact-value', 'Folder')).toHaveAttribute('data-tip', '/w/notrecode-threads/thread-1')
      scene.click(Locator.attr('data-context-copy', 'Folder')).expectExact(CopyFact.make({ label: 'Folder', text: '/w/notrecode-threads/thread-1' }))
      scene.resolve(CopyFact, ContextColumnMessage.Copied({ label: 'Folder', copied: true }))
      scene
        .click(Locator.attr('data-context-fact-value', 'Files'))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'review', params: { threadId: 't1' } } }))
    }),
  )

  it.effect('a panel action that declares no places is one plain button, with no caret beside it', () =>
    Effect.gen(function* () {
      const questions = card('agent-loop.questions', {
        title: 'Questions',
        actions: [
          {
            id: 'open-questions',
            title: 'Open in Questions',
            icon: 'chat',
            command: 'page.panel.open',
            input: { kind: 'questions.questions', params: { thread: 't1' } },
            primary: false,
            places: false,
            quiet: true,
          },
        ],
      })
      const scene = yield* loaded([questions])
      // A way into a fuller view is a quiet text button, never a box beside the rows.
      scene.expect(Locator.attr('data-context-action', 'open-questions')).toHaveAttribute('data-quiet', '')
      scene.expect(Locator.attr('data-context-place')).toBeAbsent()
    }),
  )

  it.effect('a panel action opens where its view goes by default, and its chevron offers every place the dock has', () =>
    Effect.gen(function* () {
      const graph = card('workspace.changes', {
        title: 'Changes',
        actions: [
          {
            id: 'graph',
            title: 'VCS graph',
            icon: 'branch',
            command: 'page.panel.open',
            input: { kind: 'vcs-history', params: { threadId: 't1' } },
            primary: false,
            places: true,
            quiet: false,
          },
        ],
      })
      const scene = yield* loaded([graph])
      scene
        .click(Locator.attr('data-context-action', 'graph'))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'vcs-history', params: { threadId: 't1' } } }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
      // The places are the kit's menu (a top-layer popover no card clips), anchored to the chevron it opened from.
      const menu = 'place:context-p1-workspace-changes-place-graph'
      scene.click(Locator.attr('data-context-place', 'graph')).expect(Locator.attr('data-context-place-item')).toHaveCount(5)
      scene.expect(Locator.attr('data-context-place', 'graph')).toHaveAttribute('aria-controls', 'context-p1-workspace-changes-place-graph-menu')
      // This scene is a phone: its sheet has no room below the last card, so the places open above the chevron.
      scene.expect(Locator.attr('data-context-place-menu')).toHaveAttribute('data-context-place-menu', 'above')
      // A wide pane keeps the popover under the chevron, so it never covers the facts its card just showed.
      const wide = yield* loaded([graph], { phone: false })
      wide.click(Locator.attr('data-context-place', 'graph'))
      wide.expect(Locator.attr('data-context-place-menu')).toHaveAttribute('data-context-place-menu', 'below')
      scene
        .childEmit(Menu, menu, MenuEvents.Picked({ value: 'bottom' }))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.open', input: { kind: 'vcs-history', params: { threadId: 't1' }, to: 'bottom' } }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
      // Escape or a press outside asks the menu to close; the chevron's own press toggles it instead.
      scene.click(Locator.attr('data-context-place', 'graph'))
      scene.childEmit(Menu, menu, MenuEvents.RequestedClose({ reason: 'escape-key' }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
      // The last row resets this device's place for the kind: the next open lands where the view declares again.
      scene.click(Locator.attr('data-context-place', 'graph'))
      scene.expect(Locator.attr('data-context-place-reset')).toHaveCount(1)
      scene
        .childEmit(Menu, menu, MenuEvents.Picked({ value: 'reset' }))
        .emitted(ContextColumnEvents.Ran({ command: 'panel.place.reset', input: { kind: 'vcs-history' } }))
      scene.expect(Locator.attr('data-context-place-item')).toBeAbsent()
    }),
  )
})

describe('the context column never waits forever', () => {
  const opened = () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ContextColumnNoDeps, props)
      scene.subscription(Subscription.keyOf('read', ['t1', null]), ContextColumnMessage.Refresh())

      return scene
    })

  it.effect('a busy run asks again while the read is out: the read finishes, then one more runs', () =>
    Effect.gen(function* () {
      const scene = yield* opened()
      // A Claude Code run ends a tool call every few hundred ms; each one asked for the cards again and cut the read out.
      scene.subscription(Subscription.keyOf('changes', 't1'), ContextColumnMessage.Refresh())
      scene.subscription(Subscription.keyOf('changes', 't1'), ContextColumnMessage.Refresh())
      assert.strictEqual(scene.interrupted.length, 0, 'no read was cut')
      scene.expectExact(LoadCards.make({ threadId: 't1', since: null }))
      scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards: [where] }))
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toExist()
      scene.expectExact(LoadCards.make({ threadId: 't1', since: null }))
      scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards: [where, changes] }))
      scene.expect(Locator.attr('data-context-card', 'workspace.changes')).toExist()
      scene.expectNone()
    }),
  )

  it.effect('a read that fails or runs out of time shows why with Retry, never a skeleton for good', () =>
    Effect.gen(function* () {
      const scene = yield* opened()
      scene.resolve(LoadCards, ContextColumnMessage.LoadFailed({ threadId: 't1', message: 'the server did not answer within 15s' }))
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
      scene.expect(Locator.attr('data-part', 'context-failed')).toHaveText(/did not answer within 15s/u)
      scene.click(Locator.attr('data-part', 'context-retry'))
      scene.expectExact(LoadCards.make({ threadId: 't1', since: null }))
      scene.expect(Locator.attr('data-part', 'context-loading')).toExist()
      scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards: [where] }))
      scene.expect(Locator.attr('data-part', 'context-failed')).toBeAbsent()
      // A later read that fails keeps the cards already drawn.
      scene.subscription(Subscription.keyOf('every'), ContextColumnMessage.Refresh())
      scene.resolve(LoadCards, ContextColumnMessage.LoadFailed({ threadId: 't1', message: 'Disconnected' }))
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toExist()
      scene.expect(Locator.attr('data-part', 'context-failed')).toBeAbsent()
    }),
  )

  it.effect('a read that runs out of time says why even when another ask waited for it, and the next read keeps saying so', () =>
    Effect.gen(function* () {
      const scene = yield* opened()
      // The viewer's last read (`threads.seen`) lands while the first read is out: one more read waits for it.
      scene.subscription(Subscription.keyOf('changes', 't1'), ContextColumnMessage.Refresh())
      scene.expectExact(LoadCards.make({ threadId: 't1', since: null }))
      scene.resolve(LoadCards, ContextColumnMessage.LoadFailed({ threadId: 't1', message: 'the server did not answer within 15s' }))
      scene.expect(Locator.attr('data-part', 'context-failed')).toHaveText(/did not answer within 15s/u)
      scene.expect(Locator.attr('data-part', 'context-loading')).toBeAbsent()
      // The waiting ask reads again in the background; the reason stays until a read answers.
      scene.expectExact(LoadCards.make({ threadId: 't1', since: null }))
      scene.expect(Locator.attr('data-part', 'context-failed')).toExist()
      scene.resolve(LoadCards, ContextColumnMessage.Loaded({ threadId: 't1', cards: [where] }))
      scene.expect(Locator.attr('data-part', 'context-failed')).toBeAbsent()
      scene.expect(Locator.attr('data-context-card', 'host-open.where')).toExist()
    }),
  )
})
