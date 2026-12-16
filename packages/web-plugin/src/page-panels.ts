import { Context, Layer, type Schema } from 'effect'

/**
 * The views this page can open in a tab, as the shell's layout registry knows them: its own and every enabled plugin's.
 * A plugin's view reads it (the new tab's launcher lists them) without the shell knowing that plugin, as `PageDialog`
 * gives it the page's dialog. The shell names the source once at boot; before that the list is empty.
 */
export interface OpenableView {
  /** The panel kind `IslandEvents.OpenPanel` opens. */
  readonly kind: string
  readonly title: string
  readonly description?: string | undefined
  /** The glyph's mask class, as the layout draws it on the kind's tab. */
  readonly icon?: string
  /** The plugin whose view it is; omitted for the shell's own. */
  readonly plugin?: string
  /** The words the view's registry entry declares beyond its title (`PanelKind.keywords`). */
  readonly keywords?: string
  /** The params the view reads (`PanelKind.params`): `threadId` fills from the focused thread when it is offered. */
  readonly params?: ReadonlyArray<string>
  /** Whether the view shows one thread, so the launcher opens it with the focused thread's id. */
  readonly thread?: boolean
  /** How many things wait in it (`PanelKind.badge`): the query whose answer holds the count, and where. */
  readonly badge?: {
    readonly operation: string
    readonly input?: Readonly<Record<string, Schema.Json>>
    readonly field?: string
    readonly tone?: 'accent' | 'danger'
  }
}

/** Where the list comes from: the shell's registry once it names it. */
interface ViewSource {
  views: () => Promise<ReadonlyArray<OpenableView>>
}

const source: ViewSource = { views: () => Promise.resolve([]) }

/** The page's list, and the one place the shell names where it comes from. */
export const pagePanels = {
  views: (): Promise<ReadonlyArray<OpenableView>> => source.views(),
  provide: (views: () => Promise<ReadonlyArray<OpenableView>>): void => {
    source.views = views
  },
}

export class PagePanels extends Context.Service<PagePanels, typeof pagePanels>()('notrecode/web/PagePanels') {
  /** The page's list, for a component that offers views: provided with its other Commands. */
  static readonly layer = Layer.succeed(PagePanels, pagePanels)
}
