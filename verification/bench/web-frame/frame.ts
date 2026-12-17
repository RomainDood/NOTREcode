/**
 * What a frame of the built web page costs during the everyday interactions: typing in the composer, scrolling a long
 * thread, opening the palette and switching threads.
 *
 *   node verification/bench/web-frame/frame.ts [--messages 2000] [--rounds 3] [--profile <dir>] [--minify]
 *
 * Builds the page (production mode, unminified unless `--minify`, so a CPU profile names its functions), seeds a scratch
 * home in `/tmp` over the SDK with one long thread and one short one, starts `notre serve` from source on that home with
 * `NOTRECODE_WEB_DIST` naming the build, signs the owner in with a `web.login` link and drives Chromium with Playwright (the
 * browser the web tests use).
 *
 * Per interaction it reports, from the Chrome DevTools Protocol, the main thread's task, script, style and layout time
 * divided by the number of actions (one keystroke, one wheel event, one palette open, one switch), the longest animation
 * frame and the `long-animation-frame` entries over 50 ms. `--profile <dir>` also writes one `.cpuprofile` per
 * interaction (open it in Chrome DevTools › Performance) and prints the top self-time functions. JSON lines, no timing
 * assertion.
 */
import { testOwnerEnv } from '@notrecode/host'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { connectLocal } from '../../../packages/sdk/src/index.ts'
import { buildWeb } from '../../../apps/web/src/build.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

interface Keyboard {
  readonly type: (text: string, options: { readonly delay: number }) => Promise<void>
  readonly press: (key: string) => Promise<void>
}
interface CdpSession {
  send(method: 'Performance.getMetrics'): Promise<{ readonly metrics: ReadonlyArray<Metric> }>
  send(method: 'Profiler.stop'): Promise<{ readonly profile: CpuProfile }>
  send(method: 'Performance.enable' | 'Profiler.enable' | 'Profiler.start'): Promise<void>
  send(method: 'Profiler.setSamplingInterval', params: { readonly interval: number }): Promise<void>
}
interface PageLike {
  readonly goto: (url: string) => Promise<void>
  readonly waitForSelector: (selector: string, options: { readonly state: 'attached' | 'visible' | 'hidden'; readonly timeout: number }) => Promise<void>
  readonly evaluate: <A, I>(fn: (input: I) => A | Promise<A>, input: I) => Promise<A>
  readonly click: (selector: string) => Promise<void>
  readonly addInitScript: (fn: () => void) => Promise<void>
  readonly keyboard: Keyboard
  readonly mouse: { readonly wheel: (deltaX: number, deltaY: number) => Promise<void>; readonly move: (x: number, y: number) => Promise<void> }
  readonly context: () => { readonly newCDPSession: (page: PageLike) => Promise<CdpSession> }
}
interface BrowserLike {
  readonly newPage: (options: { readonly viewport: { readonly width: number; readonly height: number } }) => Promise<PageLike>
  readonly close: () => Promise<void>
}
interface ChromiumModule {
  readonly chromium: { readonly launch: () => Promise<BrowserLike> }
}
interface Metric {
  readonly name: string
  readonly value: number
}
interface ProfileNode {
  readonly id: number
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }
}
interface CpuProfile {
  readonly nodes: ReadonlyArray<ProfileNode>
  readonly samples: ReadonlyArray<number>
  readonly timeDeltas: ReadonlyArray<number>
}
interface Frames {
  readonly count: number
  readonly maxMs: number
  readonly blockingMs: number
  readonly scripts: ReadonlyArray<string>
  readonly slowInputs: number
  readonly worstInputMs: number
}
interface Counts {
  readonly frames: number
  readonly events: number
}

const round = (value: number) => Math.round(value * 10) / 10
const flag = (name: string) => {
  const args = globalThis.process?.argv ?? []
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : (args[at + 1] ?? '')
}
const has = (name: string) => (globalThis.process?.argv ?? []).includes(`--${name}`)

