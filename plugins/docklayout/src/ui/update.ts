import { Command, Subscription } from '@effect/ui'
import { Duration, Effect, Layer, Match, Queue, Record, Schema, Stream } from 'effect'
import { stepGesture } from '../gesture.ts'
import { type GestureState, idleGesture, type PanelSource } from '../gesture-schema.ts'
import { documentVersion, LayoutDocument } from '../layout/document.ts'
import { Layouts } from '../layout/ops.ts'
import { Rail } from '../layout/rail.ts'
import { Rails } from '../layout/rail-ops.ts'
import { type DockSide, type DropTarget, emptyLayout, type Layout, minimumFraction, type Panel, type SplitNode } from '../layout/schema.ts'
import { describe, LayoutStore, type LayoutStoreFailure } from '../store.ts'
import { Bodies, type Registry } from './body.ts'
import { type GroupAction, type KeyCommand, LayoutMessage, type LayoutModel, layoutsMenu } from './model.ts'

/** The preset's `phone` condition: below it the layout shows one panel at a time with a switcher. */
const phoneQuery = '(max-width: 767px)'

/** The gap a revealed control keeps from its scroller's edge, so it never sits against the cut. */
const revealInset = 4

/**
 * Scrolls the control into view inside its own scroller, and only as far as it needs: a strip of tabs or a phone's
 * switcher moves, the page and the panel under it never do (`scrollIntoView` would move all three).
 */
const revealInside = (element: HTMLElement) => {
  const scroller = scrollableAround(element)
  if (scroller === undefined) return
  const bounds = scroller.getBoundingClientRect()
  const box = element.getBoundingClientRect()
  const nudge = (before: number, after: number) => (before < revealInset ? before - revealInset : after + revealInset)
  if (scroller.scrollWidth > scroller.clientWidth) {
    const over = nudge(box.left - bounds.left, box.right - bounds.right)
    if (over !== 0) scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollLeft + over, scroller.scrollWidth - scroller.clientWidth))
  }
  if (scroller.scrollHeight > scroller.clientHeight) {
    const over = nudge(box.top - bounds.top, box.bottom - bounds.bottom)
    if (over !== 0) scroller.scrollTop = Math.max(0, Math.min(scroller.scrollTop + over, scroller.scrollHeight - scroller.clientHeight))
  }
}

/** The nearest ancestor of a control that hides part of itself and scrolls: a tab strip, a rail, a switcher. */
const scrollableAround = (element: HTMLElement): HTMLElement | undefined => {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const hides = node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight
    if (!hides) continue
    const overflow = getComputedStyle(node)
    if (/auto|scroll/u.test(overflow.overflowX) || /auto|scroll/u.test(overflow.overflowY)) return node
  }
  return undefined
}

/**
 * Moves DOM focus to a selector; exported so a test can resolve the focus a tab activation runs. The control is
 * scrolled into view by hand (`preventScroll`): the browser's own reveal scrolls every ancestor, the page included.
 */
export const FocusSelector = Command.make('FocusSelector', { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.sync(() => {
    const element = document.querySelector(selector)
    if (element instanceof HTMLElement) {
      element.focus({ preventScroll: true })
      revealInside(element)
    }
    return LayoutMessage.FocusedElement()
  }),
)

/** Brings a control into view without taking the focus: a narrower window moves a strip's edge, not the keyboard. */
const RevealSelector = Command.make('RevealSelector', { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.sync(() => {
    const element = document.querySelector(selector)
    if (element instanceof HTMLElement) revealInside(element)
    return LayoutMessage.FocusedElement()
  }),
)

/**
 * The words for a store failure, per command: what failed, in the store's own words, then what the layout does now. A
 * store fails with a typed error, not prose, so a caller can `catchTag` one and the sentence lives here once instead of
 * in each store (`store.ts`, `browser-store.ts`); the two share it, so a dropped connection and a full quota read alike.
 */
export const storeNotices = {
  load: (error: LayoutStoreFailure) => `${describe(error)}. Showing the default layout.`,
  save: (error: LayoutStoreFailure) => `The layout was not saved: ${describe(error)}. It saves again with your next change.`,
  presetList: (error: LayoutStoreFailure) => `Presets are unavailable: ${describe(error)}. Reopen the menu.`,
  presetGet: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not applied: ${describe(error)}. Nothing moved.`,
  presetSave: (error: LayoutStoreFailure, name: string) => `The layout was not saved as ${name}: ${describe(error)}. Try another name.`,
  presetLeave: (error: LayoutStoreFailure, name: string) =>
    `The layout ${name} was not saved before switching: ${describe(error)}. Nothing moved; switch again.`,
  presetRename: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not renamed: ${describe(error)}. Its old name still works.`,
  presetRemove: (error: LayoutStoreFailure, name: string) => `The layout ${name} was not deleted: ${describe(error)}. Try again from the layout chip.`,
}

export class LoadLayout extends Command.Service<LoadLayout>()('notrecode/docklayout/LoadLayout', { args: {}, success: LayoutMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return () =>
        store.load.pipe(
          Effect.map(document => LayoutMessage.Restored({ document, notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.Restored({ document: null, notice: storeNotices.load(error) }))),
        )
    }),
  )
}

export class SaveLayout extends Command.Service<SaveLayout>()('notrecode/docklayout/SaveLayout', {
  args: { revision: Schema.Int, document: LayoutDocument },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ revision, document }: { readonly revision: number; readonly document: LayoutDocument }) =>
        store.save(document).pipe(
          Effect.as(LayoutMessage.Saved({ revision })),
          Effect.catch(error => Effect.succeed(LayoutMessage.SaveFailed({ message: storeNotices.save(error) }))),
        )
    }),
  )
}

/** The layouts menu's name field, focused as the form opens (Save as new layout…, Rename…). */
const presetNameField = '[data-wb-preset-name]'

const noPresets = 'This page keeps no named layouts.'

/** Saved layouts in name order: the menu lists them so, and Ctrl+Alt+1…9 counts them so. */
export const byName = <P extends { readonly name: string }>(presets: ReadonlyArray<P>) => presets.toSorted((a, b) => a.name.localeCompare(b.name))

export class LoadPresets extends Command.Service<LoadPresets>()('notrecode/docklayout/LoadPresets', { args: {}, success: LayoutMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return () => {
        if (store.presets === undefined) return Effect.succeed(LayoutMessage.LoadedPresets({ presets: [] }))
        return store.presets.list.pipe(
          Effect.map(presets =>
            LayoutMessage.LoadedPresets({
              presets: byName(presets).map(preset =>
                preset.shape === undefined ? { name: preset.name, panels: preset.panels } : { name: preset.name, panels: preset.panels, shape: preset.shape },
              ),
            }),
          ),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetList(error) }))),
        )
      }
    }),
  )
}

export class SavePreset extends Command.Service<SavePreset>()('notrecode/docklayout/SavePreset', {
  args: { name: Schema.String, document: LayoutDocument },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ name, document }: { readonly name: string; readonly document: LayoutDocument }) => {
        if (store.presets === undefined) return Effect.succeed(LayoutMessage.PresetDone({ notice: noPresets }))
        return store.presets.save(name, document).pipe(
          Effect.as(LayoutMessage.PresetDone({ notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetSave(error, name) }))),
        )
      }
    }),
  )
}

/** The named layout a switch leaves, with the arrangement to keep in it. */
const Leave = Schema.Struct({ name: Schema.String, document: LayoutDocument })

export class ApplyPreset extends Command.Service<ApplyPreset>()('notrecode/docklayout/ApplyPreset', {
  args: { name: Schema.String, index: Schema.optionalKey(Schema.Int), leave: Schema.optionalKey(Leave) },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return (args: { readonly name: string; readonly index?: number; readonly leave?: typeof Leave.Type }) =>
        Effect.gen(function* () {
          const presets = store.presets
          if (presets === undefined) return LayoutMessage.PresetDone({ notice: noPresets })
          // Saved before the next one is read: switching back to the layout left finds what was left in it.
          const left = args.leave
          if (left !== undefined) {
            const unsaved = yield* presets.save(left.name, left.document).pipe(
              Effect.as(undefined),
              Effect.catch(error => Effect.succeed(storeNotices.presetLeave(error, left.name))),
            )
            if (unsaved !== undefined) return LayoutMessage.PresetDone({ notice: unsaved })
          }
          // By place: the nth saved layout in name order, or why there is none.
          const name = args.index === undefined ? args.name : (byName(yield* presets.list)[args.index - 1]?.name ?? '')

          if (name === '') return LayoutMessage.PresetDone({ notice: `No saved layout ${args.index ?? ''}: save one with the layout chip in the status bar.` })
          return LayoutMessage.AppliedDocument({ document: yield* presets.get(name), preset: name })
        }).pipe(Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetGet(error, args.name) }))))
    }),
  )
}

