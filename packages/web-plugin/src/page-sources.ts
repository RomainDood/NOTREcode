import type { ToolView } from '@notrecode/runtime-contracts/ui'
import { Effect, Queue, Stream } from 'effect'
import type { KernelClient } from './client.ts'
import type { IslandModule, IslandParams } from './island.ts'
import type { OperationFormComponent } from './operation-form.ts'
import type { SettingsFormComponent } from './settings-form.ts'

/**
 * What a plugin's view reads from the page it is drawn in, named by the shell once at boot (`page-registry.ts`): the
 * slot items a view draws inside itself, and the turns a thread list follows. One small module, since the page's entry
 * carries it.
 */

/** One slot item as a view that must choose reads it: its id, and what decides it may draw. */
export interface SlotEntry {
  readonly id: string
  /** Operation ids its body reads (`SlotItem.requires`); empty: it draws. */
  readonly requires?: ReadonlyArray<string> | undefined
  /** The `setting.control:<kind>` a settings field draws instead while `requires` is not served (`SlotItem.fallback`). */
  readonly fallback?: string | undefined
}

/** The page registry as a view drawing slots reads it. */
export interface SlotSource {
  /**
   * The items of one slot that draw for `params`, settled in their declared order: the page leaves out an item whose
   * `when` does not hold for them (`SlotItem.when`) or whose `requires` an enabled plugin does not serve
   * (`pageOperations`), before its code loads.
   */
  readonly ordered: (slot: string, params: Readonly<Record<string, string>>) => ReadonlyArray<SlotEntry>
  /**
   * Every item of the slot, settled in its declared order, whether or not its `requires` is served: what a view that
   * supplies its own fallback (the settings form's `SettingControl` chain) reads the declarations from. A page that names
   * none answers `ordered`. Optional params, as `ordered`. Default `{}`.
   */
  readonly declared?: ((slot: string, params: Readonly<Record<string, string>>) => ReadonlyArray<SlotEntry>) | undefined
  readonly load: (slot: string, id: string) => Promise<IslandModule<unknown, KernelClient | IslandParams> | undefined>
  /** Increments on every registration change; `subscribe` calls back after each. */
  readonly version: () => number
  readonly subscribe: (listener: () => void) => () => void
}

let slots: SlotSource = { ordered: () => [], load: () => Promise.resolve(undefined), version: () => 0, subscribe: () => () => undefined }

export const pageSlots = {
  ordered: (slot: string, params: Readonly<Record<string, string>>) => slots.ordered(slot, params),
  /** Every item of the slot whether or not its `requires` is served (the declarations); `ordered` when the page names none. */
  declared: (slot: string, params: Readonly<Record<string, string>>): ReadonlyArray<SlotEntry> => (slots.declared ?? slots.ordered)(slot, params),
  /** Starts loading one item's body: an intent prefetch, the same load its first draw would start. */
  load: (slot: string, id: string) => slots.load(slot, id),
  version: () => slots.version(),
  provide: (next: SlotSource): void => {
    slots = next
  },
}

/**
 * The operation ids the page's enabled plugins serve, named by the shell on every generation (`plugins.list`). A slot item
 * that reads one (`SlotItem.requires`) draws only while it is here: a control whose list is gone leaves its field to the
 * generic control, instead of drawing an empty picker (golden rule 1). Nothing named yet: no item that requires an
 * operation draws, so a first frame shows a working control too.
 */
let operations: ReadonlySet<string> | null = null

export const pageOperations = {
  provide: (ids: ReadonlySet<string> | null): void => {
    operations = ids
  },
  /** Whether every operation in `requires` is served; an item that requires none always draws. */
  serves: (requires: ReadonlyArray<string> | undefined): boolean => {
    if (requires === undefined || requires.length === 0) return true
    // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `operations` is reassigned by `provide`, and the `every` callback needs the narrowed value
    const known = operations
    return known !== null && requires.every(id => known.has(id))
  },
}

/** The registry the shell named, for `slot-items.ts`: its own module, so the page's entry carries none of the drawing. */
export const slotSource = (): SlotSource => slots

