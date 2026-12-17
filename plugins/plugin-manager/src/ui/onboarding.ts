import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { MarketEntry, OnboardingReport, type OnboardingStepStatus, onboardingPlace, onboardingSkip, onboardingStatus, pluginsCatalog } from '../contracts.ts'
import { Context, Effect, Option, Record, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote, srOnly } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Ui } from '@notrecode/web-plugin/parts'
import { Accounts } from '@notrecode/ai-accounts/ui/accounts'
import { uiContributions } from '@notrecode/runtime-contracts/ui'
import { ProjectPicker } from '@notrecode/threads/project-picker'
import { readStart, writeStart } from '@notrecode/threads/web/start-memory'
import { PageThemeHost, ThemeMode, themeModeLabels, themeModes } from '@notrecode/web-plugin/page-theme'
import { SetupAddress } from './setup-address.ts'
import { SetupFirstVisit } from './setup-first-visit.ts'
import { type SetupScreen, SetupScreens } from './setup-screens.ts'
import { ThemeCardView } from '@notrecode/themes/theme-card-view'
import { ThemeCard, ThemeCards } from '@notrecode/themes/theme-cards'

const CloneDialog = Component.lazy('CloneDialog', () => import('@notrecode/workspace/clone-dialog').then(module => module.CloneDialog))

/**
 * The first-run screen (`plans/onboarding.md`, chunk F) as an Effect UI component: `onboarding.status` as a short
 * checklist where the essentials come first, the extras fold under "More (optional)", the finished steps fold into one
 * line, and exactly one step is open with its one action. The palette hint is the last row, so the card teaches the
 * shortcut that reaches everything else. Optional steps never block: the card is a suggestion, the composer under it
 * works whatever it says. It reads and writes through `onboarding.*` only.
 */

/** What a first run must decide before notrecode can answer, in the order the report already sorts them. */
const essentialKeys: ReadonlySet<string> = new Set([
  'harness/trust',
  'ai-accounts/import-dsh',
  'ai-accounts/adopt-logins',
  'harness/model-source',
  'harness/approvals',
  'harness/recommended-plugins',
])

const stepKey = (step: OnboardingStepStatus) => `${step.plugin}/${step.id}`

const isEssential = (step: OnboardingStepStatus) => essentialKeys.has(stepKey(step))

/**
 * The steps that connect an account render the Accounts view inline (chunk I4): the user adopts the login found on this
 * machine in place, and the checklist re-reads when the account write lands, so the step turns done only once
 * `models.recommend` reports a usable model.
 */
const accountsSteps: ReadonlySet<string> = new Set(['ai-accounts/adopt-logins', 'harness/model-source'])

/**
 * The steps the setup line never acts on itself (owner council 2026-12-15): trusting loads the project's code and
 * `trust.grant` is the person's own call, and connecting an account signs in. Their button opens the card at the step.
 */
const consentSteps: ReadonlySet<string> = new Set(['harness/trust', ...accountsSteps])

const glyph = { done: '✓', todo: '', unavailable: '–', skipped: '↷' } as const

/** The palette key on the user's platform: what the shell's `Mod` resolves to. */
const commandKey = (): string => (/mac|iphone|ipad/iu.test(`${navigator.platform} ${navigator.userAgent}`) ? '⌘K' : 'Ctrl+K')

const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

const fill = (value: Schema.Json, answers: Record.ReadonlyRecord<string, string>): Schema.Json => {
  if (typeof value === 'string') return value.replace(/\{\{(\w+)\}\}/gu, (whole, key: string) => answers[key] ?? whole)
  if (Array.isArray(value)) return value.map(item => fill(item, answers))
  if (isJsonObject(value)) return Record.map(value, item => fill(item, answers))
  return value
}

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** The id `threads.create` answered with; `''` for any other answer. */
const createdThread = (output: Schema.Json): string =>
  Option.match(decodeRecord(output), { onNone: () => '', onSome: record => (typeof record['id'] === 'string' ? record['id'] : '') })

/** An action's input with the folder a thread starts in. */
const withProject = (input: Schema.Json, project: string): Schema.Json =>
  Option.match(decodeRecord(input), { onNone: () => input, onSome: record => ({ ...record, project }) })

/** What the person picked on the theme screen: a scheme, a theme, or both; what it leaves out stays as the page paints it. */
const ThemePick = Schema.Struct({ mode: Schema.optionalKey(ThemeMode), name: Schema.optionalKey(Schema.String) })

/** The folder this browser chose last for a new thread; `''` when it chose none, or chose one on another machine. */
const keptProject = () => {
  const start = readStart()
  return start.host === '' ? start.project : ''
}

const OnboardingModel = Schema.Struct({
  report: Schema.NullOr(OnboardingReport),
  /**
   * The marketplace entries by plugin id (`plugins.catalog`): a plugin step shows its plugin's own feature lines from
   * here, the catalog Discover reads. Empty until it answered.
   */
  features: Schema.Record(Schema.String, MarketEntry),
  /** Prompt answers by `<plugin>/<step>/<key>`. */
  answers: Schema.Record(Schema.String, Schema.String),
  /** The step whose action runs now (`<plugin>/<step>`). */
  running: Schema.String,
  /** The step the user opened; `''` opens the first essential left to do, `'-'` closes every step. */
  expanded: Schema.String,
  /** "✓ N done" expanded to the finished steps. */
  showDone: Schema.Boolean,
  /** "More (optional)" expanded to the non-essential steps. */
  showExtras: Schema.Boolean,
  dismissed: Schema.Boolean,
  /** One line (title, progress, Continue): the card folds once a thread exists, as DSH's onboarding checklist does. */
  collapsed: Schema.Boolean,
  /**
   * `steps`: one question per screen, Linear's onboarding (the step to answer, its form, a big button and Skip);
   * `list`: every step as a checklist with the done and optional ones folded.
   */
  layout: Schema.Literals(['steps', 'list', 'page']),
  error: Schema.String,
  /** The full-page flow's screen (`?setup=<id>`, `setup-screens.ts`); `''` is the first one. */
  screen: Schema.String,
  /** The scheme the theme screen shows picked. */
  theme: ThemeMode,
  /** Every theme the theme screen offers (the built-in ones, then the plugins'), as Settings › Appearance's cards. */
  themes: Schema.Array(ThemeCard),
  /** The theme the theme screen shows picked. */
  themeName: Schema.String,
  /** Every theme pick of this visit, together: what is painted and saved. */
  picked: ThemePick,
  /** The theme's saves run one at a time: `saving` while one is in flight, `stale` when a pick came since it started. */
  themeSave: Schema.Literals(['idle', 'saving', 'stale']),
  /** Left was pressed: the page goes once the theme and the place are saved, and the button says so meanwhile. */
  leaving: Schema.Boolean,
  /** The project screen's folder: `''` is the server's own; the first thread starts in it. */
  project: Schema.String,
  /** The folders trusted from the project screen this visit. */
  trusted: Schema.Array(Schema.String),
  /** Clone a repository…, open with what the picker was given. */
  cloning: Schema.NullOr(Schema.Struct({ parent: Schema.String, source: Schema.String })),
  /** The thread the first-thread screen created: the closing screen opens it. */
  thread: Schema.String,
  /** The screen the setup page moves to once the running action lands (Enable N and continue); `''` stays. */
  after: Schema.String,
  /** The saved place was opened (or the address named a screen): a later report never moves the person again. */
  resumed: Schema.Boolean,
})

export const OnboardingEvents = UiSchema.TaggedEnum({ Dismissed: {} })
type OnboardingEvents = typeof OnboardingEvents.Type

export const OnboardingMessage = UiSchema.TaggedEnum({
  /** The checklist, and the marketplace entries by plugin id (absent when `plugins.catalog` refused). */
  Loaded: {
    report: OnboardingReport,
    features: Schema.optionalKey(Schema.Record(Schema.String, MarketEntry)),
    /** The themes to offer, from `ui.contributions` (absent when it refused: the built-in ones stay). */
    themes: Schema.optionalKey(Schema.Array(ThemeCard)),
    /** The theme this browser painted last, which the theme screen shows picked. */
    painted: Schema.optionalKey(Schema.Struct({ mode: ThemeMode, name: Schema.String })),
  },
  Failed: { message: Schema.String },
  Answered: { key: Schema.String, value: Schema.String },
  Toggled: { key: Schema.String },
  ToggledDone: {},
  ToggledExtras: {},
  Ran: { plugin: Schema.String, step: Schema.String },
  /** The setup page's one action on a screen that also moves on: run the step's action, then open `screen`. */
  RanThenMoved: { plugin: Schema.String, step: Schema.String, screen: Schema.String },
  Skipped: { plugin: Schema.String, step: Schema.String, skipped: Schema.Boolean },
  Done: {},
  /** A step's action landed, with what it answered (the first thread's id). */
  ActionDone: { output: Schema.Json },
  Dismissed: {},
  /** The setup line opened into the card, at `step` (`<plugin>/<step>`) when its button named one. */
  Expanded: { step: Schema.optionalKey(Schema.String) },
  LayoutPicked: { layout: Schema.Literals(['steps', 'list']) },
  Generation: {},
  AccountsChanged: {},
  /** The setup page moved to another screen (Continue, Back, a progress segment, an arrow key). */
  Moved: { screen: Schema.String },
  /** The browser's Back or Forward landed on another screen: the page follows without writing the address again. */
  UrlMoved: { screen: Schema.String },
  Placed: {},
  ThemePicked: { mode: ThemeMode },
  ThemeNamePicked: { name: Schema.String },
  ThemePainted: {},
  ThemeSaved: {},
  ThemeSaveFailed: { message: Schema.String },
  /** Skip on a setup screen: every step it still asks is skipped, then the next screen. */
  ScreenSkipped: {},
  ProjectPicked: { project: Schema.String },
  ProjectKept: {},
  CloneRequested: { parent: Schema.String, source: Schema.String },
  CloneClosed: { path: Schema.String },
  TrustPressed: {},
  /** Skip setup, or Open NOTREcode on the closing screen. */
  Left: {},
})
type OnboardingMessage = typeof OnboardingMessage.Type

