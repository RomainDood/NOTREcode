import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Schema, Stream } from 'effect'
import { threadsModel, threadsTree, type ThreadTree } from '../contracts.ts'
import { threadsFacts } from '../facts-contracts.ts'
import { ThreadGlyph } from './thread-glyph.ts'

/**
 * The thread header's breadcrumb (`thread.header.lead`, first; owner 2026-12-12). A sub-thread reads
 * `Parent / Current ⌄ · ✳ model`, a root that has sub-threads `Title · ◌ 3 sub-threads ⌄` (dshfiles'
 * `SubagentHeaderLineage`: the parent crumb muted, the current one in ink, one size; its root title with the live count
 * beside it). The ⌄ opens the family: the parent first (a row that goes up), then the siblings with their state and model,
 * the current one checked, then the thread's own sub-threads (Linear's parent link and sub-issue list). A deep tree keeps
 * the root and the parent and folds the middle into `…`. The machine shows only when a fleet worker ran the thread (VS
 * Code's remote indicator). A thread with no family and no worker draws nothing.
 */

/** The model a thread answers on (`threads.model`): its id and provider, for the maker's mark and the short name. */
const NodeModel = Schema.Struct({ model: Schema.String, provider: Schema.String })
const NodeState = Schema.Literals(['idle', 'working', 'waiting', 'failed'])
const Node = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  parent: Schema.NullOr(Schema.String),
  /** The parent's last seq this thread started from (`threads.tree` `parent.seq`): where going up lands. */
  forkSeq: Schema.NullOr(Schema.Number),
  archived: Schema.Boolean,
  model: Schema.NullOr(NodeModel),
  /** `threads.facts`: working while a turn runs, waiting on a person, failed when the last turn failed. */
  state: NodeState,
  /** The fleet worker its last turn ran on (`threads.facts` `host`); `''` when it ran here. */
  host: Schema.String,
  /** When its latest work began and ended (`threads.facts`): a row's duration; null when none is on record or it runs. */
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
})
type Node = typeof Node.Type

export const Message = UiSchema.TaggedEnum({
  Loaded: { thread: Schema.String, nodes: Schema.Array(Node) },
  Failed: {},
  Toggled: { open: Schema.Boolean },
  Picked: { value: Schema.String },
  Opened: { threadId: Schema.String, title: Schema.String, seq: Schema.optionalKey(Schema.Number) },
  /** Once a second while the list is open on a running sub-thread: its duration moves. */
  Ticked: { now: Schema.Number },
})

const nodesOf = (tree: ThreadTree): ReadonlyArray<Node> =>
  tree.nodes.map(node => ({
    id: node.thread.id,
    title: node.thread.title,
    parent: node.parent?.threadId ?? null,
    forkSeq: node.parent?.seq ?? null,
    archived: node.thread.archivedAt !== null,
    model: null,
    state: 'idle' as const,
    host: '',
    startedAt: null,
    endedAt: null,
  }))

/** At most this many threads are read per open: the bar's family, never a whole tree. */
const familyReads = 20

