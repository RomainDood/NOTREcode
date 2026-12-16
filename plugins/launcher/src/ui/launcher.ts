import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { PanelBadges } from '@notrecode/runtime-contracts/ui'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { CountBadge } from '@notrecode/web-plugin/count-badge'
import { focusedThread } from '@notrecode/web-plugin/focused-thread'
import { type OpenableView, PagePanels } from '@notrecode/web-plugin/page-panels'
import { panelIcons } from '@notrecode/web-plugin/panel'
import { viewToneClassOf } from '@notrecode/web-plugin/view-tint'
import { grabHandle } from '@notrecode/web-plugin/grip'
import { Effect, Layer, Option, Schema } from 'effect'

/**
 * DSH's "Choose a view" (owner round 8, item 6): the views this page can open, each with its glyph, name and one line,
 * a search over them, and a pick that opens the view in this tab's place. The list comes from the same `panelOffers`
 * policy as the rail `+`: a view of one thread is offered while a thread is focused and opens on it. A view whose plugin
 * is off is left out. Each glyph wears its plugin's subtle identity tone, the one its Discover card has.
 */

const View = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  icon: Schema.NullOr(Schema.String),
  /** The plugin whose view it is; `null` for the page's own. */
  plugin: Schema.NullOr(Schema.String),
  /** More words the view matches on (`PanelKind.keywords`). */
  keywords: Schema.optionalKey(Schema.String),
  /** Whether it shows one thread, so a pick hands it the focused thread. */
  thread: Schema.optionalKey(Schema.Boolean),
  /** How many things wait in it (its kind's badge); 0 draws no pill. */
  count: Schema.Int,
  tone: Schema.Literals(['accent', 'danger']),
})
type View = typeof View.Type

const Count = Schema.Struct({ kind: Schema.String, count: Schema.Int })

export const LauncherMessage = UiSchema.TaggedEnum({
  Loaded: { views: Schema.Array(View) },
  /** What the server answered after the list drew: the plugins that are off, and each badged view's count. */
  Refined: { off: Schema.Array(Schema.String), counts: Schema.Array(Count) },
  Typed: { query: Schema.String },
  Picked: { kind: Schema.String },
  /** Enter in the search opens the first view it matches. */
  Submitted: {},
  /** New project: a new thread's page in this tab's place, on its Clone a repository… form. */
  StartedProject: {},
})

/** The installation's plugins that are on, as `plugins.list` answers; only the fields the launcher reads. */
const Plugins = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String }))

/** The views to offer: the page's own list from the shared offers, at once; nothing here waits on the server. */
export class LoadViews extends Command.Service<LoadViews>()('launcher/LoadViews', { args: {}, success: LauncherMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const panels = yield* PagePanels

      return () =>
        Effect.promise(() => panels.views()).pipe(
          Effect.map(listed =>
            LauncherMessage.Loaded({
              views: listed
                .map(view => ({
                  kind: view.kind,
                  title: view.title,
                  description: view.description ?? null,
                  icon: view.icon ?? null,
                  plugin: view.plugin ?? null,
                  keywords: view.keywords ?? '',
                  thread: view.thread === true,
                  count: 0,
                  tone: view.badge?.tone ?? 'accent',
                }))
                .toSorted((left, right) => left.title.localeCompare(right.title)),
            }),
          ),
        )
    }),
  )
}

/** The server's part, read after the list drew: which plugins are off (`plugins.list`) and each view's badge count. */
export class Refine extends Command.Service<Refine>()('launcher/Refine', { args: {}, success: LauncherMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const panels = yield* PagePanels

      // A server that cannot say which plugins are on offers every view: each one says so itself when opened.
      const pluginsOff = client.invokeById('plugins.list', {}).pipe(
        Effect.map(answer =>
          Option.match(Schema.decodeUnknownOption(Plugins)(answer), {
            onNone: (): ReadonlyArray<string> => [],
            onSome: list => list.flatMap(each => (each.status === 'enabled' ? [] : [each.id])),
          }),
        ),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      // A view's count, as its rail item shows it: a failed read draws no pill.
      const countOf = (view: OpenableView) =>
        view.badge === undefined
          ? Effect.succeed(0)
          : client.invokeById(view.badge.operation, view.badge.input ?? {}).pipe(
              Effect.map(answer => PanelBadges.countOf(answer, view.badge?.field)),
              Effect.orElseSucceed(() => 0),
            )
      return () =>
        Effect.all(
          [
            pluginsOff,
            Effect.promise(() => panels.views()).pipe(
              Effect.flatMap(listed =>
                Effect.forEach(
                  listed.filter(view => view.badge !== undefined),
                  view => Effect.map(countOf(view), count => ({ kind: view.kind, count })),
                  { concurrency: 'unbounded' },
                ),
              ),
            ),
          ],
          { concurrency: 'unbounded' },
        ).pipe(Effect.map(([off, counts]) => LauncherMessage.Refined({ off, counts })))
    }),
  )
}