const failed = (error: unknown) => Effect.succeed(OnboardingMessage.Failed({ message: describeError(error) }))

type Kernel = Context.Service.Shape<typeof KernelClient>

/**
 * The whole checklist, and the catalog its steps read (`plugins.catalog`, the marketplace Discover shows): a plugin step
 * then says what its plugin does for you, in the lines Discover shows (`VISION.md` §2.12) — one catalog, never a second
 * list written for the card. A generation change means a plugin was enabled or configured, which may complete a step.
 * A catalog refusal keeps the checklist, without the plugins' lines.
 */
const readReport = (client: Kernel, theme: Context.Service.Shape<typeof PageThemeHost>) =>
  Effect.all(
    {
      report: client.invoke(onboardingStatus, {}),
      catalog: client.invoke(pluginsCatalog, {}).pipe(Effect.result),
      // The theme screen's cards, as Settings › Appearance reads them.
      themes: client.invoke(uiContributions, {}).pipe(
        Effect.map(entries => ThemeCards.of(entries)),
        Effect.orElseSucceed(() => ThemeCards.of([])),
      ),
    },
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.match({
      onSuccess: ({ report, catalog, themes }) => {
        const stored = theme.stored()
        const painted = { mode: stored.mode, name: stored.name }
        return catalog._tag === 'Success'
          ? OnboardingMessage.Loaded({ report, themes, painted, features: Object.fromEntries(catalog.success.entries.map(entry => [entry.id, entry])) })
          : OnboardingMessage.Loaded({ report, themes, painted })
      },
      onFailure: error => OnboardingMessage.Failed({ message: describeError(error) }),
    }),
  )

export class LoadOnboarding extends Command.Service<LoadOnboarding>()('onboarding/Load', {
  args: {},
  success: OnboardingMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const theme = yield* PageThemeHost

      return () => readReport(client, theme)
    }),
  )
}

/**
 * A step names its action by id: the client calls it by id with JSON in and out (the server checks it against the real
 * schema; a stand-in contract would be refused as drifted).
 */
export class RunOnboardingAction extends Command.Service<RunOnboardingAction>()('onboarding/RunAction', {
  args: { operation: Schema.String, input: Schema.Json },
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ operation, input }: { readonly operation: string; readonly input: Schema.Json }) =>
        client.invokeById(operation, input).pipe(
          Effect.map(output => OnboardingMessage.ActionDone({ output: Option.getOrNull(Schema.decodeUnknownOption(Schema.Json)(output)) })),
          Effect.catch(error => failed(error)),
        )
    }),
  )
}

/**
 * The setup page's screen in the address bar (`?setup=<screen>`): each move is a history entry, so the browser's Back
 * walks the flow too, and a reload stays on the screen. The screen's primary button takes the focus, so Enter presses it
 * (Raycast's onboarding: Enter always continues).
 */
export class PlaceSetupScreen extends Command.Service<PlaceSetupScreen>()('onboarding/PlaceSetupScreen', {
  args: { screen: Schema.String },
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ screen }: { readonly screen: string }) =>
        Effect.sync(() => {
          SetupAddress.place({ screen, mode: 'push' })
          const primary = document.querySelector('[data-setup-primary]')
          if (primary instanceof HTMLElement) primary.focus()
        }).pipe(
          // The place is the installation's (owner round 37): the next visit, from any browser or `notre setup`, opens here.
          Effect.andThen(client.invoke(onboardingPlace, { screen }).pipe(Effect.ignore)),
          Effect.as(OnboardingMessage.Placed()),
        )
    }),
  )
}

/**
 * Returning to an unfinished setup (owner round 37, council: resumable onboarding): the page opens on the saved screen,
 * and the accounts are checked again first (`accounts.refresh`: stale logins only, no tokens), since a login may have
 * signed out or a quota reset since the person left.
 */
export class ResumeSetup extends Command.Service<ResumeSetup>()('onboarding/ResumeSetup', {
  args: { screen: Schema.String },
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ screen }: { readonly screen: string }) =>
        Effect.sync(() => SetupAddress.place({ screen, mode: 'replace' })).pipe(
          Effect.andThen(client.invokeById('accounts.refresh', {}).pipe(Effect.ignore)),
          Effect.as(OnboardingMessage.Done()),
        )
    }),
  )
}

/**
 * How long setup waits for the installation to answer a write. The page leaves once its writes are answered, so a server
 * that wrote the setting but never answered would keep the person on Saving… for good.
 */
const answerWithin = '15 seconds'

/** The theme screen's pick, painted at once: a plugin's theme through the page's own painter chunk, with its colours and picture. */
export class PaintSetupTheme extends Command.Service<PaintSetupTheme>()('onboarding/PaintSetupTheme', {
  args: ThemePick.fields,
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* PageThemeHost

      return (picked: typeof ThemePick.Type) => host.paint(picked).pipe(Effect.as(OnboardingMessage.ThemePainted()))
    }),
  )
}

/**
 * Saves the theme screen's picks as `web.theme`, like Settings › Appearance does. The update runs one at a time: two
 * writes in flight land in any order, and the app would open on the theme that landed last instead of the last one picked.
 */
export class SaveSetupTheme extends Command.Service<SaveSetupTheme>()('onboarding/SaveSetupTheme', {
  args: ThemePick.fields,
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const host = yield* PageThemeHost

      return (picked: typeof ThemePick.Type) =>
        // By id: config's contracts would make this plugin and config import each other.
        Effect.suspend(() => client.invokeById('config.set', { key: 'web.theme', value: { ...host.stored(), ...picked } })).pipe(
          Effect.as(OnboardingMessage.ThemeSaved()),
          Effect.timeoutOrElse({
            duration: answerWithin,
            orElse: () =>
              Effect.succeed(
                OnboardingMessage.ThemeSaveFailed({
                  message: 'The server did not confirm the theme. If the app opens on another one, pick it in Settings › Appearance.',
                }),
              ),
          }),
          Effect.catch(error => Effect.succeed(OnboardingMessage.ThemeSaveFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * Keeps the project screen's folder where the new-thread page reads it (`start-memory.ts`), as that page's own folder
 * chip does: the app opens on it, and a reload or Finish later finds it again.
 */
export class KeepSetupProject extends Command.Service<KeepSetupProject>()('onboarding/KeepSetupProject', {
  args: { project: Schema.String },
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ project }: { readonly project: string }) =>
      Effect.sync(() => {
        writeStart({ project, host: '' })
        return OnboardingMessage.ProjectKept()
      }),
    ),
  )
}

/**
 * Leaves the setup page for the app: the thread the flow created when there is one, else the new-thread page. Leaving,
 * skipped or finished, is recorded on the installation first, so no later first visit opens the page by itself; a
 * refused write still leaves, the page being one Settings › Setup click away.
 */
export class LeaveSetup extends Command.Service<LeaveSetup>()('onboarding/LeaveSetup', {
  /** `screen`: where Finish later left it, kept for the next visit; `''` finished setup, which forgets the place. */
  args: { thread: Schema.String, screen: Schema.String },
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, screen }: { readonly thread: string; readonly screen: string }) =>
        SetupFirstVisit.settle(client).pipe(
          Effect.timeout(answerWithin),
          Effect.ignore,
          Effect.andThen(client.invoke(onboardingPlace, { screen }).pipe(Effect.timeout(answerWithin), Effect.ignore)),
          Effect.andThen(
            Effect.sync(() => {
              SetupAddress.leave(thread)
              return OnboardingMessage.Placed()
            }),
          ),
        )
    }),
  )
}

/** Skipping a step (or offering it again) is the user's own setup state: `onboarding.skip`, then the list reloads. */
export class SkipOnboardingStep extends Command.Service<SkipOnboardingStep>()('onboarding/SkipStep', {
  args: { plugin: Schema.String, step: Schema.String, skipped: Schema.Boolean },
  success: OnboardingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ plugin, step, skipped }: { readonly plugin: string; readonly step: string; readonly skipped: boolean }) =>
        client.invoke(onboardingSkip, { plugin, id: step, skipped }).pipe(
          Effect.as(OnboardingMessage.Done()),
          Effect.catch(error => failed(error)),
        )
    }),
  )
}

const markBase = {
  display: 'inline-flex',
  flex: 'none',
  boxSizing: 'border-box',
  alignItems: 'center',
  justifyContent: 'center',
  width: '22px',
  height: '22px',
  borderRadius: 'round',
  fontSize: 'xs',
} as const