/** Rename…: saved under the new name first, then the old name removed, so a failure in between loses nothing. */
export class RenamePreset extends Command.Service<RenamePreset>()('notrecode/docklayout/RenamePreset', {
  args: { from: Schema.String, to: Schema.String },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ from, to }: { readonly from: string; readonly to: string }) => {
        const presets = store.presets
        if (presets === undefined) return Effect.succeed(LayoutMessage.PresetDone({ notice: noPresets }))
        return presets.get(from).pipe(
          Effect.flatMap(document => presets.save(to, document)),
          Effect.andThen(presets.remove(from)),
          Effect.as(LayoutMessage.PresetDone({ notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetRename(error, from) }))),
        )
      }
    }),
  )
}

export class RemovePreset extends Command.Service<RemovePreset>()('notrecode/docklayout/RemovePreset', {
  args: { name: Schema.String },
  success: LayoutMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* LayoutStore

      return ({ name }: { readonly name: string }) => {
        if (store.presets === undefined) return Effect.succeed(LayoutMessage.PresetDone({ notice: noPresets }))
        return store.presets.remove(name).pipe(
          Effect.as(LayoutMessage.PresetDone({ notice: '' })),
          Effect.catch(error => Effect.succeed(LayoutMessage.PresetDone({ notice: storeNotices.presetRemove(error, name) }))),
        )
      }
    }),
  )
}

/** The store Commands' implementations over the page's `LayoutStore`, for the root to provide. */
export const layoutCommands = Layer.mergeAll(
  LoadLayout.layer,
  SaveLayout.layer,
  LoadPresets.layer,
  SavePreset.layer,
  ApplyPreset.layer,
  RenamePreset.layer,
  RemovePreset.layer,
)

type LayoutCommands = LoadLayout | SaveLayout | LoadPresets | SavePreset | ApplyPreset | RenamePreset | RemovePreset

export interface LayoutStep {
  readonly model: LayoutModel
  readonly commands: ReadonlyArray<Command.Command<LayoutMessage, LayoutCommands>>
}

/** The persisted document: a body keeps its own state, so the layout writes none. */
/** What a preset holds: the arrangement alone. */
const documentOf = (model: { readonly layout: Layout }): LayoutDocument => ({ version: documentVersion, layout: model.layout, states: {} })
/** What a device saves: the arrangement and the named layout it shows. */
const deviceDocumentOf = (model: { readonly layout: Layout; readonly preset: string | null }): LayoutDocument =>
  model.preset === null ? documentOf(model) : { ...documentOf(model), preset: model.preset }

/**
 * The control that shows a panel: a strip's tab, or a phone's switcher item (a phone draws no tabs at all, so focusing
 * the tab there would leave the keyboard where it was).
 */
const tabSelector = (panel: string, phone: boolean) => (phone ? `[data-wb-switch="${panel}"]` : `[data-wb-tab="${panel}"]`)

/**
 * A dock's width resize and its stacked groups' resize ride the splitter gesture under negative paths, so the FSM needs
 * no second resize state.
 */
const dockPath = { left: [-1], right: [-2] } as const
const dockStackPath = { left: [-3], right: [-4] } as const
const bottomPath = [-5] as const
const isBottomPath = (path: ReadonlyArray<number>) => path[0] === bottomPath[0]
const sideOfPath = (path: ReadonlyArray<number>, paths: { readonly left: readonly [number]; readonly right: readonly [number] }): DockSide | undefined => {
  if (path[0] === paths.left[0]) return 'left'
  return path[0] === paths.right[0] ? 'right' : undefined
}
const dockOfPath = (path: ReadonlyArray<number>) => sideOfPath(path, dockPath)
const dockStackOfPath = (path: ReadonlyArray<number>) => sideOfPath(path, dockStackPath)

const callbackStream = <A>(register: (emit: (value: A) => void) => () => void): Stream.Stream<A> =>
  Stream.callback<A>(queue =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => register(value => Queue.offerUnsafe(queue, value))),
        unregister => Effect.sync(unregister),
      )
      return yield* Effect.never
    }),
  )

const mediaChanges = (query: string) =>
  callbackStream<boolean>(emit => {
    const list = window.matchMedia(query)
    const listener = (event: MediaQueryListEvent) => emit(event.matches)
    emit(list.matches)
    list.addEventListener('change', listener)
    return () => list.removeEventListener('change', listener)
  })

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null)

/**
 * The layout's keyboard commands, from the document: never while typing in a field (the composer keeps Enter,
 * ⌘Enter and Escape), never on ⌘ (⌘K stays the shell's). Escape closes an open layout menu. The listener is on from
 * the start while the key table loads lazily: a press made before the table arrives waits for it instead of being lost.
 */
const keyCommands = (dependencies: { readonly menuOpen: boolean; readonly zen: boolean; readonly closing: boolean }): Stream.Stream<LayoutMessage> =>
  Stream.callback<LayoutMessage>(queue =>
    Effect.gen(function* () {
      const early: Array<KeyboardEvent> = []
      let keys: typeof import('../keys.ts') | undefined
      const emit = (message: LayoutMessage) => Queue.offerUnsafe(queue, message)
      const listener = (event: KeyboardEvent) => {
        if (event.defaultPrevented || editable(event.target)) return
        if (event.key === 'Escape' && dependencies.closing) {
          event.preventDefault()
          emit(LayoutMessage.CancelledClose())
          return
        }
        if (event.key === 'Escape' && dependencies.zen && !dependencies.menuOpen) {
          event.preventDefault()
          emit(LayoutMessage.Pressed({ command: 'zen' }))
          return
        }
        if (event.key === 'Escape' && dependencies.menuOpen) {
          event.preventDefault()
          emit(LayoutMessage.ToggledMenu({ menu: null }))
          return
        }
        if (keys === undefined) {
          early.push(event)
          return
        }
        const command = keys.commandFor(event.code, event)
        const index = keys.KeyHints.layoutIndex(event.code, event)
        if (command === undefined && index === undefined) return
        event.preventDefault()
        emit(command === undefined ? LayoutMessage.ChosePreset({ name: '', index: index ?? 1 }) : LayoutMessage.Pressed({ command }))
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => document.addEventListener('keydown', listener)),
        () => Effect.sync(() => document.removeEventListener('keydown', listener)),
      )
      keys = yield* Effect.promise(() => import('../keys.ts'))
      for (const event of early) listener(event)
      return yield* Effect.never
    }),
  )

/**
 * Pointer events while a gesture runs; the drop-target reading loads with the first gesture. The listeners attach
 * before it loads, so a first drag's moves wait for it, in order with the release, instead of landing before anything
 * listens.
 */
const pointerMessages = (dependencies: { readonly value: GestureState; readonly path: string }): Stream.Stream<LayoutMessage> => {
  if (dependencies.value === 'idle') return Stream.empty
  const path = dependencies.path === '' ? [] : dependencies.path.split('.').map(Number)
  const tracking = dependencies.value === 'pressed' || dependencies.value === 'dragging'
  const loadDom = Effect.promise(() => import('../dom.ts'))
  const moved = (event: PointerEvent) =>
    loadDom.pipe(
      Effect.map(dom => {
        const size = dom.LayoutDom.rootSize()
        const dockReach = dependencies.value === 'resizing' ? dom.LayoutDom.dockReach(path) : undefined
        return LayoutMessage.PointerMoved({
          x: event.clientX,
          y: event.clientY,
          target: tracking ? dom.LayoutDom.dropTargetAt(event.clientX, event.clientY) : null,
          extent: dependencies.value === 'resizing' ? dom.LayoutDom.branchExtent(path) : 0,
          width: size.width,
          height: size.height,
          copy: tracking && dom.LayoutDom.copyHeld(event),
          ...(dockReach === undefined ? {} : { dockReach }),
        })
      }),
    )
  const copyKeys = Stream.merge(Stream.fromEventListener<KeyboardEvent>(document, 'keydown'), Stream.fromEventListener<KeyboardEvent>(document, 'keyup')).pipe(
    Stream.filter(event => tracking && (event.key === 'Meta' || event.key === 'Control')),
    Stream.map(event => Effect.map(loadDom, loaded => LayoutMessage.ChangedDragCopy({ copy: loaded.LayoutDom.copyHeld(event) }))),
  )
  // These listeners attach once the press reached the layout, which a quick click's pointerup can beat: a move with no
  // button held, or the click itself, ends a press that never became a drag.
  const released = (event: PointerEvent) => dependencies.value === 'pressed' && event.buttons === 0
  const moves = Stream.fromEventListener<PointerEvent>(document, 'pointermove').pipe(
    Stream.map(event => (released(event) ? Effect.succeed(LayoutMessage.PointerReleased()) : moved(event))),
  )
  const clicks = Stream.fromEventListener(document, 'click').pipe(Stream.filter(() => dependencies.value === 'pressed'))
  const releases = Stream.mergeAll([Stream.fromEventListener(document, 'pointerup'), Stream.fromEventListener(window, 'blur'), clicks], {
    concurrency: 3,
  }).pipe(Stream.map(() => Effect.succeed(LayoutMessage.PointerReleased())))
  const cancels = Stream.merge(
    Stream.fromEventListener(document, 'pointercancel'),
    Stream.fromEventListener<KeyboardEvent>(document, 'keydown').pipe(Stream.filter(event => event.key === 'Escape')),
  ).pipe(Stream.map(() => Effect.succeed(LayoutMessage.GestureCancelled())))
  const streams: ReadonlyArray<Stream.Stream<Effect.Effect<LayoutMessage>>> = [moves, releases, cancels, copyKeys]
  return Stream.mergeAll(streams, { concurrency: streams.length }).pipe(Stream.mapEffect(message => message))
}

