/**
 * What the memory ledger measures: one scenario per line, ported from the `/tmp/mem-compare` matrix so the numbers stay
 * comparable with the ones in `plans/mem-compare.md` §1.
 *
 * Every scenario gets a fresh `NOTRECODE_HOME` (a shared home logs SQLite lock warnings and keeps state the next run reads)
 * and the same mock LLM, so a run measures the build, not the machine's provider latency. A scenario returns its samples;
 * `run.ts` keeps the median across them and every run.
 */
import { testOwnerEnv } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { Deferred, type Duration, Effect, FileSystem, Option, Path, Queue, Ref, Schema, type Scope, Stream } from 'effect'
import { Host } from '../../../packages/host/src/index.ts'
import type { MockLlm } from './mock-llm.ts'
import { Samples, type TreeSample } from './sample.ts'
import { RunStates } from '../../../plugins/runs/src/contracts.ts'

/** The command line of one runtime build: the shipped bundle, or the Bun binary when the build has one. */
interface RuntimeVariant {
  readonly name: string
  readonly command: ReadonlyArray<string>
}

type BenchServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient

export interface ScenarioContext {
  readonly runtime: RuntimeVariant
  readonly mock: MockLlm
  /** Where the bench keeps its scratch homes and time reports; outside the repository. */
  readonly work: string
  /** The `server.tokens` value the serve scenarios authenticate with. */
  readonly token: string
}

export interface Scenario {
  readonly name: string
  /** Never fails: a scenario that cannot run is a defect (the bench has nothing to report), not a value. */
  readonly measure: (context: ScenarioContext) => Effect.Effect<ReadonlyArray<TreeSample>, never, ScenarioServices>
}

type ScenarioServices = BenchServices | Scope.Scope

const encode = (text: string) => new TextEncoder().encode(text)

const tool = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.string(ChildProcess.make(command, args)).pipe(Effect.orElseSucceed(() => ''))
  })

const spawnBench = (options: { readonly command: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>>; readonly stdin?: 'pipe' | 'ignore' }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner
      .spawn(
        ChildProcess.make(options.command[0] ?? '', options.command.slice(1), {
          env: options.env,
          extendEnv: true,
          stdin: options.stdin ?? 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      )
      .pipe(Effect.orDie)
  })

/** Stops the tree the bench spawned: SIGTERM first (the CLI drains), then SIGKILL every pid captured before the root exits. */
const stopTree = (pid: number) =>
  Effect.gen(function* () {
    const pids = yield* Samples.treePids(pid)
    yield* tool('kill', ['-TERM', String(pid)])
    yield* Effect.sleep('2 seconds')
    yield* Effect.forEach(pids, each => tool('kill', ['-KILL', String(each)]), { concurrency: 'unbounded' })
  })

const freshHome = (context: ScenarioContext, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = path.join(context.work, 'homes', `${name}-${context.runtime.name}-${globalThis.crypto.randomUUID()}`)
    yield* fs.makeDirectory(home, { recursive: true })

    return home
  })

const writeJson = (file: string, value: Schema.Json) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, `${JSON.stringify(value, null, 2)}\n`)
  })

/** `secret:MOCK` (the fake provider key) and `secret:BENCH` (the serve token): the config references, the env carries them. */
const envOf = (context: ScenarioContext, home: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    return {
      NOTRECODE_HOME: home,
      NOTRECODE_PROJECT: path.join(context.work, 'project'),
      NOTRECODE_SECRET_MOCK: 'mock',
      NOTRECODE_SECRET_BENCH: context.token,
      NO_COLOR: '1',
      NODE_NO_WARNINGS: '1',
    } satisfies Record<string, string>
  })

/** The installation file every scenario boots: one `mock` account over the local mock, and the serve settings when asked. */
const writeHome = (context: ScenarioContext, home: string, options: { readonly serve: boolean }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    // The mock account is the whole point of the isolated home; `server` is added only for the serve scenarios, because a
    // REPL home with tokens would boot the server profile's token table for nothing.
    const plugins = {
      builtin: {
        models: {
          config: {
            accounts: [{ id: 'mock', provider: 'mock', apiKey: 'secret:MOCK', baseUrl: `${context.mock.url}/v1` }],
          },
        },
      },
    }
    const server = {
      host: '127.0.0.1',
      port: 0,
      expose: ['threads.create', 'messages.send', 'agent.run', 'runs.get'],
      tokens: [{ token: 'secret:BENCH', participant: { id: 'bench', kind: 'human' } }],
    }
    yield* writeJson(path.join(home, 'config.json'), options.serve ? { plugins, server } : { plugins })
  })