const marks = {
  done: css.class(markBase, { backgroundColor: 'success-subtle', color: 'success-ink' }),
  todo: css.class(markBase, { borderWidth: '1px', borderStyle: 'solid', borderColor: 'border-strong', color: 'fg-muted' }),
  unavailable: css.class(markBase, { backgroundColor: 'bg-muted', color: 'fg-subtle' }),
  skipped: css.class(markBase, { backgroundColor: 'bg-muted', color: 'fg-subtle' }),
}

const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    width: '100%',
    maxWidth: '560px',
    marginInline: 'auto',
    marginBlock: 3,
    padding: 3,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    boxSizing: 'border-box',
    phone: { marginBlock: 1, gap: 1.5, padding: 2 },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  headActions: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold' }),
  steps: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  // The UA's `[hidden] { display: none }` loses to the author's `display: flex` above: a folded list says it itself.
  folded: css.class({ '&[hidden]': { display: 'none' } }),
  step: css.class({ display: 'flex', gap: 1.25, alignItems: 'flex-start' }),
  toggle: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    width: '100%',
    minHeight: '32px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  }),
  foldToggle: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, flex: 1, minWidth: 0 }),
  // The details line up under the title, past the mark (22 px) and the gap.
  details: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, paddingLeft: 4, paddingBottom: 1 }),
  stepTitle: css.class({ fontSize: 'md', fontWeight: 'medium', '[data-status="done"] &': { color: 'fg-muted' } }),
  hint: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  // The plugin's own list: one row per feature, its title, the summary that says how to try it, and where it lives.
  features: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  feature: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  featureTitle: css.class({ fontSize: 'sm', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  featureSummary: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  featureSurfaces: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  featureMore: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  // A command is copied whole: it scrolls inside its own line instead of breaking mid-JSON.
  command: css.class({
    display: 'block',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
    whiteSpace: 'pre',
    overflowX: 'auto',
    scrollbarWidth: 'thin',
    maxWidth: '100%',
  }),
  prompts: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', phone: { '& button': { minHeight: '44px' } } }),
  choice: css.class({ flex: 1, minWidth: '140px', phone: { flexBasis: '100%' } }),
  field: css.class({
    boxSizing: 'border-box',
    flex: 1,
    minWidth: '140px',
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    _focus: { borderColor: 'border-strong' },
    // A phone gives each field its own line, so a select or a key name is never cut to four letters.
    phone: { minHeight: '44px', flexBasis: '100%' },
  }),
  shortcut: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs' }),
  // Linear's one question per screen: the step count small, the question large, the button a size up.
  screen: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    '& [id^="onboarding-run-"]': { minHeight: '36px', paddingInline: 2, fontSize: 'md' },
  }),
  screenCount: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  screenTitle: css.class({ margin: 0, fontSize: 'xl', fontWeight: 'semibold', color: 'fg', overflowWrap: 'anywhere' }),
  screenBody: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  screenSkip: css.class({ alignSelf: 'flex-start' }),
  many: css.class({
    display: 'flex',
    flexDirection: 'column',
    flexBasis: '100%',
    minWidth: 0,
    margin: 0,
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
  }),
  manyRow: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.25,
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { minHeight: '44px' },
  }),
  manyBox: css.class({ flex: 'none', marginBlock: 0.25, marginInline: 0, width: '16px', height: '16px', accentColor: 'fg' }),
  manyText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  manyName: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  // Two lines of pitch, as a Discover card shows it: the rest is one click away there.
  manyDetail: css.class({ fontSize: 'sm', color: 'fg-muted', lineHeight: 'snug', maxHeight: '2.8em', overflow: 'hidden', overflowWrap: 'anywhere' }),
  collapsed: css.class({
    flexDirection: 'row',
    alignItems: 'center',
    gap: 1.5,
    marginBlock: 1,
    paddingBlock: 1,
    paddingInline: 2,
    phone: { marginBlock: 1, gap: 1, paddingBlock: 1, paddingInline: 1.5 },
  }),
  // A narrow pane drops the title first; the step's name ellipsizes next, and the two buttons always stay on the line.
  collapsedPrefix: css.class({ display: 'flex', flex: 'none', alignItems: 'center', gap: 1.5, paneNarrow: { display: 'none' } }),
  collapsedTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  collapsedStep: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  inline: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
}

/**
 * The setup page (Linear's and Raycast's onboarding): a chrome-less window, the progress along the top, one centred
 * column with the step count, the question as a heading, its one control, and Back / Skip / Continue under it.
 */
const page = {
  root: css.class({
    display: 'flex',
    flexDirection: 'column',
    height: '100dvh',
    overflow: 'hidden',
    boxSizing: 'border-box',
    backgroundColor: 'bg',
    color: 'fg',
    _focusVisible: { outline: 'none' },
  }),
  top: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
    paddingBlock: 1.5,
    paddingInline: 3,
    phone: { paddingInline: 2 },
  }),
  brand: css.class({ fontSize: 'base', fontWeight: 'semibold', color: 'fg' }),
  // A phone's touch-target rule would make each segment 44 px wide and push the bar off screen: the bar is one row.
  progress: css.class({ display: 'flex', gap: 0.5, paddingInline: 3, phone: { paddingInline: 2, '& > button[data-setup-segment]': { minWidth: 0 } } }),
  // Each segment is a jump to its screen: a 24 px hit area (44 under a finger) round a 3 px bar.
  segment: css.class({
    flex: 1,
    display: 'flex',
    alignItems: 'center',
    height: '24px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    touch: { height: '44px' },
    '& > span': { display: 'block', width: '100%', height: '3px', borderRadius: 'xs', backgroundColor: 'border' },
    '&[data-state="past"] > span': { backgroundColor: 'fg-subtle' },
    '&[aria-current="step"] > span': { backgroundColor: 'fg' },
  }),
  main: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minHeight: 0,
    width: '100%',
    maxWidth: '560px',
    marginInline: 'auto',
    paddingInline: 3,
    boxSizing: 'border-box',
    phone: { paddingInline: 2 },
  }),
  // The step body is the scrolling area (Linear's and Vercel's onboarding): the footer never leaves the viewport. A short
  // step sits centred; a long one starts at its top (`safe center`), because a centred flex overflow clips its first rows.
  step: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    justifyContent: 'safe center',
    paddingBlock: 6,
    boxSizing: 'border-box',
    phone: { justifyContent: 'flex-start', paddingBlock: 3, gap: 1.5 },
  }),
  position: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  title: css.class({ margin: 0, fontSize: 'xl', fontWeight: 'semibold', color: 'fg', overflowWrap: 'anywhere' }),
  lead: css.class({ margin: 0, color: 'fg-muted', fontSize: 'base' }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  foot: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    marginTop: 1,
    paddingBlock: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg',
    phone: { flexWrap: 'wrap' },
  }),
  spacer: css.class({ flex: 1 }),
  // Linear's theme cards: a preview of the page in that scheme, its name under it.
  themes: css.class({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 1.5, phone: { gap: 1 } }),
  themeCard: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { borderColor: 'border-strong' },
    '&[aria-pressed="true"]': { borderColor: 'fg', boxShadow: 'control' },
  }),
  preview: css.class({
    display: 'flex',
    height: '72px',
    borderRadius: 'md',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
  }),
  previewHalf: css.class({ flex: 1, display: 'flex', flexDirection: 'column', gap: 0.75, padding: 1 }),
  previewLine: css.class({ display: 'block', height: '6px', borderRadius: 'xs' }),
  state: css.class({ margin: 0, display: 'flex', alignItems: 'center', gap: 1, color: 'fg-muted', fontSize: 'base' }),
  summary: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  summaryRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '40px',
    paddingInline: 1.5,
    fontSize: 'base',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  // Linear's command-menu lesson: the keys drawn as keys, big enough to read across the room.
  keys: css.class({ display: 'flex', alignItems: 'center', gap: 1, color: 'fg-muted', fontSize: 'base' }),
  key: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '36px',
    height: '36px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderBottomWidth: '2px',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'lg',
    fontFamily: 'sans',
  }),
}

/**
 * What the page hands the card: the checklist it read, as the JSON the operation answered with. The shell holds it as
 * `Schema.Json`, so the plugin-manager contract loads with the card and never with the page
 * (`bundle-budget.test.ts` pins that); the card decodes it here, once, and draws the report.
 */
const OnboardingProps = Schema.Struct({
  report: Schema.String,
  /** The person already dismissed it: a host that remounts the card (a write landed) must not bring it back. */
  dismissed: Schema.optionalKey(Schema.Boolean),
  /** A thread exists already: the card starts folded to one line, so the composer under it is the page's first thing. */
  compact: Schema.optionalKey(Schema.Boolean),
  /** The full-page flow (`?setup`): one screen per decision instead of the card. */
  page: Schema.optionalKey(Schema.Boolean),
  /** The screen the address bar names (`?setup=<screen>`). */
  screen: Schema.optionalKey(Schema.String),
})

/** The card's props, decoded: the JSON the page handed over, once, into the report the card draws. */
const decodeProps = (props: typeof OnboardingProps.Type) => ({
  report: Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NullOr(OnboardingReport)))(props.report).pipe(Option.getOrNull),
})