/** What the bar shows for the thread: the crumbs before it and the threads its ⌄ lists. */
export const Lineage = {
  of: (nodes: ReadonlyArray<Node>, threadId: string) => {
    const byId = new Map(nodes.map(node => [node.id, node]))
    const current = byId.get(threadId)
    if (current === undefined) return null
    const ancestors: Array<Node> = []
    for (let parent = current.parent === null ? undefined : byId.get(current.parent); parent !== undefined;) {
      ancestors.unshift(parent)
      parent = parent.parent === null ? undefined : byId.get(parent.parent)
    }
    const siblings = current.parent === null ? [] : nodes.filter(node => node.parent === current.parent)
    const children = nodes.filter(node => node.parent === current.id)
    // Root and parent stay readable; the generations between them fold into one `…` (Finder, Notion).
    const crumbs = ancestors.length <= 2 ? ancestors : [ancestors[0], ancestors.at(-1)].flatMap(node => (node === undefined ? [] : [node]))
    // A family on one model reads clean: the models show only when the threads the bar and its list draw run on more than
    // one (a council round read the same name on every row as noise).
    const drawn = [...ancestors.slice(-1), current, ...siblings, ...children]
    const models = new Set(drawn.flatMap(node => (node.model === null ? [] : [`${node.model.provider}/${node.model.model}`])))
    return { current, ancestors, crumbs, folded: ancestors.length - crumbs.length, siblings, children, modelsDiffer: models.size > 1 }
  },
  /**
   * The sub-threads a list shows (DSH's subagent switcher, Linear's sub-issues filtered to the active ones): the running
   * ones (working or waiting on a person) and the current thread, unless the reader asked for every one; `hidden` is how
   * many the filter leaves out.
   */
  filtered: (input: { readonly nodes: ReadonlyArray<Node>; readonly current: string; readonly showAll: boolean }) => {
    const shown = input.showAll ? input.nodes : input.nodes.filter(node => node.id === input.current || Lineage.running(node))
    return { shown, hidden: input.nodes.length - shown.length }
  },
  running: (node: Node) => node.state === 'working' || node.state === 'waiting',
  /** The glyph a row wears: its state, or done once its work ended; nothing while nobody knows (never Idle). */
  status: (node: Node): Node['state'] | 'done' => (node.state === 'idle' && node.endedAt !== null ? 'done' : node.state),
  /** How long it has worked (to `now` while it runs) or worked (to its end); `''` when no start is on record. */
  duration: (node: Node, now: number): string => {
    if (node.startedAt === null) return ''
    const to = node.endedAt ?? (Lineage.running(node) ? now : null)
    if (to === null) return ''
    return to - node.startedAt < 1_000 ? '<1s' : TextKit.elapsed({ since: node.startedAt, now: to })
  },
}

/** `threads.tree`, then the state, host and model of the threads the bar and its list draw. */
export class Load extends Command.Service<Load>()('threads-breadcrumb/Load', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Failed())
          : client.invoke(threadsTree, { threadId, limit: 200 }).pipe(
              Effect.flatMap(tree => {
                const nodes = nodesOf(tree)
                const lineage = Lineage.of(nodes, threadId)
                const ids = [
                  ...new Set(
                    lineage === null
                      ? [threadId]
                      : [lineage.current, ...lineage.ancestors.slice(-1), ...lineage.siblings, ...lineage.children].map(node => node.id),
                  ),
                ].slice(0, familyReads)
                const facts = client.invoke(threadsFacts, { threads: ids }).pipe(
                  Effect.map(read => new Map(read.facts.map(each => [each.thread, each]))),
                  Effect.orElseSucceed(() => new Map<string, Pick<Node, 'state' | 'host' | 'startedAt' | 'endedAt'>>()),
                )
                const models = Effect.forEach(
                  ids,
                  id =>
                    client.invoke(threadsModel, { thread: id }).pipe(
                      Effect.map(read => [id, read.current === null ? null : { model: read.current.model, provider: read.current.provider }] as const),
                      Effect.orElseSucceed(() => [id, null] as const),
                    ),
                  { concurrency: 4 },
                ).pipe(Effect.map(entries => new Map(entries)))
                return Effect.all([facts, models]).pipe(
                  Effect.map(([factsOf, modelOf]) =>
                    Message.Loaded({
                      thread: threadId,
                      nodes: nodes.map(node => ({
                        ...node,
                        model: modelOf.get(node.id) ?? null,
                        state: factsOf.get(node.id)?.state ?? 'idle',
                        host: factsOf.get(node.id)?.host ?? '',
                        startedAt: factsOf.get(node.id)?.startedAt ?? null,
                        endedAt: factsOf.get(node.id)?.endedAt ?? null,
                      })),
                    }),
                  ),
                )
              }),
              // A thread this page may not read the family of draws no breadcrumb, never an error in the bar.
              Effect.orElseSucceed(() => Message.Failed()),
            )
    }),
  )
}

