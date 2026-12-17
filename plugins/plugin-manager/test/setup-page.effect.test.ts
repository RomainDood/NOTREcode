// @vitest-environment happy-dom
import { HtmlLocator, HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story, TestHost } from '@effect/ui/testing'
import { afterEach, assert, describe, it } from '@effect/vitest'
import type { OnboardingReport, OnboardingStepStatus } from '../src/contracts.ts'
import { themeCatalog } from '@notrecode/themes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PageThemeHost } from '@notrecode/web-plugin/page-theme'
import { Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import {
  KeepSetupProject,
  LeaveSetup,
  LoadOnboarding,
  Onboarding,
  OnboardingMessage,
  OnboardingNoDeps,
  PaintSetupTheme,
  PlaceSetupScreen,
  ResumeSetup,
  RunOnboardingAction,
  SaveSetupTheme,
  SkipOnboardingStep,
} from '../src/ui/onboarding.ts'
import { ThemeCards } from '@notrecode/themes/theme-cards'
import { readStart, writeStart } from '@notrecode/threads/web/start-memory'

/**
 * The full-page setup flow (`?setup`, owner round 34 item 12; Raycast's and Linear's first run): the first-run card's
 * steps one per screen, with the page's welcome, theme and closing screens around them, a progress bar, Back, Skip and
 * the arrow keys. It reads and writes through the same `onboarding.*` steps as `notre setup`.
 */

const step = (over: Partial<OnboardingStepStatus> & Pick<OnboardingStepStatus, 'plugin' | 'id' | 'title'>): OnboardingStepStatus => ({
  status: 'todo',
  optional: false,
  unattended: 'run',
  hint: `${over.title} hint.`,
  command: null,
  action: null,
  ...over,
})

const given: OnboardingReport = {
  complete: false,
  steps: [
    step({ plugin: 'harness', id: 'trust', title: 'Trust this project', status: 'done' }),
    step({ plugin: 'ai-accounts', id: 'adopt-logins', title: 'Use the CLI logins already on this machine', optional: true }),
    step({
      plugin: 'harness',
      id: 'model-source',
      title: 'Connect a model',
      action: { operation: 'accounts.adopt', input: {}, label: 'Adopt logins', prompts: [] },
    }),
    step({
      plugin: 'harness',
      id: 'approvals',
      title: 'Choose what agents may do unasked',
      action: {
        operation: 'config.set',
        input: { key: 'approvals.mode', value: '{{mode}}' },
        label: 'Set approvals',
        prompts: [{ key: 'mode', label: 'Approval mode', default: 'ask', choices: ['ask', 'auto-edit', 'full-access'], multiple: false, labels: [] }],
      },
    }),
    step({
      plugin: 'harness',
      id: 'first-thread',
      title: 'Explain this repo',
      optional: true,
      action: {
        operation: 'onboarding.explainRepo',
        input: { route: '{{account}}' },
        label: 'Explain this repo',
        prompts: [
          {
            key: 'account',
            label: 'Answered by',
            default: 'claude-code',
            choices: ['claude-code', 'codex'],
            multiple: false,
            labels: [
              { value: 'claude-code', label: 'Claude Code', detail: "Work · its CLI's own model, no cost per call" },
              { value: 'codex', label: 'Codex', detail: "Perso · its CLI's own model, no cost per call" },
            ],
          },
        ],
      },
    }),
  ],
}

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })
const title = Locator.attr('id', 'setup-title')
const page = Locator.attr('id', 'setup-page')

const opened = (screen: string) => HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given), page: true, screen })

const told = (screen: string) => Story.make(OnboardingNoDeps, { report: JSON.stringify(given), page: true, screen })

// The folder is this browser's own memory: each test starts as a browser that chose none.
afterEach(() => globalThis.localStorage.clear())