const OnboardingDef = Html.component({
  name: 'Onboarding',
  props: OnboardingProps,
  model: OnboardingModel,
  message: OnboardingMessage,
  events: OnboardingEvents,
})

type H = Html.H<OnboardingMessage>
type Model = typeof OnboardingModel.Type
type Step = OnboardingStepStatus

const answersOf = (model: Model, step: Step) =>
  Object.fromEntries((step.action?.prompts ?? []).map(prompt => [prompt.key, model.answers[`${stepKey(step)}/${prompt.key}`] ?? prompt.default ?? '']))

/** The step shown open: the one the user opened, else the first essential left to do; `'-'` closes every step. */
const openStep = (model: Model): string => {
  if (model.expanded !== '') return model.expanded === '-' ? '' : model.expanded
  const first = model.report?.steps.find(step => isEssential(step) && step.status === 'todo')
  return first === undefined ? '' : stepKey(first)
}

/**
 * A prompt that takes several choices (the recommended plugins, Raycast's onboarding list): one row per choice with its
 * name and what it does, a checkbox ticked by default. The answer is the ticked values joined by `,`.
 */
const manyView = (h: H, options: { readonly id: string; readonly key: string; readonly value: string; readonly prompt: StepPrompt }) => {
  const picked = new Set(options.value.split(',').filter(each => each !== ''))
  const labels = new Map(options.prompt.labels.map(each => [each.value, each] as const))
  const toggled = (choice: string) => options.prompt.choices.filter(each => (each === choice ? !picked.has(each) : picked.has(each))).join(',')
  return h.fieldset
    .attr('id', options.id)
    .class(styles.many)
    .children(
      h.legend.class(srOnly).children(options.prompt.label),
      ...options.prompt.choices.map(choice => {
        const label = labels.get(choice)
        const rowId = `${options.id}-${choice}`
        return h.label
          .key(choice)
          .attr('for', rowId)
          .class(styles.manyRow)
          .children(
            h.input
              .attr('id', rowId)
              .attr('type', 'checkbox')
              .attr('aria-label', label?.label ?? choice)
              .attr('checked', picked.has(choice) ? '' : undefined)
              .class(styles.manyBox)
              .on('change', () => OnboardingMessage.Answered({ key: options.key, value: toggled(choice) })),
            h.span
              .class(styles.manyText)
              .children(
                h.span.class(styles.manyName).children(label?.label ?? choice),
                !(label?.detail === null || label?.detail === undefined) && h.span.class(styles.manyDetail).children(label.detail),
              ),
          )
      }),
    )
}

type StepPrompt = NonNullable<Step['action']>['prompts'][number]

/**
 * A prompt whose choices carry names (the account the first task runs on): one row per choice with its name and who pays
 * for it, the answer picked, as the recommended plugins' rows read. A bare id list stays a select.
 */
const oneView = (h: H, options: { readonly id: string; readonly key: string; readonly value: string; readonly prompt: StepPrompt }) => {
  const labels = new Map(options.prompt.labels.map(each => [each.value, each] as const))
  return h.fieldset
    .attr('id', options.id)
    .class(styles.many)
    .children(
      h.legend.class(srOnly).children(options.prompt.label),
      ...options.prompt.choices.map(choice => {
        const label = labels.get(choice)
        const rowId = `${options.id}-${choice.replaceAll(/[^A-Za-z0-9_-]/gu, '-')}`
        return h.label
          .key(choice)
          .attr('for', rowId)
          .attr('data-choice', choice)
          .class(styles.manyRow)
          .children(
            h.input
              .attr('id', rowId)
              .attr('type', 'radio')
              .attr('name', options.id)
              .attr('checked', options.value === choice ? '' : undefined)
              .class(styles.manyBox)
              .on('change', () => OnboardingMessage.Answered({ key: options.key, value: choice })),
            h.span
              .class(styles.manyText)
              .children(
                h.span.class(styles.manyName).children(label?.label ?? choice),
                !(label?.detail === null || label?.detail === undefined) && h.span.class(styles.manyDetail).children(label.detail),
              ),
          )
      }),
    )
}

const promptsView = (model: Model, step: Step, h: H) =>
  (step.action?.prompts ?? []).map(prompt => {
    const key = `${stepKey(step)}/${prompt.key}`
    const value = model.answers[key] ?? prompt.default ?? ''
    const id = `onboarding-${step.plugin}-${step.id}-${prompt.key}`
    if (prompt.multiple && prompt.choices.length > 0) return manyView(h, { id, key, value, prompt })
    if (prompt.labels.length > 0 && prompt.choices.length > 0) return oneView(h, { id, key, value, prompt })
    return prompt.choices.length > 0
      ? h.div.class(styles.choice).children(
          SelectField(h, {
            key: id,
            props: { id, label: prompt.label, value, options: prompt.choices.map(choice => ({ value: choice, label: choice })), wide: true },
            onEmit: { Changed: ({ value: next }) => OnboardingMessage.Answered({ key, value: next }) },
          }),
        )
      : h.input
          .attr('id', id)
          .attr('type', 'text')
          .attr('aria-label', prompt.label)
          .attr('placeholder', prompt.label)
          .class(styles.field)
          .value(value)
          .on('input', ({ value: next }) => OnboardingMessage.Answered({ key, value: next }))
  })

/** A card says what a plugin does, not its whole catalog: three lines, then where the rest of them live. */
const shownFeatures = 3

/** How a surface reads in a feature's "where it lives": the catalog's own names, said in the reader's words. */
const surfaceReads = new Map([
  ['web', 'Web'],
  ['cli', 'CLI'],
  ['tui', 'TUI'],
  ['agent', 'agent tools'],
  ['mcp', 'MCP'],
  ['server', 'server'],
])

/**
 * What the step's plugin does for you, from its own feature list: one line per feature, what it does and where it
 * lives, then the one place its summaries — how to try each — are written in full. A plugin whose folder ships no
 * `features.json` falls back to its manifest summary, and a catalog that did not answer adds nothing, so the step's own
 * hint always stands alone.
 */
const featureLines = (model: Model, step: Step, h: H) => {
  const entry = model.features[step.plugin]
  if (entry === undefined) return []
  if (entry.features.length === 0)
    return entry.description === '' ? [] : [h.p.attr('data-features', step.plugin).class(styles.featureSummary).children(entry.description)]
  const shown = entry.features.slice(0, shownFeatures)
  const rest = entry.features.length - shown.length
  return [
    h.ul
      .attr('data-features', step.plugin)
      .class(styles.features)
      .children(
        ...shown.map(feature =>
          h.li
            .key(feature.id)
            .attr('data-feature', feature.id)
            .class(styles.feature)
            .children(
              h.span.class(styles.featureTitle).children(feature.title),
              ...(feature.surfaces.length === 0
                ? []
                : [
                    h.span
                      .class(styles.featureSurfaces)
                      .children(`Where it lives: ${feature.surfaces.map(surface => surfaceReads.get(surface) ?? surface).join(', ')}`),
                  ]),
            ),
        ),
      ),
    h.p
      .attr('data-features-more', step.plugin)
      .class(styles.featureMore)
      .children(`${rest === 0 ? '' : `${rest} more. `}What each one does, and how to try it: press ${commandKey()} and pick Discover`),
  ]
}

/**
 * The card runs a pending step in place — its prompts and button, or the inline Accounts view — so the step is the form
 * and the terminal command would only repeat it (`notre plugins configure models '{"accounts":…}'` was cut off there).
 * A step with no form left (done, unavailable, skipped) keeps its command: it is the only next step the card can give.
 */
const runsHere = (step: Step) => step.status === 'todo' && step.action !== null

const stepDetails = (model: Model, step: Step, h: H) => [
  h.p.class(styles.hint).children(step.hint),
  ...featureLines(model, step, h),
  // An account step draws the same Accounts view Settings does, so adopting a login never leaves the card. Keyed: the
  // feature lines above it arrive with the catalog after the first paint, and by position the view would mount again.
  ...(step.status === 'todo' && accountsSteps.has(stepKey(step))
    ? [
        h.div
          .key(`inline-accounts-${stepKey(step)}`)
          .attr('data-inline-accounts', stepKey(step))
          .class(styles.inline)
          .children(Accounts(h, { props: { scope: 'onboarding-accounts' }, onEmit: () => OnboardingMessage.AccountsChanged() })),
      ]
    : []),
  ...(step.status === 'todo' && step.action !== null && !accountsSteps.has(stepKey(step))
    ? [
        h.div.class(styles.prompts).children(
          ...promptsView(model, step, h),
          Button(h, {
            props: { type: 'button', disabled: model.running !== '' },
            onPress: OnboardingMessage.Ran({ plugin: step.plugin, step: step.id }),
          })
            .attr('id', `onboarding-run-${step.plugin}-${step.id}`)
            .class(buttonClasses.primarySm)
            .children(model.running === stepKey(step) ? 'Working…' : step.action.label),
          Button(h, {
            props: { type: 'button', disabled: model.running !== '' },
            onPress: OnboardingMessage.Skipped({ plugin: step.plugin, step: step.id, skipped: true }),
          })
            .attr('id', `onboarding-skip-${step.plugin}-${step.id}`)
            .class(buttonClasses.ghostSm)
            .children('Skip'),
        ),
      ]
    : []),
  ...(step.status === 'skipped'
    ? [
        Button(h, {
          props: { type: 'button', disabled: model.running !== '' },
          onPress: OnboardingMessage.Skipped({ plugin: step.plugin, step: step.id, skipped: false }),
        })
          .attr('id', `onboarding-unskip-${step.plugin}-${step.id}`)
          .class(buttonClasses.ghostSm)
          .children('Offer again'),
      ]
    : []),
  ...(runsHere(step) || step.command === null ? [] : [h.span.class(styles.command).children(step.command)]),
]

