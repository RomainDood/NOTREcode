/**
 * The views a menu of views offers (the rail `+` and the new tab's launcher), from the one registry both read.
 *
 * A kind that declares `threadId` (or sets it as its `instanceKey`) is a view of one thread: it is offered while a
 * thread is focused and opens on that thread, as `page.panel.open` and the palette do; with none focused it stays out
 * so it never opens blank. A kind that needs a value other than a thread (`needs: ['plugin']`) opens only from a row
 * that names the value and is never offered bare. The new-tab kind is the picker itself, not one of the views it lists.
 */

/** The fields of a registered panel kind the offers read. */
interface OfferablePanel {
  readonly id: string
  readonly title: string
  readonly description?: string | undefined
  readonly icon?: string | undefined
  readonly plugin?: string | undefined
  readonly keywords?: string | undefined
  readonly params?: ReadonlyArray<string> | undefined
  readonly needs?: ReadonlyArray<string> | undefined
  readonly instanceKey?: string | undefined
  readonly newTab?: boolean | undefined
}

/** Whether the kind reads a thread so a menu of views hands it the focused one. */
const readsThread = (kind: Pick<OfferablePanel, 'params' | 'needs'>): boolean =>
  kind.params?.includes('threadId') === true || kind.needs?.includes('threadId') === true

/** Whether the kind shows one thread: it reads `threadId` or is keyed by it. */
const needsThread = (kind: Pick<OfferablePanel, 'params' | 'needs' | 'instanceKey'>): boolean => readsThread(kind) || kind.instanceKey === 'threadId'

/** Whether the kind needs a value a menu of views cannot supply (`plugin` on the plugin detail view). */
const needsNamedValue = (kind: Pick<OfferablePanel, 'needs'>): boolean => (kind.needs ?? []).some(param => param !== 'threadId')

/**
 * Every view the rail `+` and the new tab's launcher offer, in registry order: the new-tab picker itself and kinds
 * needing a named value are left out, and a thread view is offered only while `threadId` names the focused thread.
 */
const panelOffers = <K extends OfferablePanel>(kinds: ReadonlyArray<K>, options: { readonly threadId?: string | undefined } = {}): ReadonlyArray<K> => {
  const threadId = options.threadId ?? ''
  return kinds.filter(kind => kind.newTab !== true && !needsNamedValue(kind) && (!needsThread(kind) || threadId !== ''))
}

/** The views the rail `+` can still add: the offers not already on that rail (already there ones list as checked rows). */
const railAddOffers = <K extends OfferablePanel>(
  kinds: ReadonlyArray<K>,
  options: { readonly threadId?: string | undefined; readonly onRail: ReadonlyArray<string> },
): ReadonlyArray<K> => panelOffers(kinds, options).filter(kind => !options.onRail.includes(kind.id))

/** The params a view opens with from a menu of views: its focused thread when it shows one, else none. */
const offerParams = (
  kind: Pick<OfferablePanel, 'params' | 'needs' | 'instanceKey'>,
  options: { readonly threadId?: string | undefined },
): Readonly<Record<string, string>> => {
  const threadId = options.threadId ?? ''
  return readsThread(kind) && threadId !== '' ? { threadId } : {}
}

/** The menu-offer policy both the rail `+` and the new tab's launcher read from the one registry. */
export class PanelOffers {
  static readonly of = panelOffers
  static readonly railAdd = railAddOffers
  static readonly params = offerParams
}