/**
 * The search takes the keys as the tab opens (owner round 34 item 8; DSH's new tab, Arc's, VS Code's Quick Open):
 * `autofocus` only counts on a page load, and a tab opened later draws its launcher into a page that already loaded.
 * A mount can run before its node joins the page, which takes no focus yet: one frame later it does.
 */
export const FocusSearch = Mount.make('LauncherFocusSearch', { args: {} }, (element: Element) =>
  (element.isConnected ? Effect.void : Effect.callback<void>(resume => void requestAnimationFrame(() => resume(Effect.void)))).pipe(
    Effect.map(() => {
      if (element instanceof HTMLElement) element.focus({ preventScroll: true })
      return Component.noop
    }),
  ),
)

const styles = {
  /** DSH's "Choose a view": one centred column, the search, then the views in two sections of comfortable rows. */
  page: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    width: '100%',
    height: '100%',
    marginInline: 'auto',
    overflowY: 'auto',
    paddingInline: 3,
    paddingTop: 5,
    paddingBottom: 4,
    color: 'fg',
    phone: { paddingInline: 1.5, paddingTop: 2, gap: 2 },
  }),
  head: css.class({ display: 'flex', flexDirection: 'column', gap: 2 }),
  title: css.class({ margin: 0, fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug', letterSpacing: 'display' }),
  searchBox: css.class({ position: 'relative', display: 'flex', alignItems: 'center', color: 'fg-subtle' }),
  searchGlyph: css.class({ position: 'absolute', left: '12px', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '40px',
    paddingLeft: 5,
    paddingRight: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '0', borderColor: 'accent' },
    phone: { height: '44px', fontSize: 'base' },
  }),
  sections: css.class({ display: 'flex', flexDirection: 'column', gap: 3 }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  sectionTitle: css.class({ margin: 0, paddingInline: 1, fontSize: 'sm', fontWeight: 'medium', color: 'fg-muted' }),
  grid: css.class({
    display: 'grid',
    // Two columns where they fit, one in a narrow pane (a sidebar, a stacked half): the pane decides, not the window.
    gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))',
    columnGap: 1,
    rowGap: 0.25,
    margin: 0,
    padding: 0,
    listStyle: 'none',
  }),
  entry: css.class({
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: '32px minmax(0, 1fr)',
    columnGap: 1.5,
    alignItems: 'center',
    width: '100%',
    minHeight: '56px',
    paddingInline: 1,
    paddingBlock: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { backgroundColor: 'bg-active' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: '56px' },
    // A sidebar-wide pane gives the text the glyph's room back (Raycast's and VS Code's quick pick list: a 16–20 px icon).
    paneTight: { gridTemplateColumns: '20px minmax(0, 1fr)', columnGap: 1 },
  }),
  glyph: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gridRow: 'span 2',
    width: '32px',
    height: '32px',
    borderRadius: 'md',
    paneTight: { width: '20px', height: '20px', backgroundColor: 'transparent' },
  }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  // The name and its count pill on one line, the pill right after the name.
  nameRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  name: css.class({ fontSize: 'md', fontWeight: 'medium', lineHeight: 'snug' }),
  // One line in a tight pane, as a quick pick's description: the whole text is the row's tooltip.
  line: css.class({
    color: 'fg-muted',
    fontSize: 'sm',
    lineHeight: 'snug',
    paneTight: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  }),
  empty: css.class({ margin: 0, paddingInline: 1, color: 'fg-muted', fontSize: 'sm' }),
  // The rows' shape before the page's list arrives (a first open, while its chunk loads): no pop-in, only the words.
  bar: css.class({ display: 'block', height: '10px', borderRadius: 'sm', backgroundColor: 'bg-muted' }),
}

const Model = Schema.Struct({
  views: Schema.Array(View),
  query: Schema.String,
  loaded: Schema.Boolean,
  /** Enter came before the list: the first match opens once it arrives. */
  pending: Schema.Boolean,
})
type Model = typeof Model.Type