const styles = {
  root: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, minWidth: 0, fontSize: 'sm' }),
  crumb: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    maxWidth: '240px',
    height: '28px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: '44px' },
  }),
  crumbText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  separator: css.class({ flex: 'none', color: 'fg-subtle' }),
  // The thread you are on: in ink and semibold, the widest crumb, its ⌄ right after its words (one press).
  current: css.class({ maxWidth: '360px', color: 'fg', fontWeight: 'semibold' }),
  // A root's crumb holds its title and its count: the title keeps the room a sub-thread's two crumbs share.
  rootCurrent: css.class({ maxWidth: '560px' }),
  // A root's count after its title (dshfiles' `1 working ⌄`): muted, the live ring when a sub-thread works.
  countGroup: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 0.5, marginLeft: 1, color: 'fg-muted', fontWeight: 'normal' }),
  /** Three nodes under one: a thread and its sub-threads. */
  familyIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='6' cy='5' r='2'/%3E%3Cpath d='M6 7v10a2 2 0 0 0 2 2h8M6 12h10'/%3E%3Ccircle cx='18' cy='12' r='2'/%3E%3Ccircle cx='18' cy='19' r='2'/%3E%3C/svg%3E")`,
  }),
  folded: css.class({ flex: 'none', color: 'fg-subtle', paddingInline: 0.25 }),
  // The model a thread runs on (dshfiles' `RouteModel`): the maker's mark and the short name, muted, never a control.
  model: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 0.5, color: 'fg-muted', fontWeight: 'normal', fontSize: 'xs' }),
  dot: css.class({ flex: 'none', color: 'fg-subtle' }),
  // A list row: a fixed column for the check, the glyph, the title, then the model and the duration at the end.
  row: css.class({ display: 'grid', gridTemplateColumns: '12px 14px minmax(0, 1fr) auto auto', alignItems: 'center', columnGap: 1, minWidth: 0 }),
  rootRow: css.class({ display: 'grid', gridTemplateColumns: '14px minmax(0, 1fr) auto auto', alignItems: 'center', columnGap: 1, minWidth: 0 }),
  // DSH's switcher row: how long it worked, muted, in figures that keep their width while they tick.
  duration: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  // The list's last row: Show all with how many the filter hides, quieter than a thread.
  toggle: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  check: css.class({ color: 'fg', fontSize: 'xs' }),
  rowTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  up: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, color: 'fg-muted' }),
  phoneHidden: css.class({ phone: { display: 'none' } }),
  menuHost: css.class({ display: 'inline-flex', alignItems: 'center', minWidth: 0 }),
  phoneOnly: css.class({ display: 'none', phone: { display: 'inline' } }),
  back: css.class({ display: 'none', phone: { display: 'inline-flex', minWidth: '44px', justifyContent: 'center' } }),
  /** A monitor: the machine a thread runs on. */
  machineIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='3' y='4' width='18' height='12' rx='2'/%3E%3Cpath d='M8 20h8M12 16v4'/%3E%3C/svg%3E")`,
  }),
  /** An arrow up: the row that goes to the parent. */
  upIcon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 19V5M5 12l7-7 7 7'/%3E%3C/svg%3E")`,
  }),
}

const Model = Schema.Struct({
  thread: Schema.String,
  nodes: Schema.Array(Node),
  loaded: Schema.Boolean,
  open: Schema.Boolean,
  /** The list shows every sub-thread, not only the running ones: this panel's own choice, kept per instance. */
  showAll: Schema.Boolean,
  /** The page's last tick while the list is open: the running rows' durations are measured from it. */
  now: Schema.Number,
})

const Def = Html.component({ name: 'ThreadBreadcrumb', model: Model, message: Message, events: IslandEvents })

/**
 * In the focused thread tab, as a sidebar row opens one (`page.thread.open`): a crumb walks the family in place. Going
 * up lands on the message the sub-thread started from (`seq`), as the Media viewer's Jump to message does.
 */
const open = (threadId: string, title: string, seq?: number) => [
  IslandEvents.RunCommand({ command: 'thread.open', input: { threadId, title } }),
  ...(seq === undefined ? [] : [IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { seq } })]),
]

const classes = (...names: ReadonlyArray<string>) => names.join(' ')

/** The menu value of the list's Show all row: no thread id has this shape. */
const showAllValue = '#show-all'