/** One step: a row with its mark and title that opens or closes it; only one step is open at a time. */
const stepView = (model: Model, step: Step, h: H) => {
  const key = stepKey(step)
  const open = openStep(model) === key
  return h.li
    .key(key)
    .attr('data-step', key)
    .attr('data-status', step.status)
    .attr('data-open', open ? 'true' : 'false')
    .attr('data-essential', isEssential(step) ? 'true' : 'false')
    .class(styles.step)
    .children(
      h.div.class(styles.body).children(
        h.button
          .attr('type', 'button')
          .attr('id', `onboarding-toggle-${step.plugin}-${step.id}`)
          .attr('aria-expanded', open ? 'true' : 'false')
          .class(styles.toggle)
          .on('click', () => OnboardingMessage.Toggled({ key }))
          .children(
            h.span.attr('aria-hidden', 'true').class(marks[step.status]).children(glyph[step.status]),
            h.span.class(styles.stepTitle).children(step.title),
          ),
        open && h.div.class(styles.details).children(...stepDetails(model, step, h)),
      ),
    )
}

/** A fold: one line naming what it holds, and its rows hidden until it is opened. */
const fold = (options: {
  readonly id: string
  readonly toggle: string
  readonly label: string
  readonly open: boolean
  readonly onToggle: OnboardingMessage
  readonly steps: ReadonlyArray<Step>
  readonly model: Model
  readonly h: H
}) =>
  options.steps.length === 0
    ? null
    : options.h.div.children(
        options.h.button
          .attr('type', 'button')
          .attr('id', options.toggle)
          .attr('aria-expanded', options.open ? 'true' : 'false')
          .attr('aria-controls', options.id)
          .class(styles.foldToggle)
          .on('click', () => options.onToggle)
          .children(options.label),
        options.h.ol
          .attr('id', options.id)
          .attr('hidden', options.open ? undefined : '')
          .class(classes(styles.steps, styles.folded))
          .children(...options.steps.map(step => stepView(options.model, step, options.h))),
      )

/**
 * One question per screen (Linear's onboarding): which step of how many, the question as a heading, what it does, its
 * form, the big button and Skip. The rest of the steps stay one click away under All steps.
 */
const screenView = (model: Model, step: Step, h: H, position: { readonly index: number; readonly count: number }) => {
  const key = stepKey(step)
  return h.ol
    .attr('id', 'onboarding-essentials')
    .attr('data-layout', 'steps')
    .class(styles.steps)
    .children(
      h.li
        .key(key)
        .attr('data-step', key)
        .attr('data-status', step.status)
        .attr('data-open', 'true')
        .attr('data-essential', 'true')
        .class(styles.screen)
        .children(
          h.p.attr('id', 'onboarding-position').class(styles.screenCount).children(`Step ${position.index} of ${position.count}`),
          h.h3.attr('id', 'onboarding-question').class(styles.screenTitle).children(step.title),
          h.div.class(styles.screenBody).children(
            ...stepDetails(model, step, h),
            // An account step's form is the Accounts view: Skip stays on the screen as on every other one.
            accountsSteps.has(key) &&
              step.status === 'todo' &&
              Button(h, {
                props: { type: 'button', disabled: model.running !== '' },
                onPress: OnboardingMessage.Skipped({ plugin: step.plugin, step: step.id, skipped: true }),
              })
                .attr('id', `onboarding-skip-${step.plugin}-${step.id}`)
                .class(`${buttonClasses.ghostSm} ${styles.screenSkip}`)
                .children('Skip'),
          ),
        ),
    )
}

const layoutButton = (h: H, layout: Model['layout']) =>
  Button(h, { props: { type: 'button' }, onPress: OnboardingMessage.LayoutPicked({ layout: layout === 'steps' ? 'list' : 'steps' }) })
    .attr('id', 'onboarding-layout')
    .class(buttonClasses.ghostSm)
    .children(layout === 'steps' ? 'All steps' : 'One at a time')

const skipButton = (h: H, label: string) =>
  Button(h, { props: { type: 'button' }, onPress: OnboardingMessage.Dismissed() })
    .attr('id', 'onboarding-skip')
    .class(buttonClasses.ghostSm)
    .children(label)

/** The previews' colours: the theme this browser paints, in each scheme (Settings › Appearance's own swatches). */
const previewSwatches = (model: Model) => {
  const cards = model.themes
  const card = cards.find(each => each.id === model.themeName) ?? cards[0]
  return { light: card?.light ?? null, dark: card?.dark ?? null }
}

const previewHalf = (h: H, swatch: ReturnType<typeof previewSwatches>['light']) =>
  swatch === null
    ? null
    : h.span
        .class(page.previewHalf)
        .style({ backgroundColor: swatch.bg })
        .children(
          h.span.class(page.previewLine).style({ width: '70%', backgroundColor: swatch.text }),
          h.span.class(page.previewLine).style({ width: '45%', backgroundColor: swatch.muted }),
          h.span.class(page.previewLine).style({ width: '30%', backgroundColor: swatch.accent }),
        )

const themeScreen = (h: H, model: Model) => [modeCards(h, model), themeCards(h, model)]

/** Every theme as Settings › Appearance's card, its own picture in it (owner round 37). */
const themeCards = (h: H, model: Model) =>
  h.div.class(ThemeCardView.frame).children(
    h.div
      .attr('id', 'setup-theme-cards')
      .class(ThemeCardView.grid)
      .style(ThemeCardView.columns(model.themes.length))
      .attr('role', 'radiogroup')
      .attr('aria-label', 'Theme')
      .children(
        ...model.themes.map(card =>
          ThemeCardView.card(h, { card, chosen: model.themeName === card.id, onPick: OnboardingMessage.ThemeNamePicked({ name: card.id }) }),
        ),
      ),
  )

const modeCards = (h: H, model: Model) => {
  const swatches = previewSwatches(model)
  return h.div
    .class(page.themes)
    .attr('role', 'group')
    .attr('aria-label', 'Theme')
    .children(
      ...themeModes.map(mode =>
        h.button
          .key(mode)
          .attr('type', 'button')
          .attr('id', `setup-theme-${mode}`)
          .attr('aria-pressed', model.theme === mode ? 'true' : 'false')
          .class(page.themeCard)
          .on('click', () => OnboardingMessage.ThemePicked({ mode }))
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class(page.preview)
              .children(
                ...(mode === 'dark'
                  ? [previewHalf(h, swatches.dark)]
                  : mode === 'light'
                    ? [previewHalf(h, swatches.light)]
                    : [previewHalf(h, swatches.light), previewHalf(h, swatches.dark)]),
              ),
            themeModeLabels[mode],
          ),
      ),
    )
}

/** A done step says so in one line: the page never asks twice what the installation already answered. */
const doneLine = (h: H, text: string) =>
  h.p.attr('data-setup-done', '').class(page.state).children(h.span.attr('aria-hidden', 'true').class(marks.done).children(glyph.done), text)

/**
 * One step's form on its own screen: what it does, its plugin's lines and its prompts. `inline` draws its action as a
 * button of its own (the first thread); otherwise the footer's one primary button runs it and moves on (owner round 37).
 */
const stepScreen = (h: H, model: Model, step: Step, inline = false) => {
  if (step.status === 'done') return [h.p.class(page.lead).children(step.hint), doneLine(h, 'Done')]
  const action = step.action
  return [
    h.p.class(page.lead).children(step.hint),
    ...featureLines(model, step, h),
    ...(action === null
      ? step.command === null
        ? []
        : [h.span.class(styles.command).children(step.command)]
      : [
          h.div.class(styles.prompts).children(
            ...promptsView(model, step, h),
            inline &&
              Button(h, {
                props: { type: 'button', disabled: model.running !== '' },
                onPress: OnboardingMessage.Ran({ plugin: step.plugin, step: step.id }),
              })
                .attr('id', `onboarding-run-${step.plugin}-${step.id}`)
                .attr('data-setup-primary', '')
                .class(buttonClasses.primary)
                .children(model.running === stepKey(step) ? 'Working…' : action.label),
          ),
        ]),
  ]
}

const accountsScreen = (h: H, screen: SetupScreen) => {
  const ready = screen.steps.find(step => stepKey(step) === 'harness/model-source')?.status === 'done'
  return [
    ...(ready ? [doneLine(h, 'A model is ready to answer')] : []),
    h.div
      .key('setup-accounts')
      .attr('data-inline-accounts', 'setup')
      .class(styles.inline)
      .children(Accounts(h, { props: { scope: 'setup-accounts' }, onEmit: () => OnboardingMessage.AccountsChanged() })),
  ]
}