/** The views the search keeps: every word in the name, the line or the declared keywords. */
const shown = (model: Model): ReadonlyArray<View> => {
  const words = model.query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  return model.views.filter(view => words.every(word => `${view.title} ${view.description ?? ''} ${view.keywords ?? ''}`.toLowerCase().includes(word)))
}

const Def = Html.component({ name: 'Launcher', model: Model, message: LauncherMessage, events: IslandEvents })

/** A pick replaces this tab with the view: the launcher was only the way there, on the focused thread when it shows one. */
const opened = (view: { readonly kind: string; readonly thread?: boolean | undefined }) => {
  const threadId = view.thread === true ? focusedThread.current() : ''
  return IslandEvents.OpenPanel({ kind: view.kind, params: threadId === '' ? {} : { threadId }, replace: true })
}

/** The new-thread page's kind: it leads the launcher as New thread, not as one view among the others. */
const newThreadKind = 'thread'

type Start = {
  readonly key: 'thread' | 'project'
  readonly title: string
  readonly description: string
  readonly icon: string
  readonly message: typeof LauncherMessage.Type
}

/** VS Code's empty editor group and Arc's new tab: what to start comes before where to go. */
const startEntries = (views: ReadonlyArray<View>): ReadonlyArray<Start> => [
  {
    key: 'thread',
    title: 'New thread',
    description: 'A conversation with an agent.',
    icon: views.find(view => view.kind === newThreadKind)?.icon ?? panelIcons.inbox,
    message: LauncherMessage.Picked({ kind: newThreadKind }),
  },
  { key: 'project', title: 'New project', description: 'Clone a repository to work in.', icon: panelIcons.branch, message: LauncherMessage.StartedProject() },
]

const startSection = Def.fragment((h, entries: ReadonlyArray<Start>) =>
  h.section
    .key('start')
    .attr('aria-label', 'Start')
    .class(styles.section)
    .children(
      h.ul.class(styles.grid).children(
        ...entries.map(entry =>
          h.li.key(entry.key).children(
            h.button
              .attr('type', 'button')
              .attr('data-launcher-start', entry.key)
              .class(styles.entry)
              .on('click', () => entry.message)
              .children(
                h.span.class(styles.glyph).attr('aria-hidden', 'true').children(h.span.class(entry.icon)),
                h.span.class(styles.text).children(h.span.class(styles.name).children(entry.title), h.span.class(styles.line).children(entry.description)),
              ),
          ),
        ),
      ),
    ),
)

const skeleton = Def.fragment(h =>
  h.section
    .key('skeleton')
    .attr('aria-hidden', 'true')
    .attr('data-launcher-skeleton', '')
    .class(styles.section)
    .children(
      h.h2.class(styles.sectionTitle).children('Views'),
      h.ul
        .class(styles.grid)
        .children(
          ...[0, 1, 2, 3, 4, 5].map(index =>
            h.li
              .key(`row-${index}`)
              .children(
                h.span
                  .class(styles.entry)
                  .children(
                    h.span.class(styles.glyph),
                    h.span
                      .class(styles.text)
                      .children(h.span.class(styles.bar).attr('style', 'width: 40%'), h.span.class(styles.bar).attr('style', 'width: 70%')),
                  ),
              ),
          ),
        ),
    ),
)

/** One section of views under its small title; a section the search empties is left out. */
const section = Def.fragment(
  (h, options: { readonly key: string; readonly title: string; readonly views: ReadonlyArray<View> }) =>
    options.views.length !== 0 &&
    h.section
      .key(options.key)
      .attr('aria-label', options.title)
      .class(styles.section)
      .children(
        h.h2.class(styles.sectionTitle).children(options.title),
        h.ul.class(styles.grid).children(
          ...options.views.map(view =>
            h.li.key(view.kind).children(
              h.button
                .attr('type', 'button')
                .attr('data-launcher-view', view.kind)
                .attr('data-tip', view.description ?? undefined)
                // The layout reads a press on it as a panel source and drags it over its drop targets (PP1); a click
                // still opens the view in this tab's place.
                .attr('data-grip', view.kind)
                .class(styles.entry, grabHandle)
                .on('click', () => LauncherMessage.Picked({ kind: view.kind }))
                .children(
                  h.span
                    .class(styles.glyph, viewToneClassOf({ id: view.kind, plugin: view.plugin }))
                    .attr('aria-hidden', 'true')
                    .children(h.span.class(view.icon ?? panelIcons.box)),
                  h.span
                    .class(styles.text)
                    .children(
                      h.span
                        .class(styles.nameRow)
                        .children(
                          h.span.class(styles.name).children(view.title),
                          !(view.count <= 0) &&
                            h.span
                              .class(CountBadge.pill)
                              .attr('data-launcher-count', view.kind)
                              .attr('data-tone', view.tone)
                              .attr('aria-label', `${view.count} waiting`)
                              .children(CountBadge.text(view.count)),
                        ),
                      view.description !== null && h.span.class(styles.line).children(view.description),
                    ),
                ),
            ),
          ),
        ),
      ),
)