export const ThreadBreadcrumbNoDeps = Def.make({
  init: $ => $.set({ thread: '', nodes: [], loaded: false, open: false, showAll: false, now: 0 }).run(Load.make()),
  subscriptions: $ =>
    $.model.open && $.model.nodes.some(Lineage.running)
      ? [Subscription.make('clock', Stream.tick('1 second').pipe(Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => Message.Ticked({ now })))))]
      : [],
  update: {
    Loaded: ($, { thread, nodes }) => $.evolve({ thread, nodes, loaded: true }),
    Failed: $ => $.evolve({ loaded: true, nodes: [] }),
    // Each open reads the family again: a sub-thread started since the last look is listed, with its state.
    Toggled: ($, { open: wanted }) => (wanted ? $.evolve({ open: true }).run(Load.make()) : $.evolve({ open: false })),
    Ticked: ($, { now }) => $.evolve({ now }),
    Picked: ($, { value }) => {
      if (value === showAllValue) return $.evolve({ showAll: !$.model.showAll })
      const closed = $.evolve({ open: false })
      const picked = $.model.nodes.find(node => node.id === value)
      // The thread already shown, or a value the list no longer holds, closes the list and opens nothing.
      if (value === $.model.thread || picked === undefined) return closed
      const current = $.model.nodes.find(node => node.id === $.model.thread)
      const upTo = current?.parent === picked.id ? (current.forkSeq ?? undefined) : undefined
      return closed.emit(...open(picked.id, picked.title, upTo))
    },
    Opened: ($, { threadId, title, seq }) => $.emit(...open(threadId, title, seq)),
  },
  view: (h, model) => {
    const lineage = model.loaded ? Lineage.of(model.nodes, model.thread) : null
    const host = lineage?.current.host ?? ''
    const machine =
      host === ''
        ? []
        : [
            h.span
              .attr('data-breadcrumb-machine', host)
              .attr('data-tip', `Runs on ${host}`)
              .attr('data-tip-side', 'bottom')
              .class(headerChip.chip, headerChip.muted)
              .children(h.span.class(headerChip.icon, styles.machineIcon).attr('aria-hidden', 'true'), h.span.class(headerChip.label).children(host)),
          ]
    if (lineage === null || (lineage.ancestors.length === 0 && lineage.children.length === 0))
      return machine.length === 0
        ? h.span.attr('data-breadcrumb', model.loaded ? 'none' : 'loading').attr('hidden', '')
        : h.nav
            .attr('aria-label', 'Thread lineage')
            .attr('data-breadcrumb', 'alone')
            .class(styles.root)
            .children(...machine)
    const isRoot = lineage.ancestors.length === 0
    const parent = lineage.ancestors.at(-1)
    const listed = isRoot ? lineage.children : lineage.siblings
    const working = lineage.children.filter(node => node.state === 'working').length
    const waiting = lineage.children.filter(node => node.state === 'waiting').length
    /** The maker's mark and the model's short name (`claude-opus-5-5`, not `anthropic/claude-opus-5-5`); nothing unknown. */
    const modelOf = (node: Node) => {
      if (node.model === null || !lineage.modelsDiffer) return []
      const brand = BrandMarks.of({ model: node.model.model, provider: node.model.provider })
      const name = node.model.model.split('/').at(-1) ?? node.model.model
      return [
        h.span
          .class(styles.model)
          .attr('data-breadcrumb-model', name)
          .children(...(brand === null ? [] : [BrandMarks.mark(h, { brand, size: 'sm' })]), name),
      ]
    }
    // An idle thread draws no ring (an empty ring read as a radio button): only work, a wait or a failure is marked.
    const glyph = (node: Node) => {
      const status = Lineage.status(node)
      if (status === 'idle') return h.span.attr('aria-hidden', 'true')
      const [mark, words] = ThreadGlyph.marks[status]
      return h.span.class(ThreadGlyph.style).attr('data-state', status).attr('data-mark', mark).children(words)
    }
    const durationOf = (node: Node) => {
      const words = Lineage.duration(node, model.now)
      return words === '' ? [] : [h.span.class(styles.duration).attr('data-breadcrumb-duration', words).children(words)]
    }
    const row = (node: Node) => [
      h.span.class(isRoot ? styles.rootRow : styles.row).children(
        ...(isRoot
          ? []
          : [
              h.span
                .class(styles.check)
                .attr('aria-hidden', 'true')
                .children(node.id === model.thread ? '✓' : ''),
            ]),
        glyph(node),
        h.span.class(styles.rowTitle).children(node.title),
        ...modelOf(node),
        ...durationOf(node),
      ),
    ]
    const crumb = (node: Node) =>
      h.button
        .attr('type', 'button')
        .attr('data-crumb', node.id)
        .attr('data-tip', node.title)
        .attr('data-tip-side', 'bottom')
        .class(styles.crumb, styles.phoneHidden)
        .on(
          'click',
          // The parent opens where this thread started; an older ancestor opens at its end.
          node.id === parent?.id && lineage.current.forkSeq !== null
            ? Message.Opened({ threadId: node.id, title: node.title, seq: lineage.current.forkSeq })
            : Message.Opened({ threadId: node.id, title: node.title }),
        )
        .children(h.span.class(styles.crumbText).children(node.title))
    const separator = () => h.span.class(styles.separator, styles.phoneHidden).attr('aria-hidden', 'true').children('/')
    const countWords = `${String(lineage.children.length)} sub-thread${lineage.children.length === 1 ? '' : 's'}`
    const listedShown = Lineage.filtered({ nodes: listed, current: model.thread, showAll: model.showAll })
    const childrenShown = Lineage.filtered({ nodes: isRoot ? [] : lineage.children, current: model.thread, showAll: model.showAll })
    const hidden = listedShown.hidden + childrenShown.hidden
    const toggleWords = model.showAll ? 'Show running only' : `Show all · ${String(hidden)} more`
    const toggles = model.showAll || hidden > 0
    const items = [
      ...(parent === undefined ? [] : [{ value: parent.id, label: parent.title }]),
      ...listedShown.shown.map(node => ({ value: node.id, label: node.title })),
      ...childrenShown.shown.map(node => ({ value: node.id, label: node.title })),
      ...(toggles ? [{ value: showAllValue, label: toggleWords }] : []),
    ]
    return h.nav
      .attr('aria-label', 'Thread lineage')
      .attr('data-breadcrumb', isRoot ? 'root' : 'child')
      .class(styles.root)
      .children(
        // A phone's way up: the parent's chevron before the title the list opens from.
        ...(parent === undefined
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('aria-label', `Back to ${parent.title}`)
                .attr('data-crumb-back', parent.id)
                .class(styles.crumb, styles.back)
                .on(
                  'click',
                  lineage.current.forkSeq === null
                    ? Message.Opened({ threadId: parent.id, title: parent.title })
                    : Message.Opened({ threadId: parent.id, title: parent.title, seq: lineage.current.forkSeq }),
                )
                .children(h.span.class(headerChip.icon, headerChip.chevron).attr('aria-hidden', 'true').attr('style', 'transform: rotate(90deg)')),
            ]),
        ...lineage.crumbs.flatMap((node, index) => [
          crumb(node),
          ...(index === 0 && lineage.folded > 0
            ? [separator(), h.span.class(styles.folded, styles.phoneHidden).attr('data-crumb-folded', String(lineage.folded)).children('…')]
            : []),
          separator(),
        ]),
        Menu(h, {
          key: 'thread-breadcrumb-menu',
          props: { open: model.open, id: 'thread-breadcrumb-menu', items, side: 'bottom', align: 'start' },
          onEmit: {
            Picked: ({ value }) => Message.Picked({ value }),
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => Message.Toggled({ open: true }),
            RequestedClose: () => Message.Toggled({ open: false }),
          },
          view: menu =>
            h.span.class(styles.menuHost).children(
              menu
                .trigger({ element: h.button })
                .attr('type', 'button')
                .attr('id', 'thread-breadcrumb-trigger')
                .attr(
                  'aria-label',
                  isRoot ? `${lineage.current.title}: ${countWords}` : `${lineage.current.title}: the other sub-threads of ${parent?.title ?? ''}`,
                )
                .class(isRoot ? classes(styles.crumb, styles.current, styles.rootCurrent) : classes(styles.crumb, styles.current))
                .children(
                  h.span.class(styles.crumbText).children(lineage.current.title),
                  // A root's count sits after its title, the live ring while a sub-thread works (dshfiles' `1 working`).
                  ...(isRoot
                    ? [
                        // The count is metadata, a step quieter than the title (dshfiles' `1 working`): the total, and how
                        // many work now with the live ring, so neither hides the other.
                        h.span.class(styles.countGroup).children(
                          h.span.class(headerChip.icon, styles.familyIcon).attr('aria-hidden', 'true'),
                          h.span.class(styles.phoneHidden).children(countWords),
                          h.span.class(styles.phoneOnly).attr('aria-hidden', 'true').children(String(lineage.children.length)),
                          ...(
                            [
                              ['working', working, 'working'],
                              ['waiting', waiting, 'need you'],
                            ] as const
                          ).flatMap(([state, count, words]) =>
                            count === 0
                              ? []
                              : [
                                  h.span.class(styles.dot).attr('aria-hidden', 'true').children('·'),
                                  h.span.class(ThreadGlyph.style).attr('data-state', state).attr('data-mark', ThreadGlyph.marks[state][0]).children(words),
                                  h.span.class(styles.phoneHidden).children(`${String(count)} ${count === 1 && state === 'waiting' ? 'needs you' : words}`),
                                  h.span.class(styles.phoneOnly).attr('aria-hidden', 'true').children(String(count)),
                                ],
                          ),
                        ),
                      ]
                    : []),
                  h.span.class(headerChip.chevron).attr('aria-hidden', 'true'),
                ),
              menu.positioner(h.div.class(headerChip.positioner)).children(
                menu.popup(h.div.class(headerChip.popup)).children(
                  ...(parent === undefined
                    ? [h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Sub-threads'))]
                    : [
                        menu
                          .item({ element: h.div, value: parent.id })
                          .class(headerChip.entry)
                          .attr('data-breadcrumb-row', parent.id)
                          .attr('data-breadcrumb-up', '')
                          .children(h.span.class(styles.up).children(h.span.class(headerChip.icon, styles.upIcon).attr('aria-hidden', 'true'), parent.title)),
                        h.div.class(headerChip.separator),
                        h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Sub-threads')),
                      ]),
                  ...listedShown.shown.map(node =>
                    menu
                      .item({ element: h.div, value: node.id })
                      .class(headerChip.entry)
                      .attr('data-breadcrumb-row', node.id)
                      .attr('aria-current', node.id === model.thread ? 'page' : undefined)
                      .children(...row(node)),
                  ),
                  ...(childrenShown.shown.length === 0
                    ? []
                    : [
                        h.div.class(headerChip.separator),
                        h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Its sub-threads')),
                        ...childrenShown.shown.map(node =>
                          menu
                            .item({ element: h.div, value: node.id })
                            .class(headerChip.entry)
                            .attr('data-breadcrumb-row', node.id)
                            .children(...row(node)),
                        ),
                      ]),
                  ...(toggles
                    ? [
                        menu
                          .item({ element: h.div, value: showAllValue, closeOnClick: false })
                          .class(headerChip.entry)
                          .attr('data-breadcrumb-show-all', model.showAll ? 'all' : String(hidden))
                          .children(h.span.class(styles.toggle).children(toggleWords)),
                      ]
                    : []),
                ),
              ),
            ),
        }),
        // The model after the control, never inside it: it reads as what the thread runs on, not as a picker.
        ...(isRoot ? [] : modelOf(lineage.current).map(part => h.span.class(styles.phoneHidden).children(part))),
        ...machine,
      )
  },
})

export const ThreadBreadcrumb = ThreadBreadcrumbNoDeps.pipe(Component.provide([Load.layer], { local: true }))

export default { component: ThreadBreadcrumb, events: IslandEvents } satisfies IslandModule