/**
 * Drains a child's output in one fiber and resolves a deferred the first time its needle shows up in the accumulated text.
 * Draining matters: an unread pipe fills and blocks the child, and the prompt is written without a newline.
 */
const watch = (options: {
  readonly stream: Stream.Stream<Uint8Array, unknown>
  readonly markers: ReadonlyArray<{ readonly needle: string; readonly deferred: Deferred.Deferred<void> }>
}) =>
  Effect.gen(function* () {
    const text = yield* Ref.make('')
    yield* options.stream.pipe(
      Stream.decodeText(),
      Stream.runForEach(chunk =>
        Effect.gen(function* () {
          const current = yield* Ref.updateAndGet(text, previous => previous + chunk)
          for (const marker of options.markers) if (current.includes(marker.needle)) yield* Deferred.succeed(marker.deferred, undefined)
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    )

    return text
  })

const awaitMarker = (deferred: Deferred.Deferred<void>, what: string, timeout: Duration.Input) =>
  Deferred.await(deferred).pipe(
    Effect.timeoutOption(timeout),
    Effect.flatMap(Option.match({ onNone: () => Effect.die(new Error(`the bench never saw ${what}`)), onSome: () => Effect.void })),
  )

/** Feeds the child's stdin from a queue, so a line can be typed later and the pipe is never closed under the REPL. */
const attachInput = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>()
    yield* Stream.fromQueue(input).pipe(Stream.run(handle.stdin), Effect.ignore, Effect.forkScoped)

    return input
  })

const typeLine = (input: Queue.Queue<Uint8Array>, line: string) => Queue.offer(input, encode(line))

/** `notre --version` / `notre threads list --json`: the peak footprint from `/usr/bin/time -l`, one sample per run. */
const oneShot =
  (args: ReadonlyArray<string>): Scenario['measure'] =>
  context =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* freshHome(context, `oneshot-${args.join('-').replace(/[^A-Za-z0-9]+/gu, '_')}`)
      yield* writeHome(context, home, { serve: false })
      const report = path.join(home, 'time.txt')
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* spawner
        .exitCode(
          ChildProcess.make('/usr/bin/time', ['-l', '-o', report, ...context.runtime.command, ...args], {
            env: yield* envOf(context, home),
            extendEnv: true,
            stdout: 'ignore',
            stderr: 'ignore',
          }),
        )
        .pipe(Effect.orDie)
      const text = yield* fs.readFileString(report)

      const footprintMb = Number(/(\d+)\s+peak memory footprint/u.exec(text)?.[1] ?? Number.NaN) / 2 ** 20
      const rssMb = Number(/(\d+)\s+maximum resident set size/u.exec(text)?.[1] ?? Number.NaN) / 2 ** 20
      return [{ footprintMb, rssMb, procs: 1 }]
    }).pipe(Effect.orDie)

/**
 * The REPL, idle or mid-turn. `repl.idle` waits out the boot's retained memory (a fresh Node REPL drops tens of MB after
 * its first major GC, so the sample starts at prompt + 20 s); `repl.turn` types `say hi`, waits for the mock's first
 * token and samples 10 s of streaming.
 */
const repl =
  (mode: 'idle' | 'turn'): Scenario['measure'] =>
  context =>
    Effect.scoped(
      Effect.gen(function* () {
        const home = yield* freshHome(context, `repl.${mode}`)
        yield* writeHome(context, home, { serve: false })
        const handle = yield* spawnBench({
          command: [...context.runtime.command, '--profile', 'minimal', 'repl', '--model', 'mock/mock'],
          env: yield* envOf(context, home),
          stdin: 'pipe',
        })
        yield* Effect.addFinalizer(() => stopTree(Number(handle.pid)))
        const ready = yield* Deferred.make<void>()
        const started = yield* Deferred.make<void>()
        yield* watch({
          stream: handle.all,
          markers: [
            { needle: 'notre ›', deferred: ready },
            { needle: 'token0', deferred: started },
          ],
        })
        yield* awaitMarker(ready, 'the REPL prompt', '120 seconds')
        if (mode === 'idle') {
          yield* Effect.sleep('20 seconds')
          return yield* Samples.window({ pid: Number(handle.pid), seconds: 10 })
        }
        const input = yield* attachInput(handle)
        yield* typeLine(input, 'say hi\n')
        yield* awaitMarker(started, 'the first streamed token', '180 seconds')
        return yield* Samples.window({ pid: Number(handle.pid), seconds: 10 })
      }),
    ).pipe(Effect.orDie)