/**
 * Zen stays while its panel is open and the shown panel is it or unchanged (a retargeted thread); opening or showing
 * another panel leaves it.
 */
const stillZen = (model: LayoutModel, layout: Layout): string | null => {
  if (model.zen === null || layout.panels[model.zen] === undefined) return null
  const shown = Layouts.activePanel(layout)?.id
  return shown === model.zen || shown === Layouts.activePanel(model.layout)?.id ? model.zen : null
}

/** The shown panel goes first, after the one shown before it, so a first switch already has a way back; closed ones drop. */
const remember = (recent: ReadonlyArray<string>, before: string | undefined, after: string | undefined, layout: Layout) =>
  [after, before, ...recent]
    .filter((id): id is string => id !== undefined && layout.panels[id] !== undefined)
    .filter((id, index, all) => all.indexOf(id) === index)
    .slice(0, 16)

const branchAt = (root: SplitNode | null, path: ReadonlyArray<number>) => {
  const node = path.reduce<SplitNode | null>((current, index) => (current?._tag === 'Branch' ? (current.children[index]?.node ?? null) : null), root)
  return node?._tag === 'Branch' ? node : undefined
}

const branchSizes = (layout: Layout, path: ReadonlyArray<number>): ReadonlyArray<number> => branchAt(layout.root, path)?.children.map(child => child.size) ?? []

/**
 * A panel the person cannot see now: a background tab, or one in the hidden bottom panel or a collapsed side dock. A
 * closed panel is out of sight too, but nothing marks it (`alerts` keeps open panels only).
 */
const outOfSight = (layout: Layout, panel: string): boolean => {
  const group = Object.values(layout.groups).find(each => each.panels.includes(panel))
  if (group === undefined) return false
  if (group.active !== panel) return true
  const bottom = Layouts.bottomOf(layout)
  if (bottom.group === group.id) return bottom.collapsed
  const docks = Layouts.docksOf(layout)
  return [docks.left, docks.right].some(dock => dock.group === group.id && dock.collapsed)
}

/** The menu key of a rail folder's popover: `folder:<folder id>`. */
const folderMenu = 'folder:'

/** A rail folder's stored name (`''` until renamed), or `undefined` when no dock holds the folder. */
const folderName = (layout: Layout, folder: string): string | undefined => {
  const docks = Layouts.docksOf(layout)
  return [...Rail.foldersOf(docks.left), ...Rail.foldersOf(docks.right)].find(each => each.id === folder)?.name
}

/** A panel dragged in from outside and where it would land. */
export interface SourceDrop {
  readonly source: PanelSource
  readonly to: DropTarget
}

/**
 * The outside panel `message` drops, and where: a release while one is dragged over a target. A host reads it before
 * handing the message on, to open the panel through its own command; the layout alone opens it the same way.
 */
const droppedSource = (model: LayoutModel, message: LayoutMessage): SourceDrop | undefined => {
  const context = model.gesture.context
  if (message._tag !== 'PointerReleased' || model.gesture.value !== 'dragging' || context.source === null || context.target === null) return undefined
  return { source: context.source, to: context.target }
}

/** The `OpenedPanel` a drop is: a new tab at the target, or the open instance moved there. */
const openingAt = (drop: SourceDrop): Opened => {
  const fields = { kind: drop.source.kind, params: drop.source.params, to: drop.to, move: true }
  return LayoutMessage.OpenedPanel(drop.source.title === undefined ? fields : { ...fields, title: drop.source.title })
}

export interface LayoutPartOptions<R> {
  readonly registry: Registry<R>
  /** What a device with no saved layout (and Reset) shows. Default: nothing open. */
  readonly defaultDocument?: () => LayoutDocument
  /** Milliseconds a change waits before it is saved; later changes restart the wait. Default 400. */
  readonly saveDelay?: number
  /** Every restored or applied layout passes through it before it is shown (see `LayoutOptions.upgrade`). */
  readonly upgrade?: (layout: Layout) => Layout
  /** What a strip's `+` opens in its group (`RequestedNewTab`). Default: nothing, for a host that answers the `+` itself. */
  readonly newTab?: { readonly kind: string; readonly params: Panel['params'] }
  /**
   * Asked before a body that failed to load says so: `retry` loads it once more, `reloading` keeps it loading because the
   * host is about to reload the page (its build changed under it). Default: the failure shows at once.
   */
  readonly recoverLoad?: (() => Effect.Effect<'retry' | 'reloading'>) | undefined
}

type Opened = Extract<LayoutMessage, { readonly _tag: 'OpenedPanel' }>
type Moved = Extract<LayoutMessage, { readonly _tag: 'PointerMoved' }>

/**
 * The layout part (`plans/30-effect-ui.md` §6): `layoutInit`, `layoutUpdate` and `layoutSubscriptions`, the
 * Foldkit `update.ts` and the Commands and Subscriptions of `panels.ts` on Effect UI. The root holds the Model and
 * wraps the Commands (`Command.map`) and the Subscriptions (`wrap`) into its own messages.
 */