describe('the setup page', () => {
  it.effect('scene: the step body scrolls and the footer stays outside it, so Back and Continue are always reachable (r84)', () =>
    Effect.gen(function* () {
      const s = yield* opened('accounts')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(Locator.attr('id', 'setup-step'))
        .toExist()
        .expect(Locator.attr('data-setup-foot'))
        .toExist()
        .expect(button('Continue'))
        .toExist()
        .expect(Locator.attr('id', 'setup-step'))
        .toHaveText(/Connect your AI accounts/u)
    }),
  )

  it.effect('scene: welcome with one button and the progress bar, then theme; the arrow keys move both ways', () =>
    Effect.gen(function* () {
      const s = yield* opened('')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(title)
        .toHaveText('Welcome to NOTREcode')
        // One segment per screen: welcome, theme, accounts, project, approvals, the first task, done.
        .expect(Locator.attr('data-setup-segment'))
        .toHaveCount(7)
        .expect(Locator.attr('id', 'setup-position'))
        .toHaveText('1 of 7')
        .click(button('Get started'))
        .expectExact(PlaceSetupScreen.make({ screen: 'theme' }))
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
        .expect(title)
        .toHaveText('Choose your theme')
        .keydown(page, 'ArrowLeft')
        .expectExact(PlaceSetupScreen.make({ screen: 'welcome' }))
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
        .keydown(page, 'ArrowRight')
        .expectExact(PlaceSetupScreen.make({ screen: 'theme' }))
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
        .expect(title)
        .toHaveText('Choose your theme')
    }),
  )

  it.effect('scene: a theme card repaints and saves web.theme, and shows itself picked', () =>
    Effect.gen(function* () {
      const s = yield* opened('theme')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .click(button(/^Dark/u))
        .expectExact(PaintSetupTheme.make({ mode: 'dark' }), SaveSetupTheme.make({ mode: 'dark' }))
        .resolve(PaintSetupTheme, OnboardingMessage.ThemePainted())
        .resolve(SaveSetupTheme, OnboardingMessage.ThemeSaved())
        .expect(button(/^Dark/u))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('scene: the theme screen offers every theme as a card with its own picture; picking one paints and saves it (owner round 37)', () =>
    Effect.gen(function* () {
      const s = yield* opened('theme')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given, themes: ThemeCards.of(themeCatalog) }))
        .expect(Locator.attr('data-theme-name', 'koi-mosaic'))
        .toExist()
        .expect(Locator.attr('data-theme-scene', 'koi-pond'))
        .toExist()
        .expect(Locator.attr('data-theme-animated'))
        .toExist()
        .click(Locator.attr('data-theme-name', 'koi-pond'))
        .expectExact(PaintSetupTheme.make({ name: 'koi-pond' }), SaveSetupTheme.make({ name: 'koi-pond' }))
        .resolve(PaintSetupTheme, OnboardingMessage.ThemePainted())
        .resolve(SaveSetupTheme, OnboardingMessage.ThemeSaved())
        .expect(Locator.attr('data-theme-name', 'koi-pond'))
        .toHaveAttribute('aria-checked', 'true')
    }),
  )

  it.effect('scene: the accounts screen draws the Accounts view; Skip leaves each step left to do and moves on', () =>
    Effect.gen(function* () {
      const s = yield* opened('accounts')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(title)
        .toHaveText('Connect your AI accounts')
        .expect(Locator.attr('data-inline-accounts', 'setup'))
        .toExist()
        .click(button('Skip'))
        .expectExact(
          SkipOnboardingStep.make({ plugin: 'ai-accounts', step: 'adopt-logins', skipped: true }),
          SkipOnboardingStep.make({ plugin: 'harness', step: 'model-source', skipped: true }),
          PlaceSetupScreen.make({ screen: 'project' }),
        )
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
        .resolve(SkipOnboardingStep, OnboardingMessage.Done())
        .resolve(SkipOnboardingStep, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(title)
        .toHaveText('Choose a project')
    }),
  )

  it.effect('scene: a step screen has one action: it runs the step with the answer, the call the card and notre setup make, then moves on', () =>
    Effect.gen(function* () {
      const s = yield* opened('harness/approvals')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(title)
        .toHaveText('Choose what agents may do unasked')
        .expect(button('Continue'))
        .toBeAbsent()
        .click(button('Set approvals and continue'))
        .expectExact(RunOnboardingAction.make({ operation: 'config.set', input: { key: 'approvals.mode', value: 'ask' } }))
        .resolve(RunOnboardingAction, OnboardingMessage.ActionDone({ output: null }))
        .expectExact(LoadOnboarding.make(), PlaceSetupScreen.make({ screen: 'thread' }))
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
    }),
  )

  it.effect('scene: Explain this repo runs on the account picked, and the closing screen opens its answer (owner round 37)', () =>
    Effect.gen(function* () {
      const s = yield* opened('thread')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(title)
        .toHaveText('Explain this repo')
        .expect(Locator.attr('data-choice', 'codex'))
        .toExist()
        .click(Locator.attr('id', 'onboarding-harness-first-thread-account-codex'))
        .click(button('Explain this repo'))
        .expectExact(RunOnboardingAction.make({ operation: 'onboarding.explainRepo', input: { route: 'codex' } }))
        .resolve(RunOnboardingAction, OnboardingMessage.ActionDone({ output: { id: 'thread-1', title: 'Explain this repo', runId: 'run-1' } }))
        .expectExact(LoadOnboarding.make(), PlaceSetupScreen.make({ screen: 'done' }))
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
        .expect(title)
        .toHaveText('You’re all set')
        .click(button('See the answer'))
        .expectExact(LeaveSetup.make({ thread: 'thread-1', screen: '' }))
        .resolve(LeaveSetup, OnboardingMessage.Placed())
    }),
  )

  /** The recommended plugins with two of them, both ticked by default (Raycast's onboarding list). */
  const withPlugins: OnboardingReport = {
    ...given,
    steps: [
      ...given.steps.slice(0, -1),
      step({
        plugin: 'harness',
        id: 'recommended-plugins',
        title: 'Recommended plugins',
        optional: true,
        action: {
          operation: 'plugins.applyRecommended',
          input: { ids: '{{plugins}}' },
          label: 'Enable',
          prompts: [
            {
              key: 'plugins',
              label: 'Recommended plugins',
              default: 'agent-browser,whiteboard',
              choices: ['agent-browser', 'whiteboard'],
              multiple: true,
              labels: [
                { value: 'agent-browser', label: 'Browser', detail: null },
                { value: 'whiteboard', label: 'Whiteboard', detail: null },
              ],
            },
          ],
        },
      }),
      ...given.steps.slice(-1),
    ],
  }

  it.effect('scene: recommended plugins have one action, Enable N and continue, which enables the ticked ones then moves on (owner round 37)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(withPlugins), page: true, screen: 'plugins' })
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: withPlugins }))
        .expect(button('Continue'))
        .toBeAbsent()
        .expect(button('Enable'))
        .toBeAbsent()
        .click(Locator.attr('id', 'onboarding-harness-recommended-plugins-plugins-whiteboard'))
        .expect(button('Enable 1 plugin and continue'))
        .toHaveAttribute('data-setup-primary', '')
        .click(button('Enable 1 plugin and continue'))
        .expectExact(RunOnboardingAction.make({ operation: 'plugins.applyRecommended', input: { ids: 'agent-browser' } }))
        .resolve(RunOnboardingAction, OnboardingMessage.ActionDone({ output: null }))
        .expectExact(LoadOnboarding.make(), PlaceSetupScreen.make({ screen: 'thread' }))
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: withPlugins }))
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
        .expect(title)
        .toHaveText('Explain this repo')
    }),
  )

  it.effect('scene: Skip on the recommended plugins enables none and moves on', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(withPlugins), page: true, screen: 'plugins' })
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: withPlugins }))
        .click(button('Skip — keep them off'))
        .expectExact(SkipOnboardingStep.make({ plugin: 'harness', step: 'recommended-plugins', skipped: true }), PlaceSetupScreen.make({ screen: 'thread' }))
        .resolve(PlaceSetupScreen, OnboardingMessage.Placed())
        .resolve(SkipOnboardingStep, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: withPlugins }))
    }),
  )

  it.effect('scene: Finish later leaves for the app from any screen, keeping the place it left (owner round 37)', () =>
    Effect.gen(function* () {
      const s = yield* opened('theme')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .click(button('Finish later'))
        .expectExact(LeaveSetup.make({ thread: '', screen: 'theme' }))
        // Leaving writes to the installation first: the button says so, and takes no second press.
        .expect(button('Saving…'))
        .toBeDisabled()
        .resolve(LeaveSetup, OnboardingMessage.Placed())
    }),
  )

  it.effect('scene: returning opens where the person left, and re-checks the accounts first (owner round 37)', () =>
    Effect.gen(function* () {
      const left: OnboardingReport = { ...given, resume: { screen: 'harness/approvals', savedAt: 1 } }
      const s = yield* opened('')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: left }))
        .expectExact(ResumeSetup.make({ screen: 'harness/approvals' }))
        .expect(title)
        .toHaveText('Choose what agents may do unasked')
        .resolve(ResumeSetup, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: left }))
        // Once resumed, a reload of the report never moves the person again.
        .expect(title)
        .toHaveText('Choose what agents may do unasked')
    }),
  )

  it.effect('scene: a saved place already finished resumes on the first screen still to do', () =>
    Effect.gen(function* () {
      const left: OnboardingReport = {
        ...given,
        steps: given.steps.map(each => (each.id === 'first-thread' ? { ...each, status: 'done' } : each)),
        resume: { screen: 'thread', savedAt: 1 },
      }
      const s = yield* opened('')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: left }))
        .expectExact(ResumeSetup.make({ screen: 'accounts' }))
        .expect(title)
        .toHaveText('Connect your AI accounts')
        .resolve(ResumeSetup, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: left }))
    }),
  )

  it.effect('scene: an address that names a screen wins over the saved place', () =>
    Effect.gen(function* () {
      const s = yield* opened('theme')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: { ...given, resume: { screen: 'harness/approvals', savedAt: 1 } } }))
        .expect(title)
        .toHaveText('Choose your theme')
    }),
  )

  it.effect('scene: the closing screen finishes setup, which forgets the place', () =>
    Effect.gen(function* () {
      const s = yield* opened('done')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(button('Finish later'))
        .toBeAbsent()
        .click(button('Open NOTREcode'))
        .expectExact(LeaveSetup.make({ thread: '', screen: '' }))
        .resolve(LeaveSetup, OnboardingMessage.Placed())
    }),
  )

  it.effect('theme picks save one at a time, and the last one picked is saved last (#38)', () =>
    Effect.gen(function* () {
      const s = yield* told('theme')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .send(OnboardingMessage.ThemeNamePicked({ name: 'koi-pond' }))
        .expectExact(PaintSetupTheme.make({ name: 'koi-pond' }), SaveSetupTheme.make({ name: 'koi-pond' }))
        .resolve(PaintSetupTheme, OnboardingMessage.ThemePainted())
        // Both picks paint at once; neither starts a second save beside the one in flight.
        .keepPending(SaveSetupTheme)
        .send(OnboardingMessage.ThemeNamePicked({ name: 'snow-pines' }))
        .expectExact(SaveSetupTheme.make({ name: 'koi-pond' }), PaintSetupTheme.make({ name: 'snow-pines' }))
        .resolve(PaintSetupTheme, OnboardingMessage.ThemePainted())
        .keepPending(SaveSetupTheme)
        .send(OnboardingMessage.ThemePicked({ mode: 'dark' }))
        .expectExact(SaveSetupTheme.make({ name: 'koi-pond' }), PaintSetupTheme.make({ mode: 'dark', name: 'snow-pines' }))
        .resolve(PaintSetupTheme, OnboardingMessage.ThemePainted())
        .resolve(SaveSetupTheme, OnboardingMessage.ThemeSaved())
        .expectExact(SaveSetupTheme.make({ mode: 'dark', name: 'snow-pines' }))
        .resolve(SaveSetupTheme, OnboardingMessage.ThemeSaved())
        .expectExact()
    }),
  )

  it.effect('leaving waits for the theme being saved, and a refused save still leaves (#38)', () =>
    Effect.gen(function* () {
      for (const answer of [OnboardingMessage.ThemeSaved(), OnboardingMessage.ThemeSaveFailed({ message: 'refused' })]) {
        const s = yield* told('theme')
        s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
          .send(OnboardingMessage.ThemeNamePicked({ name: 'moss' }))
          .resolve(PaintSetupTheme, OnboardingMessage.ThemePainted())
          .keepPending(SaveSetupTheme)
          .send(OnboardingMessage.Left())
          .expectExact(SaveSetupTheme.make({ name: 'moss' }))
          .resolve(SaveSetupTheme, answer)
          .expectExact(LeaveSetup.make({ thread: '', screen: 'theme' }))
          .resolve(LeaveSetup, OnboardingMessage.Placed())
      }
    }),
  )

  it.effect('a picked or cloned folder is kept for the new-thread page; closing the clone form keeps the one there was (#38)', () =>
    Effect.gen(function* () {
      const s = yield* told('project')
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .send(OnboardingMessage.ProjectPicked({ project: '/work/acme' }))
        .expectExact(KeepSetupProject.make({ project: '/work/acme' }))
        .resolve(KeepSetupProject, OnboardingMessage.ProjectKept())
        .send(OnboardingMessage.CloneClosed({ path: '' }))
        .expectExact()
        .send(OnboardingMessage.CloneClosed({ path: '/work/cloned' }))
        .expectExact(KeepSetupProject.make({ project: '/work/cloned' }))
        .resolve(KeepSetupProject, OnboardingMessage.ProjectKept())
    }),
  )

  it.effect('scene: setup opens again on the folder this browser kept, never on one of another machine (#38)', () =>
    Effect.gen(function* () {
      writeStart({ project: '/work/acme', host: '' })
      const kept = yield* opened('thread')
      kept
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(page)
        .toHaveText(/The agent reads acme and explains it/u)
      writeStart({ project: '/work/acme', host: 'build-box' })
      const remote = yield* opened('thread')
      remote
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
        .expect(page)
        .toHaveText(/The agent reads this project and explains it/u)
      assert.deepStrictEqual(readStart(), { project: '/work/acme', host: 'build-box' }, 'opening setup changes nothing')
    }),
  )

  it.effect('a server that never answers a write does not keep the person on Saving… (#38)', () =>
    Effect.gen(function* () {
      const writes: Array<string> = []
      const [saving, settling, placed] = yield* Effect.all([Deferred.make<void>(), Deferred.make<void>(), Deferred.make<void>()])
      const kernel = yield* SceneKernel.make({
        scene: 'setup-unanswered',
        fixtures: [
          { operation: 'onboarding.status', reply: { ok: true, output: given } },
          { operation: 'onboarding.place', reply: { ok: true, output: { screen: 'theme', savedAt: 1 } } },
        ],
      })
      const client: typeof kernel.client = {
        ...kernel.client,
        invoke: (operation, input, options) => {
          const answer = kernel.client.invoke(operation, input, options)
          return operation.id === 'onboarding.place' ? Effect.ensuring(answer, Deferred.succeed(placed, undefined)) : answer
        },
        // The setting may well be written: only the answer is missing.
        invokeById: (operation, input, options) => {
          if (operation !== 'config.set') return kernel.client.invokeById(operation, input, options)
          writes.push(JSON.stringify(input))
          return Deferred.succeed(writes.length === 1 ? saving : settling, undefined).pipe(Effect.andThen(Effect.never))
        },
      }
      const theme = PageThemeHost.of({
        stored: () => ({ mode: 'system', name: 'default' }),
        paint: pick => Effect.succeed({ mode: pick.mode ?? 'system', name: pick.name ?? 'default' }),
      })
      const play = yield* HtmlPlay.make(Onboarding, { report: JSON.stringify(given), page: true, screen: 'theme' }).pipe(
        Effect.provide(TestHost.layer()),
        Effect.provideService(KernelClient, KernelClient.of(client)),
        Effect.provideService(PageThemeHost, theme),
      )
      yield* play.click(button(/^Dark/u))
      yield* Deferred.await(saving)
      yield* play.click(button('Finish later'))
      yield* play.expect(button('Saving…')).toBeDisabled()
      yield* TestClock.adjust('15 seconds')
      yield* Deferred.await(settling)
      yield* TestClock.adjust('15 seconds')
      yield* Deferred.await(placed)
      assert.deepStrictEqual(writes, ['{"key":"web.theme","value":{"mode":"dark","name":"default"}}', '{"key":"web.setupOpens","value":"never"}'])
    }),
  )
})