const Created = Schema.Struct({ id: Schema.String })
const Started = Schema.Struct({ runId: Schema.String })
const RunDetail = Schema.Struct({ state: Schema.String })

const invoke = <S extends Schema.Top & Schema.ConstraintDecoder<unknown>>(options: {
  readonly url: string
  readonly token: string
  readonly operation: string
  readonly body: unknown
  readonly schema: S
}): Effect.Effect<S['Type'], never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const response = yield* post(options)
    if (response.status !== 200) return yield* Effect.die(new Error(`${options.operation} answered ${response.status}: ${response.text}`))
    return yield* decode(options.operation, response.text, options.schema)
  })

interface Posted {
  readonly status: number
  readonly text: string
}

/** `POST /invoke/<operation>`, with the status kept: `runs.get` can answer `RunNotFound` while `agent.run` commits. */
const post = (options: {
  readonly url: string
  readonly token: string
  readonly operation: string
  readonly body: unknown
}): Effect.Effect<Posted, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client
      .execute(
        HttpClientRequest.post(`${options.url}/invoke/${options.operation}`).pipe(
          HttpClientRequest.bearerToken(options.token),
          HttpClientRequest.bodyJsonUnsafe(options.body),
        ),
      )
      .pipe(Effect.orDie)

    return { status: response.status, text: yield* response.text.pipe(Effect.orDie) }
  })

const decode = <S extends Schema.Top & Schema.ConstraintDecoder<unknown>>(operation: string, text: string, schema: S): Effect.Effect<S['Type']> =>
  Effect.try(() => Schema.decodeUnknownSync(schema)(JSON.parse(text))).pipe(
    Effect.mapError(() => new Error(`${operation} answered an unexpected body: ${text}`)),
    Effect.orDie,
  )

/** One thread turn over HTTP; the mock streams for 30 s, so `serve.turns-*` sample mid-stream. */
const startTurn = (options: { readonly url: string; readonly token: string; readonly index: number }) =>
  Effect.gen(function* () {
    const thread = yield* invoke({ ...options, operation: 'threads.create', body: { title: `bench ${options.index}` }, schema: Created })
    yield* invoke({ ...options, operation: 'messages.send', body: { thread: thread.id, parts: [{ _tag: 'Text', text: 'say hi' }] }, schema: Schema.Unknown })
    return yield* invoke({ ...options, operation: 'agent.run', body: { threadId: thread.id, model: 'mock/mock', wait: false }, schema: Started })
  })

const awaitRun = (options: {
  readonly url: string
  readonly token: string
  readonly runId: string
  readonly attempts: number
}): Effect.Effect<string, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < options.attempts; attempt++) {
      const response = yield* post({ url: options.url, token: options.token, operation: 'runs.get', body: { runId: options.runId } })
      // `agent.run` returns its id before the run row is committed, so `RunNotFound` is retried like a queued run.
      if (response.status === 200) {
        const detail = yield* decode('runs.get', response.text, RunDetail)
        if (RunStates.isTerminal(detail.state)) return detail.state
      }
      yield* Effect.sleep('1 second')
    }
    return yield* Effect.die(new Error(`run ${options.runId} never finished`))
  })

/**
 * `notre serve`, the server profile: its idle footprint, N concurrent turns mid-stream, and the footprint after the turns
 * ended (the mock's stream plus the run's bookkeeping released). One server, N threads: the number that matters for the
 * thin-client option in `plans/mem-compare.md` §3.
 */