const projectScreen = (h: H, model: Model, screen: SetupScreen) => {
  const trust = screen.steps[0]
  const trusted = model.project === '' ? trust?.status === 'done' : model.trusted.includes(model.project)
  return [
    h.p
      .class(page.lead)
      .children('Pick the folder your first thread works in, or clone a repository. NOTREcode loads its config and plugins once you trust it.'),
    h.div.key(`setup-project:${model.project}`).children(
      ProjectPicker(h, {
        key: `setup-project:${model.project}`,
        props: { id: 'setup-project', mode: 'choose', project: model.project, threadId: '' },
        onEmit: event =>
          event._tag === 'Chose'
            ? OnboardingMessage.ProjectPicked({ project: event.project })
            : event._tag === 'Added'
              ? OnboardingMessage.ProjectPicked({ project: event.path })
              : OnboardingMessage.CloneRequested({ parent: event.parent, source: event.source }),
      }),
    ),
    trusted
      ? doneLine(h, 'Trusted')
      : h.div.children(
          Button(h, { props: { type: 'button', disabled: model.running !== '' }, onPress: OnboardingMessage.TrustPressed() })
            .attr('id', 'setup-trust')
            .attr('data-setup-primary', '')
            .class(buttonClasses.primary)
            .children(model.running === 'harness/trust' ? 'Working…' : 'Trust this folder'),
        ),
    model.cloning === null
      ? null
      : h.div.key('setup-clone').children(
          CloneDialog(h, {
            key: `setup-clone:${model.cloning.source}`,
            // Hangs from the folder picker above it (`setup-project`), as the new-thread page's hangs from its folder chip.
            props: { id: 'setup-clone', anchor: 'setup-project', host: '', parent: model.cloning.parent, source: model.cloning.source, destination: '' },
            // Back leaves the form for the folder picker it sits under: nothing was cloned.
            onEmit: event => OnboardingMessage.CloneClosed({ path: event._tag === 'Closed' ? event.path : '' }),
          }),
        ),
  ]
}

const pluginsScreen = (h: H, model: Model, step: Step | undefined) => {
  if (step === undefined) return []
  if (step.status === 'done') return [h.p.class(page.lead).children('Discover lists every other plugin: press ⌘K and pick Discover.'), doneLine(h, 'Done')]
  // The checkboxes only: the footer's one primary button enables the ticked ones and moves on (owner round 37).
  return [h.p.class(page.lead).children(step.hint), h.div.class(styles.prompts).children(...promptsView(model, step, h))]
}

/** How many recommended plugins are ticked: the multiple prompt's answer, else its default (every choice). */
const tickedPlugins = (model: Model, step: Step) => {
  const prompt = step.action?.prompts.find(each => each.multiple)
  if (prompt === undefined) return 0
  const value = model.answers[`${stepKey(step)}/${prompt.key}`] ?? prompt.default ?? ''
  return value.split(',').filter(each => each !== '').length
}

/**
 * The first task (owner round 37): the chosen account explains the folder the project screen picked, in plan mode, so
 * its first answer proves the account works and nothing changes. Skip leaves no thread.
 */
const threadScreen = (h: H, model: Model, step: Step | undefined) => {
  if (model.thread !== '') return [doneLine(h, 'Your account is answering')]
  if (step === undefined) return []
  const folder = model.project === '' ? 'this project' : (model.project.split('/').filter(Boolean).at(-1) ?? model.project)
  // With no connected account to choose from, the task runs on what a new thread starts with: no empty field to fill.
  const asked = step.action === null ? step : { ...step, action: { ...step.action, prompts: step.action.prompts.filter(prompt => prompt.choices.length > 0) } }
  return [h.p.class(page.lead).children(`The agent reads ${folder} and explains it. Nothing is changed.`), ...stepScreen(h, model, asked, true).slice(1)]
}

const summaryMark = { done: glyph.done, skipped: glyph.skipped, todo: '', none: glyph.done } as const

const doneScreen = (h: H, screens: ReadonlyArray<SetupScreen>) => [
  h.ol
    .attr('id', 'setup-summary')
    .class(page.summary)
    .children(
      ...screens
        .filter(screen => screen.steps.length > 0)
        .map(screen => {
          const status = SetupScreens.status(screen)
          return h.li
            .key(screen.id)
            .attr('data-status', status)
            .class(page.summaryRow)
            .children(
              h.span
                .attr('aria-hidden', 'true')
                .class(marks[status === 'none' ? 'done' : status])
                .children(summaryMark[status]),
              screen.title,
            )
        }),
    ),
  h.p
    .attr('id', 'setup-shortcut')
    .class(page.keys)
    .children(
      'Press',
      ...commandKey()
        .split(/(?=K)/u)
        .map(key => h.kbd.key(key).class(page.key).children(key.replace('+', ''))),
      'anywhere to find any action',
    ),
]

const screenBody = (h: H, model: Model, screens: ReadonlyArray<SetupScreen>, screen: SetupScreen) => {
  switch (screen.kind) {
    case 'welcome':
      return [
        h.p.class(page.lead).children('Connect your accounts, pick a project and try a first task. Every step can be skipped and found again in Settings.'),
      ]
    case 'theme':
      return themeScreen(h, model)
    case 'accounts':
      return accountsScreen(h, screen)
    case 'project':
      return projectScreen(h, model, screen)
    case 'plugins':
      return pluginsScreen(h, model, screen.steps[0])
    case 'thread':
      return threadScreen(h, model, screen.steps[0])
    case 'done':
      return doneScreen(h, screens)
    case 'step':
      return screen.steps[0] === undefined ? [] : stepScreen(h, model, screen.steps[0])
  }
}

/** Whether the screen's own action is the primary one: a step still to do with a form, the trust button, the theme cards. */
const actsItself = (model: Model, screen: SetupScreen) => {
  if (screen.kind === 'project') return model.project === '' ? screen.steps[0]?.status !== 'done' : !model.trusted.includes(model.project)
  if (screen.kind === 'thread' && model.thread !== '') return false
  return screen.kind !== 'accounts' && screen.steps.some(step => step.status === 'todo' && step.action !== null)
}

const pageView = (h: H, model: Model) => {
  // Until the report answers, the screen the address bar names may not exist yet: a quiet frame, never the wrong screen.
  if (model.report === null && model.error === '')
    return h.div
      .attr('id', 'setup-page')
      .attr('data-setup-loading', '')
      .class(page.root)
      .children(h.header.class(page.top).children(h.span.class(page.brand).children('NOTREcode')))
  const screens = SetupScreens.of(model.report)
  const index = SetupScreens.index(screens, model.screen)
  const screen = screens[index] ?? screens[0]!
  const previous = screens[index - 1]
  const next = screens[index + 1]
  const last = next === undefined
  const own = actsItself(model, screen)
  const plugins = screen.kind === 'plugins' ? screen.steps.find(step => step.status === 'todo' && step.action !== null) : undefined
  const ticked = plugins === undefined ? 0 : tickedPlugins(model, plugins)
  // A step screen has one action too: its primary button answers the step and moves on.
  const asked = screen.kind === 'step' ? screen.steps.find(step => step.status === 'todo' && step.action !== null) : undefined
  // The recommended plugins have one action (Raycast's onboarding): it enables the ticked ones and moves on; none ticked
  // is Skip's job, so the button is gone rather than a Continue that leaves it unclear what it did.
  const continueButton =
    plugins !== undefined && next !== undefined
      ? Button(h, {
          props: { type: 'button', disabled: model.running !== '' || ticked === 0 },
          onPress: OnboardingMessage.RanThenMoved({ plugin: plugins.plugin, step: plugins.id, screen: next.id }),
        })
          .attr('id', 'setup-continue')
          .attr('data-setup-primary', '')
          .class(buttonClasses.primary)
          .children(
            model.running === stepKey(plugins)
              ? 'Enabling…'
              : ticked === 0
                ? 'Enable plugins and continue'
                : `Enable ${ticked} ${ticked === 1 ? 'plugin' : 'plugins'} and continue`,
          )
      : asked !== undefined && asked.action !== null && next !== undefined
        ? Button(h, {
            props: { type: 'button', disabled: model.running !== '' },
            onPress: OnboardingMessage.RanThenMoved({ plugin: asked.plugin, step: asked.id, screen: next.id }),
          })
            .attr('id', 'setup-continue')
            .attr('data-setup-primary', '')
            .class(buttonClasses.primary)
            .children(model.running === stepKey(asked) ? 'Working…' : `${asked.action.label} and continue`)
        : Button(h, {
            props: { type: 'button', disabled: last && model.leaving },
            onPress: last ? OnboardingMessage.Left() : OnboardingMessage.Moved({ screen: next.id }),
          })
            .attr('id', 'setup-continue')
            .attr('data-setup-primary', own ? undefined : '')
            .class(own ? buttonClasses.secondary : buttonClasses.primary)
            .children(screen.kind === 'welcome' ? 'Get started' : last ? leaveLabel(model) : 'Continue')
  return h.div
    .attr('id', 'setup-page')
    .attr('data-setup-screen', screen.id)
    .attr('tabindex', '-1')
    .class(classes(page.root, phoneTargets))
    .on('keydown', ({ key, editable, alt, ctrl, meta, shift }) => {
      if (editable || alt || ctrl || meta || shift) return undefined
      if (key === 'ArrowRight' && next !== undefined) return OnboardingMessage.Moved({ screen: next.id })
      if (key === 'ArrowLeft' && previous !== undefined) return OnboardingMessage.Moved({ screen: previous.id })
      return undefined
    })
    .children(
      h.header.class(page.top).children(
        h.span.class(page.brand).children('NOTREcode'),
        !last &&
          Button(h, { props: { type: 'button', disabled: model.leaving }, onPress: OnboardingMessage.Left() })
            .attr('id', 'setup-leave')
            .class(buttonClasses.ghostSm)
            .children(model.leaving ? 'Saving…' : 'Finish later'),
      ),
      h.nav
        .attr('aria-label', 'Setup progress')
        .attr('data-setup-progress', '')
        .class(page.progress)
        .children(
          ...screens.map((each, at) =>
            h.button
              .key(each.id)
              .attr('type', 'button')
              .attr('data-setup-segment', each.id)
              .attr('data-state', at < index ? 'past' : at === index ? 'current' : 'ahead')
              .attr('aria-current', at === index ? 'step' : undefined)
              .attr('aria-label', `${at + 1}. ${each.title}`)
              .attr('tabindex', '-1')
              .class(page.segment)
              .on('click', () => OnboardingMessage.Moved({ screen: each.id }))
              .children(h.span),
          ),
        ),
      h.main
        .attr('aria-labelledby', 'setup-title')
        .class(page.main)
        .children(
          h.div
            .attr('id', 'setup-step')
            .attr('data-setup-step', '')
            .class(page.step)
            .children(
              h.p
                .attr('id', 'setup-position')
                .class(page.position)
                .children(`${index + 1} of ${screens.length}`),
              h.h1.attr('id', 'setup-title').class(page.title).children(screen.title),
              h.div
                .key(screen.id)
                .class(page.body)
                .children(...screenBody(h, model, screens, screen)),
              model.error !== '' && h.p.attr('id', 'onboarding-error').attr('role', 'alert').class(inlineError).children(model.error),
            ),
          h.div
            .attr('data-setup-foot', '')
            .class(page.foot)
            .children(
              previous !== undefined &&
                Button(h, { props: { type: 'button' }, onPress: OnboardingMessage.Moved({ screen: previous.id }) })
                  .attr('id', 'setup-back')
                  .class(buttonClasses.ghost)
                  .children('Back'),
              h.span.class(page.spacer),
              SetupScreens.status(screen) === 'todo' &&
                Button(h, { props: { type: 'button', disabled: model.running !== '' }, onPress: OnboardingMessage.ScreenSkipped() })
                  .attr('id', 'setup-skip')
                  .class(buttonClasses.ghost)
                  .children(plugins === undefined ? 'Skip' : 'Skip — keep them off'),
              continueButton,
            ),
        ),
    )
}

