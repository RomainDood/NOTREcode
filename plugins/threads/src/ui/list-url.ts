import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Queue, Schema, Stream } from 'effect'

/**
 * The views that follow the list's state (the list, and what other plugins draw beside it): a pick in one writes the
 * address with `pushState`, which fires no `popstate`, so the page's other views hear it here.
 */
const pickListeners = new Set<() => void>()
const picks: Stream.Stream<void> = Stream.callback<void>(queue => {
  const listener = () => Queue.offerUnsafe(queue, undefined)
  pickListeners.add(listener)
  return Effect.addFinalizer(() => Effect.sync(() => pickListeners.delete(listener)))
})

/** The thread list's order: newest first (the default), oldest first, or by title. */
export const ThreadSort = Schema.Literals(['recent', 'oldest', 'title'])
export type ThreadSort = typeof ThreadSort.Type

/**
 * Which threads the list draws (DSH's presets): every unarchived one (the default), the ones a turn works on, the
 * unread ones, the done ones, or the archived ones.
 */
export const ThreadFilter = Schema.Literals(['all', 'working', 'unread', 'done', 'archived'])
export type ThreadFilter = typeof ThreadFilter.Type

/** How the list groups its rows: DSH's state sections (the default), one group per project, one per machine, or none. */
export const ThreadGroup = Schema.Literals(['state', 'project', 'host', 'none'])
export type ThreadGroup = typeof ThreadGroup.Type

/**
 * The list's own URL state (`p.threads.q`, `.sort`, `.filter`, `.group`, `.project`): its search, order, preset,
 * grouping and project (`''` for every project), so a link, a reload and Back land on the same list.
 */
export const listUrl = PanelUrl.make({
  plugin: 'threads',
  fields: { q: Schema.String, sort: ThreadSort, filter: ThreadFilter, group: ThreadGroup, project: Schema.String },
  defaults: { q: '', sort: 'recent', filter: 'all', group: 'state', project: '' },
})

/** The list's URL state with every default filled in. */
export type ListUrlState = typeof listUrl.defaults

/**
 * The list is one per page (`multiple: false`) and draws its rows from its first `init`, before any Command could run,
 * so it reads and writes its panel-less names synchronously (`readShared`), through the same `PanelUrl` every plugin view declares.
 */
export class ListUrl {
  static read(): ListUrlState {
    return listUrl.readShared()
  }

  /**
   * `push` adds a history entry (a preset, a project), `replace` refines the current one (a keystroke in the search); a
   * default leaves the address bar.
   */
  static write(changes: Partial<ListUrlState>, mode: 'push' | 'replace' = 'replace'): void {
    listUrl.writeShared(changes, mode)
  }

  /**
   * Picks a project (`''` for every project) or a preset for every view that follows the list, the list included: a
   * history entry, as the list's own picker writes, then the views hear it through `changes`.
   */
  static pick(changes: Partial<Pick<ListUrlState, 'project' | 'filter'>>): void {
    listUrl.writeShared(changes, 'push')
    for (const listener of pickListeners) listener()
  }

  /** Back and Forward, and a project or a preset another view picked. */
  static readonly changes: Stream.Stream<unknown> = Stream.merge(listUrl.changes, picks)
}