const serve =
  (mode: 'idle' | 'turns-3' | 'turns-10' | 'after'): Scenario['measure'] =>
  context =>
    Effect.scoped(
      Effect.gen(function* () {
        const home = yield* freshHome(context, `serve.${mode}`)
        yield* writeHome(context, home, { serve: true })
        const handle = yield* spawnBench({
          command: [...context.runtime.command, 'serve', '--no-hot'],
          env: { ...(yield* envOf(context, home)), ...(yield* testOwnerEnv) },
        })
        yield* Effect.addFinalizer(() => stopTree(Number(handle.pid)))
        const ready = yield* Deferred.make<void>()
        const text = yield* watch({ stream: handle.stdout, markers: [{ needle: 'http://', deferred: ready }] })
        yield* awaitMarker(ready, 'the serve URL', '120 seconds')
        const url = /(https?:\/\/\S+)/u.exec(yield* Ref.get(text))?.[1]
        if (url === undefined) return yield* Effect.die(new Error('serve printed no URL'))
        if (mode === 'idle') {
          yield* Effect.sleep('3 seconds')
          return yield* Samples.window({ pid: Number(handle.pid), seconds: 10 })
        }
        const turns = mode === 'turns-10' ? 10 : 3
        const runs = yield* Effect.forEach(
          Array.from({ length: turns }, (_, index) => index),
          index => startTurn({ url, token: context.token, index }),
          {
            concurrency: 'unbounded',
          },
        )
        if (mode === 'after') {
          yield* Effect.forEach(runs, run => awaitRun({ url, token: context.token, runId: run.runId, attempts: 180 }), { concurrency: 'unbounded' })
          yield* Effect.sleep('15 seconds')
          return [yield* Samples.sampleTree(Number(handle.pid))]
        }
        yield* Effect.sleep('3 seconds')
        return yield* Samples.window({ pid: Number(handle.pid), seconds: 10 })
      }),
    ).pipe(Effect.orDie)

/** The command line the shipped bundle's shebang runs: `#!/usr/bin/env -S node --max-semi-space-size=2` → its node flags. */
const runtimeVariants = (dist: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const node = (yield* Host).execPath
    const bundle = path.join(dist, 'notre.mjs')
    if (!(yield* fs.exists(bundle))) return yield* Effect.die(new Error(`${bundle} is missing: build it with \`node apps/cli/build.ts --out-dir ${dist}\``))
    const shebang = (yield* fs.readFileString(bundle)).split('\n')[0] ?? ''
    const words = shebang.replace(/^#!\s*/u, '').split(/\s+/u)
    const start = words.findIndex(word => word === 'node' || word.endsWith('/node'))
    const flags = start === -1 ? [] : words.slice(start + 1).filter(word => word.startsWith('-'))
    const variants: Array<RuntimeVariant> = [{ name: 'node', command: [node, ...flags, bundle] }]
    const binary = path.join(dist, 'notre-bun-bytecode')
    if (yield* fs.exists(binary)) variants.push({ name: 'bun-binary', command: [binary] })

    return variants
  })

/** The scenarios `run.ts` measures without `--harnesses`, in report order. */
const notrecodeScenarios: ReadonlyArray<Scenario> = [
  { name: 'oneshot.version', measure: oneShot(['--version']) },
  { name: 'oneshot.threads-list', measure: oneShot(['threads', 'list', '--json']) },
  { name: 'repl.idle', measure: repl('idle') },
  { name: 'repl.turn', measure: repl('turn') },
  { name: 'serve.idle', measure: serve('idle') },
  { name: 'serve.turns-3', measure: serve('turns-3') },
  { name: 'serve.turns-10', measure: serve('turns-10') },
  { name: 'serve.after', measure: serve('after') },
]

/**
 * The other harnesses' homes and commands, exactly the isolated configs `/tmp/mem-compare` used (never the user's own
 * dirs): a fresh directory per harness and only env variables this process sets point at it.
 */
interface Harness {
  readonly name: string
  readonly command: ReadonlyArray<string>
  /** Text typed into the TUI to start a turn, or `undefined` when the command takes the prompt as an argument. */
  readonly prompt: string | undefined
  readonly prepare: (options: {
    readonly dir: string
    readonly project: string
    readonly mock: MockLlm
  }) => Effect.Effect<Record<string, string>, never, FileSystem.FileSystem | Path.Path>
}