export const LauncherNoDeps = Def.make({
  init: $ => $.set({ views: [], query: '', loaded: false, pending: false }).run(LoadViews.make()),
  update: {
    Loaded: ($, { views }) => {
      const next = $.evolve({ views, loaded: true, pending: false })
      const first = $.model.pending ? shown(next.model)[0] : undefined
      // The tab is replaced by the view the Enter named: nothing left to refine.
      return first === undefined ? next.run(Refine.make()) : next.emit(opened(first))
    },
    Refined: ($, { off, counts }) =>
      $.evolve({
        views: $.model.views.flatMap(view =>
          view.plugin !== null && off.includes(view.plugin) ? [] : [{ ...view, count: counts.find(each => each.kind === view.kind)?.count ?? view.count }],
        ),
      }),
    Typed: ($, { query }) => $.evolve({ query }),
    Picked: ($, { kind }) => $.evolve({}).emit(opened($.model.views.find(view => view.kind === kind) ?? { kind })),
    StartedProject: $ => $.evolve({}).emit(IslandEvents.OpenPanel({ kind: newThreadKind, params: { threadId: '', add: 'clone' }, replace: true })),
    Submitted: $ => {
      if (!$.model.loaded) return $.evolve({ pending: true })
      const first = shown($.model)[0]
      return first === undefined ? $.evolve({}) : $.evolve({}).emit(opened(first))
    },
  },
  view: (h, model) => {
    const views = shown(model)
    const words = model.query.trim().toLowerCase()
    const start = startEntries(model.views).filter(entry => `${entry.title} ${entry.description}`.toLowerCase().includes(words))
    const own = views.filter(view => view.plugin === null && view.kind !== newThreadKind)
    const plugins = views.filter(view => view.plugin !== null)
    return h.section
      .attr('data-launcher', '')
      .attr('aria-busy', String(!model.loaded))
      .class(styles.page)
      .children(
        h.div.class(styles.head).children(
          h.h1.class(styles.title).children('Choose a view'),
          h.div.class(styles.searchBox).children(
            h.span.attr('aria-hidden', 'true').class(`${styles.searchGlyph} ${panelIcons.search}`),
            h.input
              .attr('type', 'text')
              .attr('role', 'searchbox')
              .attr('data-launcher-search', '')
              .attr('aria-label', 'Search views')
              .attr('placeholder', 'Search views')
              .class(styles.search)
              .onMount(FocusSearch({}))
              .value(model.query)
              .on('input', ({ value }) => LauncherMessage.Typed({ query: value }))
              .on('keydown', ({ key }) => (key === 'Enter' ? LauncherMessage.Submitted() : undefined), { preventDefault: true }),
          ),
        ),
        !model.loaded && words === ''
          ? h.div.attr('data-launcher-views', '0').class(styles.sections).children(startSection(h, start), skeleton(h))
          : views.length === 0 && start.length === 0
            ? h.p
                .attr('data-launcher-empty', '')
                .class(styles.empty)
                .children(model.loaded ? 'No view matches the search' : 'Reading the views…')
            : h.div
                .attr('data-launcher-views', String(views.length))
                .class(styles.sections)
                .children(
                  start.length !== 0 && startSection(h, start),
                  section(h, { key: 'own', title: 'Views', views: own }),
                  section(h, { key: 'plugins', title: 'From plugins', views: plugins }),
                ),
      )
  },
})

/** The launcher on Effect UI: its read takes this instance's page list and connection (`local`). */
export const Launcher = LauncherNoDeps.pipe(
  Component.provide([LoadViews.layer.pipe(Layer.provide(PagePanels.layer)), Refine.layer.pipe(Layer.provide(PagePanels.layer))], { local: true }),
)

export default { component: Launcher, events: IslandEvents } satisfies IslandModule