export const makeLayoutPart = <R>(options: LayoutPartOptions<R>) => {
  const registry = options.registry
  const defaultDocument = options.defaultDocument ?? (() => documentOf({ layout: emptyLayout }))
  const upgrade = options.upgrade ?? ((layout: Layout) => layout)
  const saveDelay = Duration.millis(options.saveDelay ?? 400)

  const recoverLoad = options.recoverLoad
  const LoadBody = Command.make('LoadBody', { args: { key: Schema.String } }, ({ key }) => {
    const load = Effect.tryPromise(() => registry.load(key))
    const recovered =
      recoverLoad === undefined
        ? load
        : load.pipe(
            Effect.catch(error =>
              Effect.flatMap(recoverLoad(), outcome => (outcome === 'reloading' ? Effect.never : Effect.tryPromise(() => registry.load(key)))).pipe(
                Effect.catch(() => Effect.fail(error)),
              ),
            ),
          )
    return recovered.pipe(
      Effect.map(body =>
        body === undefined ? LayoutMessage.FailedBody({ key, message: `nothing is registered under ${key}` }) : LayoutMessage.LoadedBody({ key }),
      ),
      Effect.catch(error => Effect.succeed(LayoutMessage.FailedBody({ key, message: String(error.cause) }))),
    )
  })

  /** The Model before the saved layout is read: the default arrangement, nothing loaded, not yet restored. */
  const layoutInit = (): LayoutStep => ({
    model: {
      layout: defaultDocument().layout,
      loaded: [],
      failed: {},
      gesture: idleGesture,
      phone: false,
      menu: null,
      restored: false,
      revision: 0,
      saved: 0,
      notice: '',
      kinds: registry.version(),
      presets: [],
      presetName: '',
      presetForm: null,
      preset: null,
      mainGroup: null,
      recent: [],
      zen: null,
      alerts: [],
      prompts: {},
      closing: null,
      menuText: '',
      dropped: null,
      maxTabs: 8,
    },
    commands: [LoadLayout.make()],
  })

  const step = (model: LayoutModel, commands: LayoutStep['commands'] = []): LayoutStep => ({ model, commands })

  /** A layout change worth saving: bumps the revision the save subscription debounces on. */
  const commit = (model: LayoutModel, layout: Layout, commands: LayoutStep['commands'] = []): LayoutStep =>
    layout === model.layout
      ? step(model, commands)
      : step(
          {
            ...model,
            layout,
            revision: model.revision + 1,
            mainGroup: layout.active !== null && Layouts.mainGroups(layout).includes(layout.active) ? layout.active : model.mainGroup,
            recent: remember(model.recent, Layouts.activePanel(model.layout)?.id, Layouts.activePanel(layout)?.id, layout),
            zen: stillZen(model, layout),
            alerts: model.alerts.filter(panel => outOfSight(layout, panel)),
            prompts: Record.filter(model.prompts, (_question, panel) => layout.panels[panel] !== undefined),
          },
          commands,
        )

  /**
   * A change that closes panels, unless one of them says closing costs something (`prompts`): then nothing closes yet
   * and the question shows, naming every panel the change closes, which Close closes (VS Code, iTerm).
   */
  const closeAsking = (model: LayoutModel, layout: Layout, commands: LayoutStep['commands'] = []): LayoutStep => {
    const closed = Object.keys(model.layout.panels).filter(panel => layout.panels[panel] === undefined)
    const asked = closed.flatMap(panel => {
      const question = model.prompts[panel]
      return question === undefined ? [] : [question]
    })[0]
    if (asked === undefined) return commit(model, layout, commands)
    return step({ ...model, menu: null, closing: { panels: closed, question: asked } })
  }

  /** Where a panel opened without a target goes: the focused group, or the main area when a dock or nothing has focus. */
  const openTarget = (model: LayoutModel): string | undefined => {
    const active = model.layout.active
    const main = Layouts.mainGroups(model.layout)
    if (active !== null && Layouts.dockOf(model.layout, active) === undefined) return active
    return model.mainGroup !== null && main.includes(model.mainGroup) ? model.mainGroup : main[0]
  }

  /** Zen shows one panel alone: the given group's, else the main area's focused one. Leaving focuses its tab again. */
  const toggleZen = (model: LayoutModel, group?: string): LayoutStep => {
    if (model.zen !== null) return step({ ...model, zen: null }, [FocusSelector.make({ selector: tabSelector(model.zen, model.phone) })])
    const into = group ?? openTarget(model)
    const panel = into === undefined ? undefined : model.layout.groups[into]?.active
    return panel === undefined ? step(model) : step({ ...model, zen: panel, menu: null })
  }

  /** Which open panel this one duplicates: its kind when single-instance, else its kind and instance key; a copy none. */
  const identity = (panel: Pick<Panel, 'kind' | 'params' | 'copy'>): string | undefined => {
    if (panel.copy === true) return undefined
    const kind = registry.kind(panel.kind)
    if (kind?.multiple === false) return panel.kind
    const key = Bodies.instanceKeyOf(kind, panel.params)
    return key === undefined ? undefined : `${panel.kind}/${key}`
  }

  /** A layout from storage, a preset or an older build can hold a second instance of a single-instance kind or key: later copies close. */
  const singleInstances = (layout: Layout): Layout => {
    const seen = new Set<string>()
    return Layouts.panelOrder(layout).reduce((next, panel) => {
      const id = identity(panel)
      if (id === undefined) return next
      if (seen.has(id)) return Layouts.closePanel(next, { panel: panel.id })
      seen.add(id)
      return next
    }, layout)
  }

  const focusActiveTab = (model: LayoutModel, layout: Layout) => {
    const panel = Layouts.activePanel(layout)
    return panel === undefined ? [] : [FocusSelector.make({ selector: tabSelector(panel.id, model.phone) })]
  }

  const keyCommand = (layout: Layout, command: KeyCommand): Layout => {
    switch (command) {
      case 'focusNext':
        return Layouts.focusAdjacent(layout, { step: 1 })
      case 'focusPrevious':
        return Layouts.focusAdjacent(layout, { step: -1 })
      case 'nextTab':
        return Layouts.cycleTab(layout, { step: 1 })
      case 'previousTab':
        return Layouts.cycleTab(layout, { step: -1 })
      case 'splitRight':
      case 'moveRight':
        return Layouts.splitActive(layout, { edge: 'right' })
      case 'splitDown':
      case 'moveDown':
        return Layouts.splitActive(layout, { edge: 'bottom' })
      case 'moveLeft':
        return Layouts.splitActive(layout, { edge: 'left' })
      case 'moveUp':
        return Layouts.splitActive(layout, { edge: 'top' })
      case 'closeTab': {
        const panel = Layouts.activePanel(layout)
        return panel === undefined ? layout : Layouts.closePanel(layout, { panel: panel.id })
      }
      case 'maximize':
        return layout.active === null ? layout : Layouts.toggleMaximize(layout, { group: layout.active })
      case 'float':
        if (layout.active === null) return layout
        return Layouts.isFloating(layout, layout.active)
          ? Layouts.dockGroup(layout, { group: layout.active })
          : Layouts.floatGroup(layout, { group: layout.active })
      case 'toggleLeft':
        return Layouts.toggleDock(layout, { side: 'left' })
      case 'toggleRight':
        return Layouts.toggleDock(layout, { side: 'right' })
      case 'toggleBottom':
        return Layouts.toggleBottom(layout, {})
      case 'zen':
        return layout
    }
  }

  /** Moves a group's shown tab into a dock or out of one into the split tree (the menu's keyboard way to do a drag). */
  const moveShown = (layout: Layout, group: string, action: 'toLeft' | 'toRight' | 'toBottom' | 'toMain'): Layout => {
    const panel = layout.groups[group]?.active
    if (panel === undefined) return layout
    if (action === 'toMain') return Layouts.movePanel(layout, { panel, to: { _tag: 'Root', edge: 'right' } })
    if (action === 'toBottom') {
      const bottom = Layouts.bottomOf(layout).group
      return Layouts.movePanel(layout, { panel, to: { _tag: 'Bottom', index: bottom === null ? 0 : (layout.groups[bottom]?.panels.length ?? 0) } })
    }
    const side = action === 'toLeft' ? 'left' : 'right'
    const dockGroup = Layouts.docksOf(layout)[side].group
    const index = dockGroup === null ? 0 : (layout.groups[dockGroup]?.panels.length ?? 0)
    return Layouts.movePanel(layout, { panel, to: { _tag: 'Dock', side, index } })
  }

  const fallbackTarget = (into: string | undefined): DropTarget => (into === undefined ? { _tag: 'Root', edge: 'right' } : { _tag: 'Center', group: into })

  /** A group menu's action: closing, moving the shown tab, docking, or the key command of the same name on that group. */
  const groupAction = (layout: Layout, group: string, action: Exclude<GroupAction, 'zen' | 'openCopy'>): Layout => {
    if (action === 'close') return Layouts.closeGroup(layout, { group })
    if (action === 'toLeft' || action === 'toRight' || action === 'toBottom' || action === 'toMain') return moveShown(layout, group, action)
    if (action === 'dock') return Layouts.dockGroup(layout, { group })
    return keyCommand(Layouts.focusGroup(layout, { group }), action)
  }

  /**
   * Beyond `web.maxTabs`, the main area's oldest tab closes: a preview tab first, then an unpinned kept tab, then a
   * pinned one (least recent use first). Never the tab just opened, never one that asks before it closes.
   */
  const evict = (model: LayoutModel, layout: Layout, opened: string): Layout => {
    const leastRecent = (candidates: ReadonlyArray<string>): string | undefined => {
      const at = (id: string) => {
        const index = model.recent.indexOf(id)
        return index === -1 ? Number.MAX_SAFE_INTEGER : index
      }
      return [...candidates].sort((a, b) => at(b) - at(a))[0]
    }
    let next = layout
    for (;;) {
      const main = new Set(Layouts.mainGroups(next).flatMap(group => next.groups[group]?.panels ?? []))
      const ids = Layouts.panelOrder(next)
        .map(panel => panel.id)
        .filter(id => next.panels[id] !== undefined && main.has(id))
      if (ids.length <= model.maxTabs) return next
      const candidates = ids.filter(id => id !== opened && model.prompts[id] === undefined)
      const previews = candidates.filter(id => next.panels[id]?.preview === true)
      const unpinned = candidates.filter(id => next.panels[id]?.preview !== true && next.panels[id]?.pinned !== true)
      const pinned = candidates.filter(id => next.panels[id]?.pinned === true)
      const victim = leastRecent(previews) ?? leastRecent(unpinned) ?? leastRecent(pinned)
      if (victim === undefined) return next
      next = Layouts.closePanel(next, { panel: victim })
    }
  }

  /**
   * Opening a kind that is single-instance, or an instance whose key is already open, focuses the open panel; a kind that
   * `retargets` also gives it the opener's params. A `preview` open lands in the focused group's preview tab (VS Code):
   * an existing preview tab of the kind takes the instance, a `replace` target of the kind becomes the preview tab, else
   * a new preview tab opens. A phone has one tab visible, so it keeps its replace behaviour and opens no preview.
   */
  const open = (opened: LayoutModel, message: Opened): LayoutStep => {
    // Chosen from a group's menu: the menu closes like after any of its actions.
    const model = opened.menu === null ? opened : { ...opened, menu: null }
    const key = identity(message)
    const existing = key === undefined ? undefined : Object.values(model.layout.panels).find(panel => identity(panel) === key)
    const moved =
      existing === undefined || message.to === undefined || message.move !== true
        ? model.layout
        : Layouts.movePanel(model.layout, { panel: existing.id, to: message.to })
    if (existing !== undefined) {
      // An open naming params goes there, as a Linear link navigates the open view: the palette's Backlog row opens the
      // one board on its item; one with none only shows the panel. A kind that `retargets` merges them over its own and
      // counts the reopen, so even an open naming nothing new mounts it again (a preview's Reload). A background open
      // keeps the current tab and focus where they are (Cmd/Ctrl-click on a link to what is already open).
      if (message.background === true) return commit(model, model.layout)
      const kept = message.preview !== true && existing.preview === true ? Layouts.keepPanel(moved, { panel: existing.id }) : moved
      const merges = registry.kind(existing.kind)?.retargets === true
      const reopened = Number(existing.params['reopened'] ?? 0) + 1
      const params = merges ? { ...existing.params, ...message.params, reopened } : message.params
      const retarget = merges || (Object.keys(params).length > 0 && JSON.stringify(existing.params) !== JSON.stringify(params))
      const shown = retarget ? Layouts.retargetPanel(kept, { panel: existing.id, params }) : kept
      return commit(model, Layouts.activatePanel(shown, { panel: existing.id }), [FocusSelector.make({ selector: tabSelector(existing.id, model.phone) })])
    }
    const into = openTarget(model)
    const aside = message.beside === true && !model.phone && into !== undefined ? into : undefined
    const destination = message.to ?? (aside === undefined ? undefined : { _tag: 'Edge' as const, group: aside, edge: 'right' as const })
    const group = into === undefined ? undefined : model.layout.groups[into]
    const focused = group === undefined ? undefined : model.layout.panels[group.active]
    const target = message.panel === undefined ? (message.replace === true ? focused : undefined) : model.layout.panels[message.panel]
    if (message.preview === true && !model.phone) {
      const previewTab = group?.panels.map(id => model.layout.panels[id]).find(panel => panel?.preview === true && panel.pinned !== true)
      if (previewTab?.kind === message.kind)
        return commit(
          model,
          Layouts.activatePanel(
            Layouts.retargetPanel(
              model.layout,
              message.title === undefined
                ? { panel: previewTab.id, params: message.params }
                : { panel: previewTab.id, params: message.params, title: message.title },
            ),
            { panel: previewTab.id },
          ),
        )
      if (message.replace === true && target?.kind === message.kind && target.pinned !== true)
        return commit(
          model,
          Layouts.activatePanel(
            Layouts.retargetPanel(
              model.layout,
              message.title === undefined
                ? { panel: target.id, params: message.params, preview: true }
                : { panel: target.id, params: message.params, title: message.title, preview: true },
            ),
            { panel: target.id },
          ),
        )
      const previewId = Layouts.nextPanelId(model.layout)
      const previewPlaced = { kind: message.kind, params: message.params, to: destination ?? fallbackTarget(into), preview: true }
      const previewLayout = Layouts.openPanel(model.layout, message.title === undefined ? previewPlaced : { ...previewPlaced, title: message.title })
      return commit(model, evict(model, previewLayout, previewId), [FocusSelector.make({ selector: tabSelector(previewId, model.phone) })])
    }
    // A pinned tab is never retargeted (a browser's pinned tab, VS Code's pinned editor): another thread opens in a
    // tab of its own instead, leaving the pinned one on what it showed.
    if (target?.kind === message.kind && target.pinned !== true)
      return commit(
        model,
        // The retargeted panel is shown, also when another area had the focus (a phone showing Usage).
        Layouts.activatePanel(
          Layouts.retargetPanel(
            model.layout,
            message.title === undefined ? { panel: target.id, params: message.params } : { panel: target.id, params: message.params, title: message.title },
          ),
          { panel: target.id },
        ),
      )
    const id = Layouts.nextPanelId(model.layout)
    const placed = { kind: message.kind, params: message.params, to: destination ?? fallbackTarget(into) }
    const layout = Layouts.openPanel(
      model.layout,
      message.background === true
        ? { ...placed, ...(message.title === undefined ? {} : { title: message.title }), background: true }
        : message.title === undefined
          ? placed
          : { ...placed, title: message.title },
    )
    return commit(model, evict(model, layout, id), message.background === true ? [] : [FocusSelector.make({ selector: tabSelector(id, model.phone) })])
  }

  /**
   * A tab dropped at `to`: moved there, or with `copy` a second instance of its kind opened there while it stays (VS Code's
   * split of one editor into two groups, each with its own view state). A kind keyed by what it shows (a thread) keeps one
   * tab per thing, and a single-instance kind the host draws from one shared state cannot hold two: their copy is the
   * open tab, shown.
   */
  const placed = (model: LayoutModel, options: { readonly panel: string; readonly to: DropTarget; readonly copy: boolean }): LayoutStep => {
    const panel = model.layout.panels[options.panel]
    if (!options.copy || panel === undefined) return commit(model, Layouts.movePanel(model.layout, { panel: options.panel, to: options.to }))
    if (!Bodies.copiable(registry.kind(panel.kind), panel.params))
      return commit(model, Layouts.activatePanel(model.layout, { panel: panel.id }), [FocusSelector.make({ selector: tabSelector(panel.id, model.phone) })])
    const id = Layouts.nextPanelId(model.layout)
    return commit(model, Layouts.openPanel(model.layout, { kind: panel.kind, params: panel.params, to: options.to, copy: true }), [
      FocusSelector.make({ selector: tabSelector(id, model.phone) }),
    ])
  }

  /**
   * This tab's view again in the main area, the tab staying where it is (a rail item's ⌘-click, a sidebar's Open in a
   * new tab): beside the original in its strip there, else where the layout opens a panel. A kind that cannot hold two
   * instances is only shown (`placed`).
   */
  const copiedTab = (model: LayoutModel, panel: string): LayoutStep => {
    const group = Layouts.groupOf(model.layout, panel)
    if (group === undefined) return step(model)
    const to: DropTarget =
      Layouts.dockOf(model.layout, group.id) === undefined
        ? { _tag: 'Tab', group: group.id, index: group.panels.indexOf(panel) + 1 }
        : fallbackTarget(openTarget(model))
    return placed(model, { panel, to, copy: true })
  }

  /**
   * Open another in a tab: the group's shown tab again (VS Code's split of one editor, a browser's Duplicate tab), beside
   * the original in its strip; a sidebar's goes to the main area, where a new tab opens.
   */
  const openCopy = (model: LayoutModel, group: string): LayoutStep => {
    const panel = model.layout.groups[group]?.active
    return panel === undefined ? step(model) : copiedTab(model, panel)
  }

  const pointerMoved = (model: LayoutModel, message: Moved): LayoutStep => {
    const gesture = stepGesture(model.gesture, { type: 'move', x: message.x, y: message.y, target: message.target, copy: message.copy === true })
    const context = gesture.context
    const side = dockOfPath(context.path)
    if (gesture.value === 'resizing' && side !== undefined) {
      const start = context.startSizes[0] ?? 0
      const along = message.x - context.startX
      const wanted = side === 'left' ? start + along : start - along
      // A drag stops at half the room between the two sidebars; a list already wider (the window shrank) may only narrow.
      const reach = message.dockReach !== undefined && message.dockReach > 0 ? Math.max(message.dockReach, Math.min(start, wanted)) : wanted
      return step({ ...model, gesture, layout: Layouts.resizeDock(model.layout, { side, width: Math.min(wanted, reach) }) })
    }
    if (gesture.value === 'resizing' && isBottomPath(context.path))
      return step({ ...model, gesture, layout: Layouts.resizeBottom(model.layout, { height: (context.startSizes[0] ?? 0) - (message.y - context.startY) }) })
    const stacked = dockStackOfPath(context.path)
    if (gesture.value === 'resizing' && stacked !== undefined && message.extent > 0) {
      const split = (context.startSizes[0] ?? 0.5) + (message.y - context.startY) / message.extent
      return step({ ...model, gesture, layout: Layouts.resizeDockStack(model.layout, { side: stacked, split }) })
    }
    if (gesture.value === 'resizing' && message.extent > 0) {
      const start = { before: context.startSizes[context.index] ?? 0, after: context.startSizes[context.index + 1] ?? 0 }
      const along = branchAt(model.layout.root, context.path)?.orientation === 'column' ? message.y - context.startY : message.x - context.startX
      const pair = start.before + start.after
      const before = Math.min(Math.max(start.before + along / message.extent, minimumFraction), pair - minimumFraction)
      const sizes = context.startSizes.map((size, index) => (index === context.index ? before : index === context.index + 1 ? pair - before : size))
      return step({ ...model, gesture, layout: Layouts.setSizes(model.layout, { path: context.path, sizes }) })
    }
    if (gesture.value === 'movingFloat' && context.startRect !== null && context.group !== null && message.width > 0 && message.height > 0) {
      const rect = Layouts.clampRect({
        ...context.startRect,
        x: context.startRect.x + (message.x - context.startX) / message.width,
        y: context.startRect.y + (message.y - context.startY) / message.height,
      })
      return step({ ...model, gesture, layout: Layouts.moveFloating(model.layout, { group: context.group, rect }) })
    }
    // A folder's popover stays open while one of its views is pressed (a click shows it) or dragged inside it (a reorder,
    // iOS's open folder); dragged out of it, the popover makes way so the rail takes the drop.
    const target = gesture.context.target
    const insideOpen = target?._tag === 'Folder' && target.index !== undefined && model.menu === `${folderMenu}${target.onto}`
    const menu = gesture.value === 'dragging' && model.menu?.startsWith(folderMenu) === true && !insideOpen ? null : model.menu
    return step(gesture === model.gesture && menu === model.menu ? model : { ...model, gesture, menu })
  }

  const released = (model: LayoutModel): LayoutStep => {
    const gesture = model.gesture
    const next = { ...model, gesture: stepGesture(gesture, { type: 'release' }) }
    const drop = droppedSource(model, LayoutMessage.PointerReleased())
    if (drop !== undefined) return open(next, openingAt(drop))
    if (gesture.value === 'dragging' && gesture.context.panel !== null && gesture.context.target !== null)
      return placed({ ...next, dropped: gesture.context.panel }, { panel: gesture.context.panel, to: gesture.context.target, copy: gesture.context.copy })
    if (gesture.value === 'resizing' || gesture.value === 'movingFloat') return step({ ...next, revision: model.revision + 1 })
    return step(next)
  }

  const cancelled = (model: LayoutModel): LayoutStep => {
    const context = model.gesture.context
    const gesture = stepGesture(model.gesture, { type: 'cancel' })
    const side = dockOfPath(context.path)
    if (model.gesture.value === 'resizing' && side !== undefined)
      return step({ ...model, gesture, layout: Layouts.resizeDock(model.layout, { side, width: context.startSizes[0] ?? 0 }) })
    if (model.gesture.value === 'resizing' && isBottomPath(context.path))
      return step({ ...model, gesture, layout: Layouts.resizeBottom(model.layout, { height: context.startSizes[0] ?? 0 }) })
    const stacked = dockStackOfPath(context.path)
    if (model.gesture.value === 'resizing' && stacked !== undefined)
      return step({ ...model, gesture, layout: Layouts.resizeDockStack(model.layout, { side: stacked, split: context.startSizes[0] ?? 0.5 }) })
    if (model.gesture.value === 'resizing')
      return step({ ...model, gesture, layout: Layouts.setSizes(model.layout, { path: context.path, sizes: context.startSizes }) })
    if (model.gesture.value === 'movingFloat' && context.group !== null && context.startRect !== null)
      return step({ ...model, gesture, layout: Layouts.moveFloating(model.layout, { group: context.group, rect: context.startRect }) })
    return step({ ...model, gesture })
  }

  const applied = (model: LayoutModel, document: { readonly layout: Layout }): LayoutModel => ({
    ...model,
    layout: singleInstances(upgrade(document.layout)),
    menu: null,
    zen: null,
    revision: model.revision + 1,
  })

  /** The menus close and the layout now shows `preset` (or none), kept with the device's layout by the next save. */
  const named = (model: LayoutModel, preset: string | null): LayoutModel => ({
    ...model,
    menu: null,
    presetName: '',
    presetForm: null,
    preset,
    revision: model.revision + 1,
  })

  const layoutUpdate = (model: LayoutModel, message: LayoutMessage): LayoutStep =>
    Match.valueTags(message, {
      Restored: message => {
        // A change made before the saved layout arrived wins: it is newer than what was stored.
        if (model.revision > 0) return step({ ...model, restored: true, notice: message.notice })
        const layout = singleInstances(upgrade((message.document ?? defaultDocument()).layout))
        // Zen entered before the saved layout arrived (it bumps no revision) stays while its panel is still there.
        const zen = model.zen !== null && layout.panels[model.zen] !== undefined ? model.zen : null
        return step({ ...model, layout, restored: true, notice: message.notice, zen, preset: message.document?.preset ?? null })
      },
      SaveDue: message =>
        message.revision === model.revision && model.restored
          ? step(model, [SaveLayout.make({ revision: message.revision, document: deviceDocumentOf(model) })])
          : step(model),
      Saved: message =>
        step({
          ...model,
          saved: Math.max(model.saved, message.revision),
          notice: model.notice.startsWith('The layout was not saved') ? '' : model.notice,
        }),
      SaveFailed: message => step({ ...model, notice: message.message }),
      OpenedPanel: message => open(model, message),
      // A phone draws no drop targets, and zen hides every other place a drop could go.
      PressedSource: message =>
        model.phone || model.zen !== null
          ? step(model)
          : step({ ...model, gesture: stepGesture(model.gesture, { type: 'pressSource', source: message.source, x: message.x, y: message.y }), menu: null }),
      PressedTab: message => {
        if (message.button !== 0) return step(model)
        // A rail item is shown by its click (`ClickedRail`), which also collapses the dock it already shows.
        const group = Layouts.groupOf(model.layout, message.panel)
        const inDock = group !== undefined && Layouts.dockOf(model.layout, group.id) !== undefined
        const activated = inDock ? model : commit(model, Layouts.activatePanel(model.layout, { panel: message.panel })).model
        const menu = model.menu?.startsWith(folderMenu) === true ? model.menu : null
        return step({
          ...activated,
          gesture: stepGesture(model.gesture, { type: 'pressTab', panel: message.panel, x: message.x, y: message.y }),
          menu,
          dropped: null,
        })
      },
      ActivatedTab: message =>
        commit({ ...model, menu: null }, Layouts.activatePanel(model.layout, { panel: message.panel }), [
          FocusSelector.make({ selector: tabSelector(message.panel, model.phone) }),
        ]),
      ShowedTab: message => commit({ ...model, menu: null }, Layouts.activatePanel(model.layout, { panel: message.panel })),
      ClosedTab: message => {
        const closed = Layouts.closePanel(model.layout, { panel: message.panel })
        // On a phone, closing the shown panel goes back to the one shown before it, not to its group neighbour.
        const back =
          model.phone && Layouts.activePanel(model.layout)?.id === message.panel
            ? model.recent.find(id => id !== message.panel && closed.panels[id] !== undefined)
            : undefined
        const layout = back === undefined ? closed : Layouts.activatePanel(closed, { panel: back })
        return closeAsking({ ...model, menu: null }, layout, focusActiveTab(model, layout))
      },
      ClosedTabs: message => closeAsking({ ...model, menu: null }, Layouts.closeTabs(model.layout, message)),
      ConfirmedClose: () => {
        if (model.closing === null) return step(model)
        const layout = model.closing.panels.reduce((each, panel) => Layouts.closePanel(each, { panel }), model.layout)
        return commit({ ...model, closing: null }, layout, focusActiveTab(model, layout))
      },
      CancelledClose: () =>
        model.closing === null ? step(model) : step({ ...model, closing: null }, model.layout.active === null ? [] : focusActiveTab(model, model.layout)),
      PinnedTab: message =>
        commit({ ...model, menu: null }, Layouts.pinPanel(model.layout, { panel: message.panel, pinned: message.pinned }), [
          FocusSelector.make({ selector: tabSelector(message.panel, model.phone) }),
        ]),
      KeptTab: message => commit(model, Layouts.keepPanel(model.layout, { panel: message.panel })),
      SetMaxTabs: message => step({ ...model, maxTabs: message.max }),
      RequestedNewTab: message => {
        // A sidebar's new tab is its rail's compact list (Arc's, VS Code's activity bar), never a launcher squeezed into the list.
        const side = Layouts.dockOf(model.layout, message.group)
        if (side !== undefined) return step({ ...model, menu: `add:${side}`, presetName: '', menuText: '' })
        const newTab = options.newTab
        if (newTab === undefined || model.layout.groups[message.group] === undefined) return step(model)
        return open(model, LayoutMessage.OpenedPanel({ kind: newTab.kind, params: newTab.params, to: { _tag: 'Center', group: message.group } }))
      },
      ClickedRail: message => {
        if (model.dropped === message.panel) return step({ ...model, dropped: null })
        const group = Layouts.groupOf(model.layout, message.panel)
        const side = group === undefined ? undefined : Layouts.dockOf(model.layout, group.id)
        if (group === undefined || side === undefined) return step(model)
        const shown = group.active === message.panel && !Layouts.docksOf(model.layout)[side].collapsed
        return commit(
          { ...model, menu: null },
          shown ? Layouts.toggleDock(model.layout, { side, collapsed: true }) : Layouts.activatePanel(model.layout, { panel: message.panel }),
        )
      },
      CopiedTab: message => copiedTab({ ...model, menu: null }, message.panel),
      EditedRail: message => {
        const layout = Rails.apply(model.layout, message.edit)
        // A new folder opens at once with its name field focused, as Finder and iOS name a new folder.
        const created = message.edit._tag === 'CreateFolder' && layout !== model.layout ? `f${model.layout.seq}` : undefined
        if (created !== undefined)
          return commit({ ...model, menu: `${folderMenu}${created}`, menuText: '' }, layout, [FocusSelector.make({ selector: `#wb-folder-name-${created}` })])
        // A folder's popover closes with its folder (deleted, or dissolved by the edit).
        const folder = model.menu?.startsWith(folderMenu) === true ? model.menu.slice(folderMenu.length) : undefined
        const gone = folder !== undefined && folderName(layout, folder) === undefined
        return commit(gone ? { ...model, menu: null } : model, layout)
      },
      RenamingFolder: message => {
        const name = folderName(model.layout, message.folder)
        if (name === undefined) return step(model)
        return step({ ...model, menu: `${folderMenu}${message.folder}`, menuText: name }, [
          FocusSelector.make({ selector: `#wb-folder-name-${message.folder}` }),
        ])
      },
      TypedMenuText: message => step({ ...model, menuText: message.value }),
      RequestedRailOrganize: () => step({ ...model, menu: null }),
      ToggledDock: message =>
        commit(
          { ...model, menu: null },
          Layouts.toggleDock(model.layout, {
            side: message.side,
            ...(message.collapsed === undefined ? {} : { collapsed: message.collapsed }),
          }),
        ),
      PressedDockSplitter: message =>
        step({
          ...model,
          gesture: stepGesture(model.gesture, {
            type: 'pressSplitter',
            path: dockPath[message.side],
            index: 0,
            x: message.x,
            y: message.y,
            sizes: [Layouts.docksOf(model.layout)[message.side].width],
          }),
        }),
      NudgedDock: message =>
        commit(model, Layouts.resizeDock(model.layout, { side: message.side, width: Layouts.docksOf(model.layout)[message.side].width + message.delta })),
      PressedDockStackSplitter: message =>
        step({
          ...model,
          gesture: stepGesture(model.gesture, {
            type: 'pressSplitter',
            path: dockStackPath[message.side],
            index: 0,
            x: message.x,
            y: message.y,
            sizes: [Layouts.docksOf(model.layout)[message.side].stack?.split ?? 0.5],
          }),
        }),
      ToggledBottom: () => commit({ ...model, menu: null }, Layouts.toggleBottom(model.layout, {})),
      MaximizedBottom: () => commit({ ...model, menu: null }, Layouts.maximizeBottom(model.layout, {})),
      PressedBottomSplitter: message =>
        step({
          ...model,
          gesture: stepGesture(model.gesture, {
            type: 'pressSplitter',
            path: bottomPath,
            index: 0,
            x: message.x,
            y: message.y,
            sizes: [Layouts.bottomOf(model.layout).height],
          }),
        }),
      ResizedBottom: message => commit(model, Layouts.resizeBottom(model.layout, { height: message.height })),
      MovedPanel: message => placed(model, { panel: message.panel, to: message.to, copy: message.copy === true }),
      ResizedDockStack: message => commit(model, Layouts.resizeDockStack(model.layout, { side: message.side, split: message.split })),
      FocusedGroup: message =>
        model.layout.active === message.group ? step(model) : commit(model, Layouts.focusGroup(model.layout, { group: message.group })),
      PressedSplitter: message => {
        const sizes = branchSizes(model.layout, message.path)
        return step({
          ...model,
          gesture: stepGesture(model.gesture, { type: 'pressSplitter', path: message.path, index: message.index, x: message.x, y: message.y, sizes }),
        })
      },
      NudgedSplitter: message => commit(model, Layouts.resize(model.layout, { path: message.path, index: message.index, delta: message.delta })),
      EqualizedSplitter: message =>
        commit(model, Layouts.setSizes(model.layout, { path: message.path, sizes: branchSizes(model.layout, message.path).map(() => 1) })),
      PressedFloating: message => {
        const entry = model.layout.floating.find(floating => floating.group === message.group)
        if (entry === undefined) return step(model)
        const focused = Layouts.focusGroup(model.layout, { group: message.group })
        return step({
          ...model,
          layout: focused,
          gesture: stepGesture(model.gesture, { type: 'pressFloat', group: message.group, rect: entry.rect, x: message.x, y: message.y }),
        })
      },
      PointerMoved: message => pointerMoved(model, message),
      ChangedDragCopy: message => {
        const gesture = stepGesture(model.gesture, { type: 'copy', copy: message.copy })
        return gesture === model.gesture ? step(model) : step({ ...model, gesture })
      },
      PointerReleased: () => released(model),
      GestureCancelled: () => cancelled(model),
      Pressed: message => {
        if (message.command === 'zen') return toggleZen({ ...model, menu: null })
        // A layout command waits until zen is left, so leaving restores the same layout.
        if (model.zen !== null) return step(model)
        const layout = keyCommand(model.layout, message.command)
        return closeAsking({ ...model, menu: null }, layout, layout === model.layout ? [] : focusActiveTab(model, layout))
      },
      ChoseGroupAction: message => {
        const action = message.action
        if (action === 'zen') return toggleZen({ ...model, menu: null }, message.group)
        if (action === 'openCopy') return openCopy({ ...model, menu: null }, message.group)
        const layout = groupAction(model.layout, message.group, action)
        return closeAsking({ ...model, menu: null }, layout, focusActiveTab(model, layout))
      },
      ToggledMenu: message => {
        const next = model.menu === message.menu ? null : message.menu
        // The group menu and the status bar's layout chip both list the saved layouts, read as they open.
        if (next?.startsWith('menu:') === true || next === layoutsMenu)
          return step({ ...model, menu: next, presetName: '', presetForm: null }, [LoadPresets.make()])
        // A folder's popover opens with its name in its field; the rail `+` with an empty search.
        if (next?.startsWith(folderMenu) === true || next?.startsWith('add:') === true) {
          const menuText = next.startsWith(folderMenu) ? (folderName(model.layout, next.slice(folderMenu.length)) ?? '') : ''
          return step({ ...model, menu: next, presetName: '', menuText })
        }
        return step({ ...model, menu: next, presetName: '' })
      },
      LoadedPresets: message => step({ ...model, presets: message.presets }),
      TypedPresetName: message => step({ ...model, presetName: message.value }),
      SavedPreset: () => {
        const name = model.presetName.trim()
        if (name === '') return step(model)
        return layoutUpdate(
          { ...model, presetForm: null },
          model.presetForm === 'rename' ? LayoutMessage.RenamedPreset({ name }) : LayoutMessage.SavedPresetAs({ name }),
        )
      },
      SavedPresetAs: message => {
        const name = message.name.trim()
        if (name === '') return step(model)
        return step(named(model, name), [SavePreset.make({ name, document: documentOf(model) })])
      },
      RenamingPreset: () =>
        model.preset === null
          ? step(model)
          : step({ ...model, presetForm: 'rename', presetName: model.preset }, [FocusSelector.make({ selector: presetNameField })]),
      NamingPreset: () => step({ ...model, presetForm: 'new', presetName: '' }, [FocusSelector.make({ selector: presetNameField })]),
      CancelledPresetForm: () => step({ ...model, presetForm: null, presetName: '' }),
      RenamedPreset: message => {
        const name = message.name.trim()
        if (model.preset === null || name === '' || name === model.preset) return step({ ...model, menu: null, presetForm: null })
        return step(named(model, name), [RenamePreset.make({ from: model.preset, to: name })])
      },
      DeletedPreset: () => (model.preset === null ? step(model) : step(named(model, null), [RemovePreset.make({ name: model.preset })])),
      RevertedPreset: () => (model.preset === null ? step(model) : step({ ...model, menu: null }, [ApplyPreset.make({ name: model.preset })])),
      ChosePreset: message => {
        const target = message.index === undefined ? { name: message.name } : { name: message.name, index: message.index }
        const leave = model.preset === null ? {} : { leave: { name: model.preset, document: documentOf(model) } }
        return step({ ...model, menu: null }, [ApplyPreset.make({ ...target, ...leave })])
      },
      PresetDone: message => step({ ...model, notice: message.notice }),
      MovedFloating: message => commit(model, Layouts.moveFloating(model.layout, { group: message.group, rect: message.rect })),
      ChangedViewport: message => {
        const mode = model.phone === message.phone ? model : { ...model, phone: message.phone, menu: null, gesture: idleGesture }
        // A narrower window moves a strip's edge without a new layout: the shown tab goes back into view, and the
        // keyboard stays where it is (a resize is not a tab switch).
        const shown = Layouts.activePanel(mode.layout)
        return step(mode, shown === undefined ? [] : [RevealSelector.make({ selector: tabSelector(shown.id, mode.phone) })])
      },
      // A plugin reload registers its bodies again: a drawn one stays drawn while its next body loads
      // (make-before-break); an unregistered one is forgotten, so its placeholder asks for the code again.
      ChangedKinds: message => {
        const loaded = model.loaded.filter(key => registry.loaded(key) !== undefined)
        return step(
          { ...model, kinds: message.version, loaded },
          loaded.filter(key => registry.stale(key)).map(key => LoadBody.make({ key })),
        )
      },
      ShownBody: message =>
        model.loaded.includes(message.key) || registry.loaded(message.key) !== undefined
          ? step(model.loaded.includes(message.key) ? model : { ...model, loaded: [...model.loaded, message.key] })
          : step(model, [LoadBody.make({ key: message.key })]),
      LoadedBody: message => {
        const { [message.key]: _cleared, ...failed } = model.failed
        return step({ ...model, loaded: model.loaded.includes(message.key) ? model.loaded : [...model.loaded, message.key], failed })
      },
      FailedBody: message => step({ ...model, failed: { ...model.failed, [message.key]: message.message } }),
      RetriedBodies: () =>
        step(
          { ...model, failed: {} },
          Object.keys(model.failed).map(key => LoadBody.make({ key })),
        ),
      BodyEmitted: message => {
        const prompt = Bodies.closePromptOf(message.event)
        if (prompt !== undefined) {
          if (model.layout.panels[message.instance] === undefined) return step(model)
          const prompts = Record.remove(model.prompts, message.instance)
          return step({ ...model, prompts: prompt.question === null ? prompts : { ...prompts, [message.instance]: prompt.question } })
        }
        // A failure in a view out of sight marks it until it is shown; one in plain sight needs no mark.
        if (Bodies.alertOf(message.event) !== undefined)
          return outOfSight(model.layout, message.instance) && !model.alerts.includes(message.instance)
            ? step({ ...model, alerts: [...model.alerts, message.instance] })
            : step(model)
        // A body naming its own tab (`''` gives the kind's back) or keeping its own state in its params, merged over the
        // ones it has: both are kept with the layout.
        const own = Bodies.panelChangeOf(message.event)
        if (own !== undefined) {
          const panel = model.layout.panels[message.instance]
          if (panel === undefined) return step(model)
          const params = own._tag === 'ParamsChanged' ? { ...panel.params, ...own.params } : panel.params
          const title = own._tag === 'TitleChanged' ? own.title : (panel.title ?? '')
          return title === (panel.title ?? '') && JSON.stringify(params) === JSON.stringify(panel.params)
            ? step(model)
            : commit(model, Layouts.retargetPanel(model.layout, title === '' ? { panel: panel.id, params } : { panel: panel.id, params, title }))
        }
        const body = registry.loaded(message.body)
        // A body's event may ask for layout navigation (an island opening a thread); every other event is its own.
        const request = body === undefined ? undefined : Bodies.panelRequestOf(body, message.event)
        if (request === undefined) return step(model)
        // "In place": the pick opens in the body's own group and the body's panel closes (the new tab's launcher).
        const group = request.replace === true ? Object.values(model.layout.groups).find(each => each.panels.includes(message.instance)) : undefined
        if (request.background === true) return open(model, LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params, background: true }))
        if (group !== undefined) {
          const opened = open(model, LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params, to: { _tag: 'Center', group: group.id } }))
          return commit(opened.model, Layouts.closePanel(opened.model.layout, { panel: message.instance }), opened.commands)
        }
        // A slot item (a status chip, a header button) asking for a panel goes to the open one showing what it asks for
        // (owner round 33: "1/1 host" opened a second Fleet tab), as a VS Code status bar item reveals its view.
        const shown =
          model.layout.panels[message.instance] === undefined && request.beside !== true
            ? Layouts.panelOrder(model.layout).find(
                panel =>
                  panel.kind === request.kind &&
                  Object.entries(request.params).every(([key, value]) => JSON.stringify(panel.params[key]) === JSON.stringify(value)),
              )
            : undefined
        if (shown !== undefined)
          return commit(model, Layouts.activatePanel(model.layout, { panel: shown.id }), [FocusSelector.make({ selector: tabSelector(shown.id, model.phone) })])
        // "Open beside": a split right of the group the body was pressed in (a press focuses its group); a phone shows
        // one panel, so there it opens in place.
        const beside = request.beside === true && !model.phone ? openTarget(model) : undefined
        return open(
          model,
          beside === undefined
            ? LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params })
            : LayoutMessage.OpenedPanel({ kind: request.kind, params: request.params, to: { _tag: 'Edge', group: beside, edge: 'right' }, move: true }),
        )
      },
      ResetLayout: () => step({ ...applied(model, defaultDocument()), preset: null }),
      AppliedDocument: message => step({ ...applied(model, message.document), preset: message.preset ?? null }),
      FocusedElement: () => step(model),
    })

  /** What the shell asks of the layout from its own update: each helper is the layout's own Message, applied. */
  const helpers = {
    droppedSource,
    open: (model: LayoutModel, input: Omit<Opened, '_tag'>) => layoutUpdate(model, LayoutMessage.OpenedPanel(input)),
    reset: (model: LayoutModel) => layoutUpdate(model, LayoutMessage.ResetLayout()),
    apply: (model: LayoutModel, document: LayoutDocument) => layoutUpdate(model, LayoutMessage.AppliedDocument({ document })),
    /** What this device's save writes for `model`: a host saving it at once (before the save delay) writes the same. */
    deviceDocument: deviceDocumentOf,
  }

  /**
   * What the key listener reads at each press: the newest Model's menu and zen. The listener itself never restarts, so a
   * key pressed right after a menu closed is not lost while a new listener loads its key table.
   */
  const keyState = { menuOpen: false, zen: false, closing: false }

  const layoutSubscriptions = <M>(model: LayoutModel, wrap: (message: LayoutMessage) => M): ReadonlyArray<Subscription.Subscription<M>> => {
    keyState.menuOpen = model.menu !== null
    keyState.zen = model.zen !== null
    keyState.closing = model.closing !== null
    return [
      Subscription.make('docklayout-viewport', mediaChanges(phoneQuery).pipe(Stream.map(phone => wrap(LayoutMessage.ChangedViewport({ phone }))))),
      // The window's own resize, which the breakpoint query above does not see: a strip narrows while the phone's
      // panel switcher stays off, and the shown tab has to come back into view. The stream outlives the Model it was
      // made from, so it reads the breakpoint at each resize: a captured `model.phone` would undo the query's switch.
      Subscription.make(
        'docklayout-resize',
        Stream.fromEventListener(window, 'resize').pipe(
          Stream.map(() => wrap(LayoutMessage.ChangedViewport({ phone: window.matchMedia(phoneQuery).matches }))),
        ),
      ),
      Subscription.make(
        'docklayout-kinds',
        callbackStream<number>(emit => registry.subscribe(() => emit(registry.version()))).pipe(
          Stream.map(version => wrap(LayoutMessage.ChangedKinds({ version }))),
        ),
      ),
      Subscription.make('docklayout-keys', keyCommands(keyState).pipe(Stream.map(wrap))),
      // A press that becomes a drag keeps its listeners: a restart would drop the moves still waiting on the first load.
      Subscription.make(
        'docklayout-gesture',
        [model.gesture.value === 'dragging' ? 'pressed' : model.gesture.value, model.gesture.context.path.join('.')],
        ([value, path]) => pointerMessages({ value, path }).pipe(Stream.map(wrap)),
      ),
      Subscription.make('docklayout-save', [model.revision, model.restored && model.revision > model.saved], ([revision, due]) =>
        due ? Stream.fromEffect(Effect.as(Effect.sleep(saveDelay), wrap(LayoutMessage.SaveDue({ revision })))) : Stream.empty,
      ),
    ]
  }

  return { layoutInit, layoutUpdate, layoutSubscriptions, helpers, registry }
}