const harnesses: ReadonlyArray<Harness> = [
  {
    name: 'pi',
    command: ['pi', '--provider', 'mock', '--model', 'mock'],
    prompt: 'say hi',
    prepare: ({ dir, mock }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* writeJson(path.join(dir, 'models.json'), {
          providers: { mock: { baseUrl: `${mock.url}/v1`, api: 'openai-completions', apiKey: 'mock', models: [{ id: 'mock' }] } },
        })
        yield* writeJson(path.join(dir, 'auth.json'), {})
        yield* writeJson(path.join(dir, 'settings.json'), { lastChangelogVersion: '0.99.1' })

        return { PI_CODING_AGENT_DIR: dir }
      }).pipe(Effect.orDie),
  },
  {
    name: 'codex',
    command: ['codex', '--no-daemon'],
    prompt: 'say hi',
    prepare: ({ dir, project, mock }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dir, { recursive: true })
        yield* fs.writeFileString(
          path.join(dir, 'config.toml'),
          [
            'model = "mock"',
            'model_provider = "mock"',
            'check_for_update_on_startup = false',
            '[model_providers.mock]',
            'name = "mock"',
            `base_url = "${mock.url}/v1"`,
            'wire_api = "responses"',
            'env_key = "MOCK_API_KEY"',
            `[projects."${project}"]`,
            'trust_level = "trusted"',
            '[tui]',
            'screen_reader_detection_done = true',
            '',
          ].join('\n'),
        )

        return { CODEX_HOME: dir, MOCK_API_KEY: 'mock' }
      }).pipe(Effect.orDie),
  },
  {
    name: 'claude',
    command: ['claude', '--model', 'claude-sonnet-4-5'],
    prompt: 'say hi',
    prepare: ({ dir, mock }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* writeJson(path.join(dir, 'settings.json'), { env: { DISABLE_AUTOUPDATER: '1' } })
        // A fresh config dir would open the onboarding dialog and never reach a turn.
        yield* writeJson(path.join(dir, '.claude.json'), { hasCompletedOnboarding: true, numStartups: 1 })

        return {
          CLAUDE_CONFIG_DIR: dir,
          ANTHROPIC_BASE_URL: mock.url,
          ANTHROPIC_API_KEY: 'sk-ant-api03-mockmockmockmockmockmockmock',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
        }
      }).pipe(Effect.orDie),
  },
  {
    name: 'opencode',
    command: ['opencode'],
    prompt: 'say hi',
    prepare: ({ dir, mock }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        yield* writeJson(path.join(dir, 'config', 'opencode', 'opencode.json'), {
          $schema: 'https://opencode.ai/config.json',
          autoupdate: false,
          share: 'disabled',
          model: 'mock/mock',
          provider: {
            mock: {
              npm: '@ai-sdk/openai-compatible',
              name: 'mock',
              options: { baseURL: `${mock.url}/v1`, apiKey: 'mock' },
              models: { mock: { name: 'mock' } },
            },
          },
        })

        return {
          XDG_CONFIG_HOME: path.join(dir, 'config'),
          XDG_DATA_HOME: path.join(dir, 'data'),
          XDG_CACHE_HOME: path.join(dir, 'cache'),
          XDG_STATE_HOME: path.join(dir, 'state'),
          OPENCODE_DISABLE_AUTOUPDATE: '1',
        }
      }).pipe(Effect.orDie),
  },
  {
    name: 'dsh',
    // `dsh web` is the long-lived server profile (its turn needs a browser); `dsh headless` is the one-shot mid-turn run.
    command: ['dsh', 'web', '--port', '0', '--no-open'],
    prompt: undefined,
    prepare: ({ dir, mock }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(dir, { recursive: true })

        return { DSH_HOME: dir, DEEPSEEK_BASE_URL: mock.url, DEEPSEEK_API_KEY: 'mock' }
      }).pipe(Effect.orDie),
  },
]

const harnessVersion = (name: string) =>
  Effect.gen(function* () {
    const text = yield* tool(name, ['--version'])

    return text.trim().split('\n')[0]?.trim() ?? 'unknown'
  })

const harnessCommand = (harness: Harness) => (harness.name === 'dsh' ? ['dsh', 'headless', 'say hi'] : harness.command)

/**
 * One harness in a real PTY, kept by tmux: `script` needs a tty on its own stdin, which a piped benchmark has not (macOS
 * answers `tcgetattr/ioctl: Operation not supported on socket`), while tmux gives the pane a pty and its own process group.
 * `idle` samples 10 s after the harness starts; `midturn` types the prompt, presses Enter and keeps the heavier of the
 * samples 8 s and 16 s later (the mock streams for 30 s).
 */