const lineLabels: ReadonlyMap<string, string> = new Map([['harness/trust', 'Trust']])

/** What the setup line's button says and does for its step: run the step's one-click action in place, else open the card at it. */
const lineAction = (step: Step) => {
  const key = stepKey(step)
  const label = lineLabels.get(key) ?? step.action?.label ?? 'Open'
  const inPlace = step.action !== null && step.action.prompts.length === 0 && !consentSteps.has(key)
  return { label, press: inPlace ? OnboardingMessage.Ran({ plugin: step.plugin, step: step.id }) : OnboardingMessage.Expanded({ step: key }) }
}

const view = (h: H, model: Model) => {
  if (model.layout === 'page') return pageView(h, model)
  const report = model.report
  if (report === null || report.complete || model.dismissed) return h.section.attr('id', 'onboarding').attr('hidden', '').children()
  const steps = report.steps
  const done = steps.filter(step => step.status === 'done')
  const pending = steps.filter(step => isEssential(step) && step.status !== 'done')
  const extras = steps.filter(step => !isEssential(step) && step.status !== 'done')
  const progress = `${done.length} of ${done.length + pending.length} done`
  const essentials = steps.filter(step => isEssential(step) && step.status !== 'unavailable')
  const nextTodo = essentials.find(step => step.status === 'todo')
  const current = model.layout === 'steps' ? nextTodo : undefined
  // Finish later left a place on the setup page: the empty page keeps one line, not a second full card under the composer
  // (QA 2026-12-12). The line names the next step and acts on it (owner council 2026-12-15); a skipped step is settled, so
  // once no essential is left to do the line goes.
  if (model.collapsed) {
    const left = steps.filter(step => isEssential(step) && step.status === 'todo')
    const next = left[0]
    if (next === undefined) return h.section.attr('id', 'onboarding').attr('hidden', '').children()
    const action = lineAction(next)
    return h.section
      .attr('id', 'onboarding')
      .attr('aria-labelledby', 'onboarding-title')
      .attr('data-onboarding-collapsed', '')
      .class(classes(styles.card, styles.collapsed, phoneTargets))
      .children(
        h.div
          .class(styles.collapsedPrefix)
          .children(
            h.h2.attr('id', 'onboarding-title').class(styles.collapsedTitle).children('Set up NOTREcode'),
            h.span.attr('aria-hidden', 'true').children('·'),
          ),
        left.length > 1 &&
          Button(h, { props: { type: 'button' }, onPress: OnboardingMessage.Expanded({}) })
            .attr('id', 'onboarding-left')
            .attr('data-onboarding-expand', '')
            .attr('aria-expanded', 'false')
            .class(buttonClasses.ghostSm)
            .children(`${left.length} left`),
        left.length > 1 && h.span.attr('aria-hidden', 'true').class(settingsNote).children('·'),
        h.span.attr('id', 'onboarding-next').attr('data-tip', next.title).class(styles.collapsedStep).children(next.title),
        Button(h, { props: { type: 'button', disabled: model.running !== '' }, onPress: action.press })
          .attr('id', 'onboarding-line-act')
          .class(buttonClasses.secondarySm)
          .children(model.running === stepKey(next) ? 'Working…' : action.label),
        Button(h, {
          props: { type: 'button', disabled: model.running !== '' },
          onPress: OnboardingMessage.Skipped({ plugin: next.plugin, step: next.id, skipped: true }),
        })
          .attr('id', 'onboarding-line-skip')
          .class(buttonClasses.ghostSm)
          .children('Skip'),
      )
  }
  return h.section
    .attr('id', 'onboarding')
    .attr('aria-labelledby', 'onboarding-title')
    .class(classes(styles.card, phoneTargets))
    .children(
      h.div.class(styles.head).children(
        h.h2.attr('id', 'onboarding-title').class(styles.title).children('Set up NOTREcode'),
        h.div.class(styles.headActions).children(
          // The steps the card lists: the ones left to do and the done ones behind their line, not the optional extras the
          // person never saw (dogfood 2026-12-04 #8: `7 of 15 done` over two listed steps).
          // One question at a time counts its own steps (Step 3 of 7): the checklist's count would say it twice.
          current === undefined && h.span.attr('id', 'onboarding-progress').class(settingsNote).children(progress),
          nextTodo !== undefined && layoutButton(h, model.layout),
          // The same steps as a page of their own, one screen at a time (Raycast's and Linear's first run).
          h.a
            .attr('id', 'onboarding-open-setup')
            .attr('href', '?setup')
            .class(buttonClasses.secondarySm)
            .children(report.resume === undefined ? 'Open setup' : 'Continue setup'),
          skipButton(h, 'Skip all of setup'),
        ),
      ),
      current === undefined
        ? h.ol
            .attr('id', 'onboarding-essentials')
            .class(styles.steps)
            .children(...pending.map(step => stepView(model, step, h)))
        : screenView(model, current, h, { index: essentials.indexOf(current) + 1, count: essentials.length }),
      current === undefined &&
        fold({
          id: 'onboarding-done',
          toggle: 'onboarding-done-toggle',
          label: `✓ ${done.length} done`,
          open: model.showDone,
          onToggle: OnboardingMessage.ToggledDone(),
          steps: done,
          model,
          h,
        }),
      current === undefined &&
        (fold({
          id: 'onboarding-optional',
          toggle: 'onboarding-more-toggle',
          label: 'More (optional)',
          open: model.showExtras,
          onToggle: OnboardingMessage.ToggledExtras(),
          steps: extras,
          model,
          h,
        }) ??
          null),
      model.error !== '' && h.p.attr('id', 'onboarding-error').attr('role', 'alert').class(inlineError).children(model.error),
      // A build that serves no catalog is the developer's to fix (`node --run docs:build`), not a step for this person: the
      // steps read without it, so the card says nothing about it (dogfood 2026-12-04 #8).
      h.p.attr('id', 'onboarding-shortcut').class(styles.shortcut).children('Press ', h.kbd.class(Ui.kbdKey).children(commandKey()), ' to find any action'),
    )
}

/** The closing screen's button: it opens the app, on the first thread when the flow made one. */
const leaveLabel = (model: Model) => {
  if (model.leaving) return 'Saving…'
  return model.thread === '' ? 'Open NOTREcode' : 'See the answer'
}

/** Leaves setup: the closing screen finishes it; every other one is Finish later, which keeps the place. */
const leave = (model: Model) => {
  const screens = SetupScreens.of(model.report)
  const at = screens[SetupScreens.index(screens, model.screen)]
  return LeaveSetup.make({ thread: model.thread, screen: at === undefined || at.kind === 'done' ? '' : at.id })
}

