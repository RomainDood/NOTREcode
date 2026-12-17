import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { click, fill, openSession, platform, press, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * A pending `questions.ask` card survives leaving its thread and coming back: the remount reads the question the parked
 * call asked (`questions.get` by tool call), the person answers once, the parked run resumes and the card then shows the
 * answer instead of the choices — and a second answer refuses, because the question is no longer pending. That round
 * trip is the whole point: a remount must not take the same decision twice, and it must not lose the decision either.
 *
 * The second attempt is the CLI's, on the same installation. An agent principal never gets there (`questions.answer`
 * refuses one before reading the question), and an answered card draws no Answer button, so the stored row is what
 * proves the refusal.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const cliMain = `${import.meta.dirname}/../../cli/src/main.ts`

const prompt = 'Ask me before you ship'
const asked = 'Ship the release?'
const card = '[data-question]'
const script = JSON.stringify([
  {
    match: 'Ask me',
    toolCalls: [
      {
        name: 'questions_ask',
        params: {
          questions: [
            {
              question: asked,
              options: [
                { label: 'Yes', preview: '<p id="v">Ship it</p>' },
                { label: 'No', preview: '<p>Wait for the review</p>' },
              ],
              allowCustom: true,
            },
          ],
        },
      },
    ],
  },
  { match: 'Ask me', text: ['Noted the answer.'] },
])

/**
 * The dev app's one agent may call the demo tool and the goal tools; the ask-the-user tool is not among them, so a
 * scripted turn cannot ask a question until this session's agent gains it. `agent-loop.agents` is the product's own
 * setting for that, and the running app re-reads the config as its next generation — no dev-only switch is needed.
 */
const agentTools = '[{"id":"default","tools":["questions.ask"]}]'

/** One `notre` command on the session's home: the same installation the browser drives. */
const notre = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cliMain, ...options.args], {
            cwd: options.home,
            env: { HOME: options.home, NOTRECODE_HOME: options.home },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        const [code, stdout, stderr] = yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )

        return { code: Number(code), stdout, stderr }
      }),
    )
  })

/** A command that must work: anything else is the environment, not the behavior under test. */
const works = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.flatMap(notre(options), result =>
    result.code === 0
      ? Effect.succeed(result.stdout)
      : Effect.die(new Error(`notre ${options.args.join(' ')} exited ${result.code}: ${result.stdout}${result.stderr}`)),
  )

/**
 * A thread the sidebar lists, picked as a person does. `notre threads new` sends nothing, so its row is in the folded
 * "Empty drafts" group from the first draw (dogfood 2026-12-04, row 20): opening the group shows it, one press.
 */
const rowOf = (page: Page, text: string) =>
  Effect.promise(async () => {
    const row = page.locator('#threads [data-thread]', { hasText: text }).first()
    if ((await row.count()) === 0) await page.locator('[data-extra-group="drafts"] button[aria-expanded="false"]').click()
    await row.click()
  })

/**
 * A thread nothing was sent in: once its facts arrive the list folds it into Empty drafts (83fa94940), so whether a bare
 * row click finds it depends on that race. Wait for the group and unfold it first.
 */
const draftOf = (page: Page, text: string) =>
  Effect.promise(async () => {
    const drafts = page.locator('#threads [data-extra-group="drafts"]')
    await drafts.waitFor({ state: 'attached', timeout: 30_000 })
    const folded = drafts.locator('button[aria-expanded="false"]')
    if ((await folded.count()) > 0) await folded.click()
  }).pipe(Effect.andThen(rowOf(page, text)))

const Asked = Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String, status: Schema.String }))

describe('web: the question card after leaving the thread and coming back', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the remount reloads the pending question, answers it once, resumes the run, and a second answer is refused',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, home } = yield* openSession(script)
          yield* works({ home, args: ['config', 'set', 'agent-loop.agents', agentTools] })
          yield* works({ home, args: ['threads', 'new', 'Other thread'] })
          const page = yield* open(desktop)

          yield* fill(page, '#message-draft', prompt)
          yield* press(page, '#message-draft', 'Enter')
          // Bounded: a card that never appears must name its selector, not spend the test's whole budget.
          yield* seeVisible(page, `${card}[data-question="open"]`, 30_000)
          yield* seeText(page, card, asked)
          // Each choice's own preview draws in a sandboxed, no-network frame.
          const previews = page.locator(`${card} [aria-label="Choices"] iframe`)
          assert.strictEqual(yield* Effect.promise(() => previews.count()), 2, 'one preview per option')
          for (let index = 0; index < 2; index += 1)
            assert.strictEqual(yield* Effect.promise(() => previews.nth(index).getAttribute('sandbox')), 'allow-scripts')
          yield* Effect.promise(() => page.frameLocator(`${card} [aria-label="Choices"] iframe`).first().locator('#v').waitFor({ timeout: 10_000 }))
          const asking = page.url()

          // Another thread, then back: the timeline unmounts, and the card is mounted again on the parked call.
          yield* draftOf(page, 'Other thread')
          yield* Effect.promise(() => page.locator(card).first().waitFor({ state: 'detached', timeout: 0 }))
          // The address bar follows the panel's thread once it drew: wait for it rather than reading it mid-switch.
          yield* Effect.promise(() => page.waitForURL(url => url.toString() !== asking, { timeout: 10_000 }))
          assert.notStrictEqual(page.url(), asking, 'the sidebar row moved the panel to the other thread')
          yield* rowOf(page, prompt)
          yield* seeVisible(page, `${card}[data-question="open"]`, 30_000)
          yield* seeText(page, card, asked)

          // The one answer, from the card the remount drew.
          yield* click(page, 'button', 'Yes')
          yield* click(page, 'button', 'Answer')
          yield* seeAttached(page, `${card}[data-question="answered"]`)
          yield* seeText(page, card, 'Answered: Yes')
          yield* seeText(page, '#messages', 'Noted the answer.')
          yield* seeAttached(page, '[data-part="tool"][data-status="done"]')
          yield* seeAttached(page, '#run-state[data-state="completed"]')
          assert.strictEqual(
            yield* Effect.promise(() => page.getByRole('button', { name: 'Answer', exact: true }).count()),
            0,
            'an answered card draws no Answer button',
          )

          // The row that answer settled: the second attempt has nothing left to take.
          const listed = Schema.decodeUnknownSync(Asked)(JSON.parse(yield* works({ home, args: ['questions', 'list', '--status', 'all', '--json'] })))
          assert.deepStrictEqual(
            listed.map(question => [question.question, question.status]),
            [[asked, 'answered']],
            'one question, answered',
          )
          const [question] = listed
          if (question === undefined) return yield* Effect.die(new Error('questions list named no question'))

          const second = yield* notre({ home, args: ['questions', 'answer', question.id, '--selected', '["No"]'] })
          assert.notStrictEqual(second.code, 0, `a second answer is refused: ${second.stdout}${second.stderr}`)
          assert.include(`${second.stdout}${second.stderr}`, 'already answered', 'the refusal names the answered question')
          yield* seeText(page, card, 'Answered: Yes')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // Justified: one dev process (Vite and the runtime), Chromium, and four CLI boots on the same home.
      120_000,
    )
  })
})