const harnessScenario = (harness: Harness, mode: 'idle' | 'midturn'): Scenario => ({
  name: `${harness.name}.${mode}`,
  measure: context =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dir = path.join(context.work, 'homes', `harness-${harness.name}-${globalThis.crypto.randomUUID()}`)
        const project = path.join(context.work, 'project')
        const env = yield* harness.prepare({ dir, project, mock: context.mock })
        const command = mode === 'midturn' ? harnessCommand(harness) : harness.command
        const session = `notrecode-memory-${context.runtime.name.replace(/[^A-Za-z0-9]+/gu, '-')}-${globalThis.crypto.randomUUID().slice(0, 8)}`
        // The pane's pid is the harness itself (`exec`), so the tree sample starts there, not at a wrapper.
        const tmux = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            return yield* spawner.string(ChildProcess.make('tmux', args)).pipe(Effect.orDie)
          })
        const shell = (line: string) =>
          `exec env ${Object.entries(env)
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join(' ')} ${line}`
        yield* tmux(['new-session', '-d', '-s', session, '-x', '120', '-y', '40', '-c', project, shell(command.map(word => JSON.stringify(word)).join(' '))])
        yield* Effect.addFinalizer(() => Effect.ignore(tmux(['kill-session', '-t', session])))
        const paneOf = () => tmux(['list-panes', '-t', session, '-F', '#{pane_pid}']).pipe(Effect.map(text => Number(text.trim().split('\n')[0])))
        yield* Effect.sleep('10 seconds')
        /** A pane the harness already left has no process to measure: an empty sample, which `run.ts` reports as skipped. */
        const sample = () =>
          Effect.gen(function* () {
            const pane = yield* paneOf()
            if (!Number.isFinite(pane) || pane <= 0) return undefined
            const taken = yield* Samples.sampleTree(pane)

            return taken.procs === 0 ? undefined : taken
          })
        if (mode === 'idle') {
          const idle = yield* sample()
          return idle === undefined ? [] : [idle]
        }
        if (harness.prompt !== undefined) yield* tmux(['send-keys', '-t', session, '-l', harness.prompt])
        yield* tmux(['send-keys', '-t', session, 'Enter'])
        yield* Effect.sleep('8 seconds')
        const first = yield* sample()
        yield* Effect.sleep('8 seconds')
        const second = yield* sample()

        const heaviest = [first, second].filter(taken => taken !== undefined).toSorted((left, right) => right.footprintMb - left.footprintMb)
        const kept = heaviest[0]
        return kept === undefined ? [] : [kept]
      }),
    ).pipe(Effect.orDie),
})

/** `--harnesses`: every installed harness, idle and mid-turn; a missing binary is skipped by `run.ts`, not an error. */
const harnessScenarios = (available: ReadonlySet<string>): ReadonlyArray<Scenario> =>
  harnesses.filter(harness => available.has(harness.name)).flatMap(harness => [harnessScenario(harness, 'idle'), harnessScenario(harness, 'midturn')])

/** Harnesses whose binary is on `PATH`, with the version the ledger records as the variant. */
const installedHarnesses = () =>
  Effect.gen(function* () {
    const installed = new Map<string, string>()
    // tmux is the PTY the harnesses run in; without it `--harnesses` has nothing to measure.
    if ((yield* tool('which', ['tmux'])).trim() === '') return installed
    for (const harness of harnesses) {
      const binary = (yield* tool('which', [harness.name])).trim()
      if (binary !== '') installed.set(harness.name, yield* harnessVersion(harness.name))
    }

    return installed
  })

/** The scenario table and the harness discovery, one entry point for `run.ts`. */
export class Scenarios {
  /** Every notrecode scenario, in report order. */
  static readonly notrecode = notrecodeScenarios
  static readonly runtimeVariants = runtimeVariants
  /** `--harnesses`: only the harnesses this machine has, so a missing binary is a skip rather than a failure. */
  static readonly harnesses = harnessScenarios
  /** `<name> → <--version>`, the variant the ledger records. */
  static readonly installedHarnesses = installedHarnesses
}