/** The top self-time functions of a CPU profile, as `ms function url:line`. */
const topSelf = (profile: CpuProfile, limit: number) => {
  const byId = new Map(profile.nodes.map(node => [node.id, node]))
  const self = new Map<string, number>()
  profile.samples.forEach((id, index) => {
    const node = byId.get(id)
    if (node === undefined) return
    const frame = node.callFrame
    if (frame.functionName === '(idle)' || frame.functionName === '(program)') return
    const file = frame.url.split('/').at(-1) ?? ''
    const key = `${frame.functionName || '(anonymous)'} ${file}:${frame.lineNumber + 1}`
    self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[index] ?? 0) / 1000)
  })
  return [...self.entries()]
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([key, ms]) => `${round(ms)} ${key}`)
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const messages = Number(flag('messages') ?? '2000')
  const rounds = Number(flag('rounds') ?? '3')
  const profileDir = flag('profile')
  const here = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))
  const repo = path.resolve(here, '../../..')
  const scratch = path.join('/tmp/notre-web-frame', `frame-${WallClock.currentTimeMillis()}`)
  const home = path.join(scratch, 'home')
  // Kept beside the profiles, so a profile's `file:line` can be read in the chunk it names.
  const dist = profileDir === undefined ? path.join(scratch, 'dist') : path.join(profileDir, 'dist')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(scratch, { recursive: true })))

  yield* buildWeb({ write: true, outDir: dist, minify: has('minify') })

  const seeded = yield* Effect.promise(async () => {
    const notrecode = connectLocal({ home, project: null })
    try {
      const seed = async (title: string, count: number) => {
        const thread = await notrecode.threads.create({ title })
        for (let index = 1; index <= count; index++)
          await notrecode.messages.send({
            thread: thread.id,
            parts:
              index % 3 === 0
                ? [
                    {
                      _tag: 'Text',
                      text: `Paragraph ${index}: the timeline draws a window, not the history, and this sentence is long enough to wrap on a narrow screen.`,
                    },
                    { _tag: 'ToolCall', callId: `call-${index}`, tool: 'read_file', input: { path: `apps/web/src/web/step-${index}.ts` } },
                    { _tag: 'ToolResult', callId: `call-${index}`, output: `export const step = ${index}\n`, isError: false },
                  ]
                : [{ _tag: 'Text', text: `Message ${index} of the frame bench.` }],
          })
        return thread.id
      }
      return { long: await seed('Frame bench: long thread', messages), short: await seed('Frame bench: short thread', 30) }
    } finally {
      await notrecode.close()
    }
  })

  const env = { NOTRECODE_HOME: home, HOME: home, NOTRECODE_OPEN: '0', NOTRECODE_WEB_DIST: dist, NODE_NO_WARNINGS: '1' }
  const cli = path.join(repo, 'apps/cli/src/main.ts')
  for (const [key, value] of [
    ['web.setupOpens', 'never'],
    ['web.settingsOpensIn', 'overlay'],
  ] as const) {
    const set = yield* spawner.spawn(ChildProcess.make(globalThis.process.execPath, [cli, 'config', 'set', key, value], { cwd: home, env, extendEnv: true }))
    yield* Effect.forkScoped(Stream.runDrain(set.stdout))
    yield* Effect.forkScoped(Stream.runDrain(set.stderr))
    yield* set.exitCode
  }
  const server = yield* spawner.spawn(
    ChildProcess.make(globalThis.process.execPath, [cli, 'serve', '--no-hot', '--port', '0'], {
      cwd: home,
      env: { ...env, ...(yield* testOwnerEnv) },
      extendEnv: true,
    }),
  )
  yield* Effect.addFinalizer(() => Effect.ignore(server.kill({ killSignal: 'SIGTERM' })))
  yield* Effect.forkScoped(Stream.runDrain(server.stderr))
  const address = yield* server.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter(line => line.startsWith('http://')),
    Stream.runHead,
    Effect.timeoutOption('120 seconds'),
    Effect.map(Option.flatten),
  )
  if (address._tag === 'None') return yield* Effect.die(new Error('notre serve never printed its address'))
  const url = address.value.trim()
  const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()
  const link = yield* Effect.promise(async () => {
    const response = await fetch(`${url}/invoke/web.login`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    // SAFETY: `web.login` answers `{ link }` to the owner credential; a missing link fails the navigation below.
    return ((await response.json()) as { readonly link: string }).link
  })

  const playwrightHref = import.meta.resolve('../../../apps/web/node_modules/@playwright/test/index.mjs')
  // SAFETY: `playwrightHref` resolves the Playwright build the web tests use, whose only export this needs is `chromium`.
  const { chromium } = (yield* Effect.promise(() => import(playwrightHref))) as ChromiumModule
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch()),
    candidate => Effect.promise(() => candidate.close()),
  )
  const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
  yield* Effect.promise(() =>
    page.addInitScript(() => {
      const frames: Array<{ duration: number; blockingDuration: number; scripts: Array<string> }> = []
      const events: Array<{ interactionId: number; duration: number }> = []
      Object.assign(globalThis, { __frames: frames, __events: events })
      // `durationThreshold` (Event Timing) is not in the DOM library's `PerformanceObserverInit` yet.
      const eventTiming = { type: 'event', buffered: true, durationThreshold: 16 }
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          // SAFETY: an `event` entry is a `PerformanceEventTiming`, which carries `interactionId` in Chromium.
          const timing = entry as PerformanceEntry & { readonly interactionId: number }
          if (timing.interactionId > 0) events.push({ interactionId: timing.interactionId, duration: timing.duration })
        }
      }).observe(eventTiming)
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          // SAFETY: a `long-animation-frame` entry carries these fields in Chromium 123+.
          const frame = entry as PerformanceEntry & {
            readonly blockingDuration: number
            readonly scripts: ReadonlyArray<{
              readonly duration: number
              readonly invoker: string
              readonly sourceFunctionName: string
              readonly sourceURL: string
            }>
          }
          frames.push({
            duration: frame.duration,
            blockingDuration: frame.blockingDuration,
            scripts: frame.scripts.map(
              script => `${Math.round(script.duration)}ms ${script.invoker} ${script.sourceFunctionName} ${script.sourceURL.split('/').at(-1) ?? ''}`,
            ),
          })
        }
      }).observe({ type: 'long-animation-frame', buffered: true })
    }),
  )
  const cdp = yield* Effect.promise(() => page.context().newCDPSession(page))
  yield* Effect.promise(() => cdp.send('Performance.enable'))
  yield* Effect.promise(() => cdp.send('Profiler.enable'))
  yield* Effect.promise(() => cdp.send('Profiler.setSamplingInterval', { interval: 200 }))
  yield* Effect.promise(() => page.goto(link))
  yield* Effect.promise(() => page.waitForSelector(`#select-${seeded.long}`, { state: 'attached', timeout: 120_000 }))

  const metrics = () =>
    Effect.promise(async () => {
      const answer = await cdp.send('Performance.getMetrics')
      return new Map(answer.metrics.map(metric => [metric.name, metric.value]))
    })
  /** Two frames and an idle period: what the interaction scheduled has run. */
  const settle = () =>
    Effect.promise(() =>
      page.evaluate(
        () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(() => resolve(), { timeout: 2000 })))),
        undefined,
      ),
    )
  /** What the observers above saw since `from`: the long animation frames and the inputs that took 16 ms or more to paint. */
  const framesSince = (from: Counts) =>
    Effect.promise(() =>
      page.evaluate((start: Counts): Frames => {
        // SAFETY: the init script above put `__frames` and `__events` on the page.
        const seen = globalThis as unknown as {
          readonly __frames: ReadonlyArray<{ duration: number; blockingDuration: number; scripts: ReadonlyArray<string> }>
          readonly __events: ReadonlyArray<{ interactionId: number; duration: number }>
        }
        const all = seen.__frames.slice(start.frames)
        const inputs = new Map<number, number>()
        for (const event of seen.__events.slice(start.events)) inputs.set(event.interactionId, Math.max(inputs.get(event.interactionId) ?? 0, event.duration))
        return {
          count: all.length,
          maxMs: Math.round(Math.max(0, ...all.map(frame => frame.duration))),
          blockingMs: Math.round(all.reduce((sum, frame) => sum + frame.blockingDuration, 0)),
          scripts: all.flatMap(frame => frame.scripts).slice(0, 6),
          slowInputs: inputs.size,
          worstInputMs: Math.round(Math.max(0, ...inputs.values())),
        }
      }, from),
    )
  const counts = () =>
    Effect.promise(() =>
      page.evaluate((): Counts => {
        // SAFETY: the init script above put `__frames` and `__events` on the page.
        const seen = globalThis as unknown as { readonly __frames: ReadonlyArray<unknown>; readonly __events: ReadonlyArray<unknown> }
        return { frames: seen.__frames.length, events: seen.__events.length }
      }, undefined),
    )

  const measure = <A>(name: string, actions: number, interaction: Effect.Effect<A>) =>
    Effect.gen(function* () {
      yield* settle()
      const frameStart = yield* counts()
      const before = yield* metrics()
      if (profileDir !== undefined) yield* Effect.promise(() => cdp.send('Profiler.start'))
      const wallStart = performance.now()
      yield* interaction
      yield* settle()
      const wallMs = performance.now() - wallStart
      const after = yield* metrics()
      const delta = (metric: string) => ((after.get(metric) ?? 0) - (before.get(metric) ?? 0)) * 1000
      const frames = yield* framesSince(frameStart)
      const top = yield* Effect.gen(function* () {
        if (profileDir === undefined) return []
        const stopped = yield* Effect.promise(() => cdp.send('Profiler.stop'))
        yield* fs.makeDirectory(profileDir, { recursive: true })
        yield* fs.writeFileString(path.join(profileDir, `${name}.cpuprofile`), JSON.stringify(stopped.profile))

        return topSelf(stopped.profile, 12)
      })
      const per = (metric: string) => round(delta(metric) / actions)
      const line = {
        interaction: name,
        messages,
        actions,
        wallMs: Math.round(wallMs),
        taskMsPerAction: per('TaskDuration'),
        scriptMsPerAction: per('ScriptDuration'),
        styleMsPerAction: per('RecalcStyleDuration'),
        layoutMsPerAction: per('LayoutDuration'),
        slowInputs: frames.slowInputs,
        worstInputMs: frames.worstInputMs,
        longFrames: frames.count,
        longestFrameMs: frames.maxMs,
        blockingMs: frames.blockingMs,
        longFrameScripts: frames.scripts,
        topSelfMs: top,
      }
      yield* Console.log(JSON.stringify(line))

      return line
    })

  const visible = (selector: string) => Effect.promise(() => page.waitForSelector(selector, { state: 'visible', timeout: 30_000 }))
  const longRows = () =>
    Effect.promise(() =>
      page.evaluate(
        (marker: string) =>
          new Promise<void>(resolve => {
            const check = () => (document.querySelector('#messages')?.textContent?.includes(marker) === true ? resolve() : requestAnimationFrame(check))
            check()
          }),
        `Message ${messages - (messages % 3 === 0 ? 1 : 0)} of the frame bench.`,
      ),
    )
  const shortRows = () =>
    Effect.promise(() =>
      page.evaluate(
        () =>
          new Promise<void>(resolve => {
            const check = () =>
              document.querySelector('#messages')?.textContent?.includes('Message 29 of the frame bench.') === true ? resolve() : requestAnimationFrame(check)
            check()
          }),
        undefined,
      ),
    )

  yield* measure('open-long-thread', 1, Effect.promise(() => page.click(`#select-${seeded.long}`)).pipe(Effect.andThen(longRows())))
  for (let round = 0; round < rounds; round++) {
    yield* measure(
      'type-in-composer',
      82,
      Effect.promise(async () => {
        await page.click('notre-composer-editor')
        await page.keyboard.type('the quick brown fox jumps over the lazy d', { delay: 40 })
        for (let index = 0; index < 41; index++) await page.keyboard.press('Backspace')
      }).pipe(Effect.andThen(Effect.void)),
    )
    yield* measure(
      'scroll-long-thread',
      40,
      Effect.promise(async () => {
        const box = await page.evaluate(() => {
          const rect = document.querySelector('#messages')?.getBoundingClientRect()
          return rect === undefined ? null : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        }, undefined)
        if (box === null) return
        await page.mouse.move(box.x, box.y)
        for (let step = 0; step < 20; step++) {
          await page.mouse.wheel(0, -800)
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())), undefined)
        }
        for (let step = 0; step < 20; step++) {
          await page.mouse.wheel(0, 800)
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())), undefined)
        }
      }),
    )
    yield* measure('open-palette', 1, Effect.promise(() => page.keyboard.press('ControlOrMeta+k')).pipe(Effect.andThen(visible('#palette-input'))))
    yield* measure(
      'type-in-palette',
      5,
      Effect.promise(() => page.keyboard.type('runs ', { delay: 40 })),
    )
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* Effect.promise(() => page.waitForSelector('#palette-input', { state: 'hidden', timeout: 30_000 }))
    yield* measure(
      'switch-thread',
      2,
      Effect.promise(() => page.click(`#select-${seeded.short}`)).pipe(
        Effect.andThen(shortRows()),
        Effect.andThen(Effect.promise(() => page.click(`#select-${seeded.long}`))),
        Effect.andThen(longRows()),
      ),
    )
  }
})

program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise).catch(error => {
  console.error(error)
  globalThis.process.exitCode = 1
})