export const OnboardingNoDeps = OnboardingDef.make({
  init: $ =>
    $.set({
      report: decodeProps($.props).report,
      features: {},
      answers: {},
      running: '',
      expanded: '',
      showDone: false,
      showExtras: false,
      dismissed: $.props.dismissed === true,
      collapsed: $.props.compact === true || ($.props.page !== true && decodeProps($.props).report?.resume !== undefined),
      layout: $.props.page === true ? 'page' : 'steps',
      error: '',
      screen: $.props.screen ?? '',
      theme: 'system',
      themes: ThemeCards.of([]),
      themeName: 'default',
      picked: {},
      themeSave: 'idle',
      leaving: false,
      project: $.props.page === true ? keptProject() : '',
      trusted: [],
      cloning: null,
      thread: '',
      after: '',
      // An address that names a screen wins over the saved place.
      resumed: ($.props.screen ?? '') !== '',
    }).run(LoadOnboarding.make()),
  update: {
    Loaded: ($, { report, features, themes, painted }) => {
      const loaded = $.evolve({
        report,
        features: features ?? {},
        running: '',
        error: '',
        themes: current => themes ?? current,
        theme: current => painted?.mode ?? current,
        themeName: current => painted?.name ?? current,
      })
      const saved = report.resume?.screen ?? ''
      if ($.model.resumed || saved === '') return loaded
      // Finish later left a place: the card starts as one line, and stays open once the person opens it.
      if ($.model.layout !== 'page') return loaded.evolve({ collapsed: true, resumed: true })
      // A saved screen whose steps are settled since would land on a finished question: open the first one still to do.
      const screens = SetupScreens.of(report)
      const at = screens[SetupScreens.index(screens, saved)]
      const settled = at !== undefined && ['done', 'skipped'].includes(SetupScreens.status(at))
      const place = settled ? (screens.find(each => SetupScreens.status(each) === 'todo')?.id ?? saved) : saved
      return loaded.evolve({ screen: place, resumed: true }).run(ResumeSetup.make({ screen: place }))
    },
    // The setup line has no room for an error: a step it ran or skipped that failed opens the card, which says why.
    Failed: ($, { message }) => $.evolve({ running: '', after: '', error: message, collapsed: collapsed => collapsed && $.model.running === '' }),
    Answered: ($, { key, value }) => $.evolve({ answers: current => ({ ...current, [key]: value }) }),
    Toggled: ($, { key }) => $.evolve({ expanded: () => (openStep($.model) === key ? '-' : key) }),
    ToggledDone: $ => $.evolve({ showDone: open => !open }),
    ToggledExtras: $ => $.evolve({ showExtras: open => !open }),
    Ran: ($, { plugin, step }) => {
      const found = ($.model.report?.steps ?? []).find(each => each.plugin === plugin && each.id === step)
      if (found === undefined || found.action === null) return $.evolve({})
      const input = fill(found.action.input, answersOf($.model, found))
      // The setup page's first thread starts in the folder its project screen picked.
      const placed =
        $.model.layout === 'page' && stepKey(found) === 'harness/first-thread' && $.model.project !== '' ? withProject(input, $.model.project) : input
      return $.evolve({ running: stepKey(found), error: '' }).run(RunOnboardingAction.make({ operation: found.action.operation, input: placed }))
    },
    RanThenMoved: ($, { plugin, step, screen }) => {
      const found = ($.model.report?.steps ?? []).find(each => each.plugin === plugin && each.id === step)
      if (found === undefined || found.action === null) return $.evolve({})
      return $.evolve({ running: stepKey(found), after: screen, error: '' }).run(
        RunOnboardingAction.make({ operation: found.action.operation, input: fill(found.action.input, answersOf($.model, found)) }),
      )
    },
    Skipped: ($, { plugin, step, skipped }) => $.evolve({ running: `${plugin}/${step}`, error: '' }).run(SkipOnboardingStep.make({ plugin, step, skipped })),
    Done: $ => $.run(LoadOnboarding.make()),
    ActionDone: ($, { output }) => {
      // The first thread is the flow's last step: once it exists the closing screen opens it.
      const created = $.model.layout === 'page' && $.model.running === 'harness/first-thread' ? createdThread(output) : ''
      const after = $.model.after
      if (created === '' && after !== '') return $.evolve({ screen: after, after: '' }).run(LoadOnboarding.make(), PlaceSetupScreen.make({ screen: after }))
      if (created === '') return $.run(LoadOnboarding.make())
      return $.evolve({ thread: created, screen: 'done' }).run(LoadOnboarding.make(), PlaceSetupScreen.make({ screen: 'done' }))
    },
    Dismissed: $ => $.evolve({ dismissed: true }).emit(OnboardingEvents.Dismissed()),
    Expanded: ($, { step }) => $.evolve({ collapsed: false, expanded: current => step ?? current }),
    LayoutPicked: ($, { layout }) => $.evolve({ layout, expanded: '' }),
    Generation: $ => $.run(LoadOnboarding.make()),
    AccountsChanged: $ => $.run(LoadOnboarding.make()),
    Moved: ($, { screen }) => $.evolve({ screen, error: '', resumed: true }).run(PlaceSetupScreen.make({ screen })),
    UrlMoved: ($, { screen }) => $.evolve({ screen, error: '' }),
    Placed: $ => $.evolve({}),
    ThemePicked: ($, { mode }) => {
      const picked = { ...$.model.picked, mode }
      const next = $.evolve({ theme: mode, picked, themeSave: save => (save === 'idle' ? 'saving' : 'stale') }).run(PaintSetupTheme.make(picked))
      return $.model.themeSave === 'idle' ? next.run(SaveSetupTheme.make(picked)) : next
    },
    ThemeNamePicked: ($, { name }) => {
      const picked = { ...$.model.picked, name }
      const next = $.evolve({ themeName: name, picked, themeSave: save => (save === 'idle' ? 'saving' : 'stale') }).run(PaintSetupTheme.make(picked))
      return $.model.themeSave === 'idle' ? next.run(SaveSetupTheme.make(picked)) : next
    },
    ThemePainted: $ => $.evolve({}),
    ThemeSaved: $ => {
      if ($.model.themeSave === 'stale') return $.evolve({ themeSave: 'saving' }).run(SaveSetupTheme.make($.model.picked))
      const saved = $.evolve({ themeSave: 'idle' })
      return $.model.leaving ? saved.run(leave($.model)) : saved
    },
    // A refused save still tries the pick made since, and never holds the person on the page.
    ThemeSaveFailed: ($, { message }) => {
      if ($.model.themeSave === 'stale') return $.evolve({ themeSave: 'saving' }).run(SaveSetupTheme.make($.model.picked))
      const refused = $.evolve({ themeSave: 'idle', error: message })
      return $.model.leaving ? refused.run(leave($.model)) : refused
    },
    ScreenSkipped: $ => {
      const screens = SetupScreens.of($.model.report)
      const index = SetupScreens.index(screens, $.model.screen)
      const next = screens[index + 1]?.id ?? 'done'
      const left = (screens[index]?.steps ?? []).filter(step => step.status === 'todo')
      return $.evolve({ screen: next, error: '' }).run(
        ...left.map(step => SkipOnboardingStep.make({ plugin: step.plugin, step: step.id, skipped: true })),
        PlaceSetupScreen.make({ screen: next }),
      )
    },
    ProjectPicked: ($, { project }) => $.evolve({ project }).run(KeepSetupProject.make({ project })),
    ProjectKept: $ => $.evolve({}),
    CloneRequested: ($, { parent, source }) => $.evolve({ cloning: { parent, source } }),
    CloneClosed: ($, { path }) =>
      path === '' ? $.evolve({ cloning: null }) : $.evolve({ cloning: null, project: path }).run(KeepSetupProject.make({ project: path })),
    TrustPressed: $ =>
      $.evolve({ running: 'harness/trust', error: '', trusted: current => [...current, $.model.project] }).run(
        RunOnboardingAction.make({ operation: 'trust.grant', input: $.model.project === '' ? { confirm: true } : { project: $.model.project, confirm: true } }),
      ),
    // Leaving loads the page again, which would drop a theme save in flight or still to come.
    Left: $ => {
      const leaving = $.evolve({ leaving: true })
      return $.model.themeSave === 'idle' ? leaving.run(leave($.model)) : leaving
    },
  },
  subscriptions: $ => [
    $.model.layout === 'page'
      ? Subscription.make('setup-url', SetupAddress.changes.pipe(Stream.map(() => OnboardingMessage.UrlMoved({ screen: SetupAddress.screen() }))))
      : false,
    Subscription.make(
      'generations',
      Stream.unwrap(KernelClient.use(client => Effect.succeed(client.generations))).pipe(
        Stream.drop(1),
        Stream.map(() => OnboardingMessage.Generation()),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ],
  view: (h, model) => view(h, model),
})

/** The card on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Onboarding = OnboardingNoDeps.pipe(
  Component.provide([
    LoadOnboarding.layer,
    RunOnboardingAction.layer,
    SkipOnboardingStep.layer,
    PlaceSetupScreen.layer,
    ResumeSetup.layer,
    PaintSetupTheme.layer,
    SaveSetupTheme.layer,
    KeepSetupProject.layer,
    LeaveSetup.layer,
  ]),
)
