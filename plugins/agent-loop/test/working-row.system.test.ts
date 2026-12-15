import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, notreCli, openSession, platform, press, seeText } from '@notrecode/web-plugin/testing'

/**
 * The Working card above the composer names the tool call the turn runs: while a shell call is held open by a gate file,
 * the card carries the command it runs. The card is not drawn while the turn has no call to name (the empty placeholder an
 * effect test covers: `live-work.effect.test.ts`); this browser check proves the card draws once it has its row.
 *
 * Screenshots under `plugins/agent-loop/artifacts/working-row/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop = { name: 'desktop', width: 1280, height: 800 } as const

describe('web: the Working card names the tool call it holds', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the Working card with the running command while a tool call runs',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-working-row-' })
          const gate = path.join(gates, 'open')
          yield* Effect.addFinalizer(() => Effect.ignore(fs.writeFileString(gate, '')))
          const script = JSON.stringify([
            // One quick call first, so the card's island is mounted before the call it will name arrives.
            { match: 'Think first', toolCalls: [{ id: 'warm', name: 'shell_run', params: { command: 'sleep 0.5' } }] },
            {
              match: 'Think first',
              toolCalls: [
                {
                  id: 'think-1',
                  name: 'shell_run',
                  params: { command: `while [ ! -e ${gate} ]; do sleep 0.05; done` },
                },
              ],
            },
            { match: 'Think first', text: ['Done.'] },
          ])
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'working-row'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])],
            ['config', 'set', 'approvals.mode', 'full-access'],
          ])
            yield* notreCli(home, args)
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'Think first')
          yield* press(page, '#message-draft', 'Enter')
          yield* Effect.promise(() =>
            page.locator('#messages [data-part="calls-head"][data-status="running"]', { hasText: 'while' }).waitFor({ timeout: 60_000 }),
          )
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => (document.querySelector('[data-part="working-items"] [data-part="working-detail"]')?.textContent ?? '').includes('while'),
              undefined,
              { timeout: 30_000 },
            ),
          )
          const card = page.locator('[data-part="working-items"] [data-part="working"]')
          const detail = yield* Effect.promise(() => card.locator('[data-part="working-detail"]').innerText())

          // The working words shimmer instead of spinning beside them.
          const animations = (selector: string) =>
            Effect.promise(() =>
              page.evaluate(query => Array.from(document.querySelectorAll(query)).map(element => getComputedStyle(element).animationName), selector),
            )
          const spinning = yield* animations('[data-part="working-items"] [data-part="working"] *, [data-running-tool], [data-running-tool] *')
          assert.deepStrictEqual(
            spinning.filter(name => name === 'spin'),
            [],
            'no element of the Working row or the running tool spins',
          )
          assert.deepStrictEqual(
            yield* animations('[data-part="working-items"] [data-part="working"] [data-shimmer]'),
            ['none'],
            'reduced motion leaves the Working card word plain',
          )
          yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'no-preference' }))
          assert.deepStrictEqual(
            yield* animations('[data-part="working-items"] [data-part="working"] [data-shimmer]'),
            ['shimmer'],
            'the Working card word shimmers',
          )
          assert.deepStrictEqual(yield* animations('#messages [data-part="working"] [data-shimmer]'), ['shimmer'], 'the timeline Working label shimmers')
          yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'reduce' }))
          yield* paths.shoot(page, 'working-row/desktop-01-running-tool.png')

          yield* fs.writeFileString(gate, '')
          yield* seeText(page, '#messages', 'Done.')
          yield* paths.shoot(page, 'working-row/desktop-02-done.png')

          assert.include(detail, 'while', 'the card names the running command')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