/**
 * One step of a turn as a thread list reads it: the thread, what it is doing now (`running`, `waiting` on a person, or
 * `null` once the turn ended) and whether the step changes the list itself (a thread's first step lists it, a finished
 * turn moves its age and place). The shell reduces `agent.events` to these, so a plugin's list needs no agent contract.
 * A type only: the page's entry carries no Schema for it; a view decodes nothing, the shell built each step.
 */
export interface TurnStep {
  readonly threadId: string
  readonly state: 'running' | 'waiting' | null
  readonly refresh: boolean
}

type Steps = () => Stream.Stream<TurnStep, unknown, KernelClient>

let turnSteps: Steps = () => Stream.empty

const answeredListeners = new Set<(threadId: string) => void>()

/** The page's turn steps: the shell names the source once at boot; before that, and outside a page, there are none. */
export const pageTurns = {
  steps: Stream.suspend(() => turnSteps()),
  provide: (steps: Steps): void => {
    turnSteps = steps
  },
  /** `questions.answer` took this page's answer for a question a run on `threadId` waits on. */
  answered: (threadId: string): void => {
    for (const listener of answeredListeners) listener(threadId)
  },
  /**
   * A question this page answered moves its thread's row out of "Needs you" in the frame the answer is accepted, as the
   * header does (S1, optimistic): the run's own `answered` lifecycle follows once its driver hears the answer, and a run
   * that parks again moves the row back.
   */
  answeredHere: Stream.callback<TurnStep>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (threadId: string) => void Queue.offerUnsafe(queue, { threadId, state: 'running', refresh: false })
        answeredListeners.add(listener)
        return listener
      }),
      listener => Effect.sync(() => answeredListeners.delete(listener)),
    ),
  ),
}

/**
 * The tool views the page registry holds (`ToolView`), named by the shell once at boot: a run card reads the view of the
 * call it waits on. Outside a page, and before the shell names it, no tool declares a view.
 */
let toolViews: (tool: string) => ToolView | undefined = () => undefined

export const pageToolViews = {
  of: (tool: string): ToolView | undefined => toolViews(tool),
  provide: (next: (tool: string) => ToolView | undefined): void => {
    toolViews = next
  },
}

/**
 * Saves the arrangement the page shows as this device's layout now, not after the layout's save delay, and answers the
 * device id it is stored under (`docklayout.get`), `''` when the page keeps none in the kernel (a guest). A view that reads
 * the stored layout (Settings › Export carries it) asks first, so it reads what the person sees even when they never moved
 * a panel. Outside a page, and before the shell names it, nothing is saved.
 */
let layoutSave: Effect.Effect<string, unknown, KernelClient> = Effect.succeed('')

export const pageLayout = {
  save: Effect.suspend(() => layoutSave),
  provide: (save: typeof layoutSave): void => {
    layoutSave = save
  },
}

/**
 * Settings' one renderer (`settings-form.ts`), named by the shell at boot and loaded with the first form a view draws.
 * Outside a page nothing names it, and a form shows its load failure.
 */
let settingsForm = (): Promise<SettingsFormComponent> => Promise.reject(new Error('settings form'))

export const pageSettingsForm = {
  load: () => settingsForm(),
  provide: (load: typeof settingsForm): void => {
    settingsForm = load
  },
}

/** The page's table of theme decoration chunks, by module specifier: what a theme card's preview draws. */
export type ThemeDecorationsTable = Readonly<Record<string, () => Promise<{ readonly default: unknown }>>>

/**
 * The theme decorations the page bundles (`theme-decorations.gen.ts`), named by the shell at boot so a plugin's theme
 * preview draws any plugin's decoration without importing the shell. Outside a page nothing names it: a preview keeps
 * the card's colours.
 */
let themeDecorations = (): Promise<ThemeDecorationsTable> => Promise.resolve({})

export const pageThemeDecorations = {
  load: () => themeDecorations(),
  provide: (load: typeof themeDecorations): void => {
    themeDecorations = load
  },
}

/**
 * The palette's operation form (`operation-form.ts`), named by the shell at boot like the settings form: one form for an
 * operation's input wherever a view asks a person for one.
 */
let operationForm = (): Promise<OperationFormComponent> => Promise.reject(new Error('operation form'))

export const pageOperationForm = {
  load: () => operationForm(),
  provide: (load: typeof operationForm): void => {
    operationForm = load
  },
}
