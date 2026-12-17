/**
 * Startup of every shipped entry, from sources and from the variants `build.ts` wrote. Run `build.ts` first.
 *
 *   node verification/bench/build-experiment/measure.ts [--runs 10] [--only cli,serve,tui,web,sdk,runtime] [--hyperfine <path>]
 *
 * 1. `cli`: hyperfine (`-N`, warmup 3) over `notre --version`, `notre ops`, `notre threads list` for each variant.
 * 2. `serve`, `tui`, `web`, `sdk`, `runtime`: spawn → the ready line (serve: its URL; tui: the `--measure` report; web:
 *    `READY`; sdk / runtime: the fixture's JSON), one discarded warmup run, then `--runs` runs. The fixture's own clock
 *    (time since process start) is reported next to the wall time when it prints one.
 *
 * Results are appended to `dist/results.jsonl` (one object per measurement, with `uptime` before and after).
 */
import { testOwnerEnv } from '@notrecode/host'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Cause, Clock, Console, Duration, Effect, FileSystem, Option, Path, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Host } from '../../../packages/host/src/index.ts'

interface Variant {
  readonly name: string
  readonly command: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}

interface Probe {
  readonly entry: string
  readonly variant: Variant
  readonly args: ReadonlyArray<string>
  readonly stream: 'stdout' | 'stderr'
  readonly ready: RegExp
  /** The fixture's own time-since-process-start field in its JSON line, if any. */
  readonly internalField?: string
  readonly cwd: string
}

const Measured = Schema.Struct({ value: Schema.Number })
/** hyperfine 2's export: per-run wall clock, CPU time (user + system) and retired instructions. */
const HyperfineReport = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      command: Schema.String,
      measurements: Schema.Array(Schema.Struct({ time_wall_clock: Measured, time_cpu: Measured, instructions: Schema.optional(Measured) })),
    }),
  ),
})
const decodeHyperfine = Schema.decodeUnknownEffect(Schema.fromJsonString(HyperfineReport))
const decodeJsonRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

const sorted = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right)
const medianOf = (values: ReadonlyArray<number>) => {
  const ordered = sorted(values)
  const middle = Math.floor(ordered.length / 2)
  return ordered.length % 2 === 0 ? ((ordered[middle - 1] ?? 0) + (ordered[middle] ?? 0)) / 2 : (ordered[middle] ?? Number.NaN)
}
const round = (value: number) => Math.round(value * 10) / 10

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const argv = yield* (yield* Stdio.Stdio).args
  const flag = (name: string) => {
    const at = argv.indexOf(name)
    return at === -1 ? undefined : argv[at + 1]
  }
  const runs = Number(flag('--runs') ?? '10')
  const only = flag('--only')?.split(',')
  const wanted = (name: string) => only === undefined || only.includes(name)
  const hyperfine = flag('--hyperfine') ?? 'hyperfine'
  const here = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))
  const repo = path.resolve(here, '../../..')
  const dist = path.join(here, 'dist')
  const node = (yield* Host).execPath
  const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-build-bench-' })
  const home = path.join(work, 'home')
  const project = path.join(work, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  const cache = (name: string) => path.join(work, `compile-cache-${name}`)
  const results = path.join(dist, 'results.jsonl')

  const uptime = spawner.string(ChildProcess.make('/usr/bin/uptime', [])).pipe(Effect.map(text => text.trim()))
  const record = (entry: Readonly<Record<string, string | number | undefined>>) =>
    Effect.gen(function* () {
      const line = JSON.stringify({ at: new Date(yield* Clock.currentTimeMillis).toISOString(), ...entry })
      yield* Console.log(line)
      yield* fs.writeFileString(results, `${line}\n`, { flag: 'a' })
    })

  const cliSources = path.join(repo, 'apps/cli/src/main.ts')
  const cliVariants: ReadonlyArray<Variant> = [
    { name: 'sources', command: [node, cliSources] },
    { name: 'sources + compile cache', command: [node, cliSources], env: { NODE_COMPILE_CACHE: cache('cli-sources') } },
    { name: 'bundle', command: [node, path.join(dist, 'cli-bundle-only/notre.mjs')] },
    { name: 'bundle + compile cache', command: [node, path.join(dist, 'cli-bundle-only/notre.mjs')], env: { NODE_COMPILE_CACHE: cache('cli-bundle') } },
    { name: 'per-module JS (unbundled per-package dist)', command: [node, path.join(dist, 'cli-modules/notre.mjs')] },
    { name: 'per-package chunks (bundled per-package dist)', command: [node, path.join(dist, 'cli-packages/notre.mjs')] },
    { name: 'bun bytecode binary', command: [path.join(dist, 'cli/notre-bun-bytecode')] },
  ]
  const baseEnv = { NOTRECODE_HOME: home, NODE_NO_WARNINGS: '1' }
  // `/usr/bin/env` sets per-variant variables without a shell; every variant pays the same extra exec.
  const envCommand = (variant: Variant, args: ReadonlyArray<string>) =>
    ['/usr/bin/env', ...Object.entries({ ...baseEnv, ...variant.env }).map(([key, value]) => `${key}=${value}`), ...variant.command, ...args]
      .map(part => (part.includes(' ') ? `'${part}'` : part))
      .join(' ')

  // A home with one thread, so `threads list` reads a row.
  yield* spawner.exitCode(
    ChildProcess.make(node, [cliSources, 'threads', 'new', 'bench'], { cwd: project, env: baseEnv, extendEnv: true, stdout: 'ignore', stderr: 'ignore' }),
  )

  const hyperfineRun = (options: { readonly entry: string; readonly variants: ReadonlyArray<Variant>; readonly args: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const exported = path.join(work, `hyperfine-${options.entry.replace(/\W+/gu, '-')}.json`)
      const before = yield* uptime
      yield* spawner.exitCode(
        ChildProcess.make(
          hyperfine,
          [
            '-N',
            '--warmup',
            '3',
            '--runs',
            String(runs),
            '--export-json',
            exported,
            ...options.variants.flatMap(variant => ['-n', variant.name, envCommand(variant, options.args)]),
          ],
          { cwd: project, stdout: 'inherit', stderr: 'inherit' },
        ),
      )
      const report = yield* fs.readFileString(exported).pipe(Effect.flatMap(decodeHyperfine))
      const after = yield* uptime
      for (const [index, result] of report.results.entries())
        yield* record({
          entry: options.entry,
          variant: options.variants[index]?.name,
          runs,
          medianMs: round(medianOf(result.measurements.map(run => run.time_wall_clock.value * 1000))),
          minMs: round(sorted(result.measurements.map(run => run.time_wall_clock.value * 1000))[0] ?? Number.NaN),
          // CPU time and instructions barely move with machine load, unlike wall time.
          cpuMedianMs: round(medianOf(result.measurements.map(run => run.time_cpu.value * 1000))),
          instructionsMedianM: round(medianOf(result.measurements.flatMap(run => (run.instructions === undefined ? [] : [run.instructions.value / 1e6])))),
          uptimeBefore: before,
          uptimeAfter: after,
        })
    })

  if (wanted('cli'))
    for (const command of [['--version'], ['ops'], ['threads', 'list']])
      yield* hyperfineRun({ entry: `notre ${command.join(' ')}`, variants: cliVariants, args: command })

  // Entries that exit on their own also run under hyperfine, for CPU time and instructions (load-insensitive).
  if (wanted('cpu')) {
    const tuiHome = path.join(work, 'tui-cpu-home')
    yield* fs.makeDirectory(tuiHome, { recursive: true })
    const tuiSources = path.join(repo, 'apps/tui/src/main.ts')
    const tuiBundle = path.join(dist, 'tui/tui.mjs')
    yield* hyperfineRun({
      entry: 'TUI --measure (exit after connected)',
      variants: [
        { name: 'sources', command: [node, tuiSources] },
        { name: 'bundle', command: [node, tuiBundle] },
        { name: 'bundle + compile cache', command: [node, tuiBundle], env: { NODE_COMPILE_CACHE: cache('tui-cpu') } },
      ],
      args: ['--measure', '--home', tuiHome, '--project', project, '--color', 'none'],
    })
    for (const [name, file, entry] of [
      ['sdk', 'sdk-first-call.ts', 'SDK connectLocal() first call + close'],
      ['runtime', 'runtime-boot.ts', 'bare runtime boot'],
    ] as const) {
      const fixtureHome = { NOTRECODE_HOME: path.join(work, `${name}-cpu-home`) }
      yield* hyperfineRun({
        entry,
        variants: [
          { name: 'sources', command: [node, path.join(here, 'entries', file)], env: fixtureHome },
          { name: 'bundle', command: [node, path.join(dist, name, `${name}.mjs`)], env: fixtureHome },
          {
            name: 'bundle + compile cache',
            command: [node, path.join(dist, name, `${name}.mjs`)],
            env: { ...fixtureHome, NODE_COMPILE_CACHE: cache(`${name}-cpu`) },
          },
          ...(name === 'sdk'
            ? [
                { name: 'workspace bundled, every dependency external', command: [node, path.join(dist, 'sdk-workspace/sdk-workspace.mjs')], env: fixtureHome },
                { name: '@notrecode/sdk/bundled (effect external)', command: [node, path.join(here, 'entries/sdk-first-call-bundled.mjs')], env: fixtureHome },
              ]
            : []),
        ],
        args: [],
      })
    }
  }

  const spawnUntilReady = (probe: Probe) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        const handle = yield* spawner.spawn(
          ChildProcess.make(probe.variant.command[0] ?? node, [...probe.variant.command.slice(1), ...probe.args], {
            cwd: probe.cwd,
            env: { ...baseEnv, ...probe.variant.env, ...(yield* testOwnerEnv) },
            extendEnv: true,
          }),
        )
        const other = probe.stream === 'stdout' ? handle.stderr : handle.stdout
        yield* Effect.forkScoped(Stream.runDrain(other))
        const line = yield* (probe.stream === 'stdout' ? handle.stdout : handle.stderr).pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter(text => probe.ready.test(text)),
          Stream.runHead,
          Effect.timeout(Duration.minutes(3)),
        )
        const wallMs = (yield* Clock.currentTimeMillis) - started
        if (Option.isNone(line)) return yield* Effect.die(new Error(`${probe.entry} (${probe.variant.name}) exited before its ready line`))

        const internal =
          probe.internalField === undefined
            ? undefined
            : decodeJsonRecord(line.value).pipe(
                Option.flatMap(fields => Option.fromNullishOr(fields[probe.internalField ?? ''])),
                Option.filter(value => typeof value === 'number'),
                Option.getOrUndefined,
              )
        return { wallMs, internalMs: typeof internal === 'number' ? internal : undefined }
      }),
    )

  const measureProbe = (probe: Probe) =>
    Effect.gen(function* () {
      const before = yield* uptime
      const cold = yield* spawnUntilReady(probe)
      const samples = yield* Effect.forEach(Array.from({ length: runs }), () => spawnUntilReady(probe))
      const walls = samples.map(sample => sample.wallMs)
      const internals = samples.flatMap(sample => (sample.internalMs === undefined ? [] : [sample.internalMs]))
      yield* record({
        entry: probe.entry,
        variant: probe.variant.name,
        runs,
        medianMs: round(medianOf(walls)),
        minMs: round(sorted(walls)[0] ?? Number.NaN),
        firstRunMs: round(cold.wallMs),
        // Undefined fields drop out of the JSON line.
        internalField: internals.length === 0 ? undefined : probe.internalField,
        internalMedianMs: internals.length === 0 ? undefined : round(medianOf(internals)),
        internalMinMs: internals.length === 0 ? undefined : round(sorted(internals)[0] ?? Number.NaN),
        uptimeBefore: before,
        uptimeAfter: yield* uptime,
      })
    }).pipe(Effect.catchCause(cause => record({ entry: probe.entry, variant: probe.variant.name, error: String(Cause.squash(cause)) })))

  const withCache = (variant: Variant, name: string): Variant => ({
    ...variant,
    name: `${variant.name} + compile cache`,
    env: { NODE_COMPILE_CACHE: cache(name) },
  })

  if (wanted('serve')) {
    const serveHome = path.join(work, 'serve-home')
    yield* fs.makeDirectory(serveHome, { recursive: true })
    yield* fs.writeFileString(
      path.join(serveHome, 'config.json'),
      JSON.stringify({ server: { tokens: [{ token: 'secret:BENCH_TOKEN', participant: { id: 'bench', kind: 'human' } }] } }),
    )
    // A throwaway token for a loopback server that lives for one probe.
    const serveEnv = { NOTRECODE_HOME: serveHome, NOTRECODE_SECRET_BENCH_TOKEN: 'bench-only' }
    const variants: ReadonlyArray<Variant> = [
      { name: 'sources', command: [node, cliSources], env: serveEnv },
      { name: 'bundle', command: [node, path.join(dist, 'cli-bundle-only/notre.mjs')], env: serveEnv },
      {
        name: 'bundle + compile cache',
        command: [node, path.join(dist, 'cli-bundle-only/notre.mjs')],
        env: { ...serveEnv, NODE_COMPILE_CACHE: cache('serve-bundle') },
      },
      { name: 'bun bytecode binary', command: [path.join(dist, 'cli/notre-bun-bytecode')], env: serveEnv },
    ]
    for (const variant of variants)
      yield* measureProbe({
        entry: 'notre serve → URL',
        variant,
        args: ['serve', '--no-hot', '--port', '0'],
        stream: 'stdout',
        ready: /^https?:\/\//u,
        cwd: project,
      })
  }

  if (wanted('tui')) {
    const tuiHome = path.join(work, 'tui-home')
    yield* fs.makeDirectory(tuiHome, { recursive: true })
    const variants: ReadonlyArray<Variant> = [
      { name: 'sources', command: [node, path.join(repo, 'apps/tui/src/main.ts')] },
      { name: 'bundle', command: [node, path.join(dist, 'tui/tui.mjs')] },
      withCache({ name: 'bundle', command: [node, path.join(dist, 'tui/tui.mjs')] }, 'tui-bundle'),
    ]
    for (const variant of variants)
      yield* measureProbe({
        entry: 'TUI first frame',
        variant,
        args: ['--measure', '--home', tuiHome, '--project', project, '--color', 'none'],
        stream: 'stderr',
        ready: /firstFrameMs/u,
        internalField: 'firstFrameMs',
        cwd: project,
      })
  }

  if (wanted('web')) {
    const variants: ReadonlyArray<Variant> = [
      { name: 'sources', command: [node, path.join(repo, 'apps/web/src/dev.ts')] },
      { name: 'workspace bundled (node_modules external)', command: [node, path.join(dist, 'web-dev/web-dev.mjs')] },
    ]
    for (const variant of variants) {
      const webHome = path.join(work, `web-home-${variant.name.split(' ')[0]}`)
      yield* measureProbe({
        entry: 'web dev server → READY',
        variant,
        args: ['--port', '0', '--server-port', '0', '--home', webHome],
        stream: 'stdout',
        ready: /^READY /u,
        cwd: path.join(repo, 'apps/web'),
      })
    }
  }

  const fixture = (name: 'sdk' | 'runtime', sourceFile: string, field: string, entry: string) =>
    Effect.gen(function* () {
      const fixtureHome = path.join(work, `${name}-home`)
      const variants: ReadonlyArray<Variant> = [
        { name: 'sources', command: [node, path.join(here, 'entries', sourceFile)], env: { NOTRECODE_HOME: fixtureHome } },
        { name: 'bundle', command: [node, path.join(dist, name, `${name}.mjs`)], env: { NOTRECODE_HOME: fixtureHome } },
        {
          name: 'bundle + compile cache',
          command: [node, path.join(dist, name, `${name}.mjs`)],
          env: { NOTRECODE_HOME: fixtureHome, NODE_COMPILE_CACHE: cache(name) },
        },
      ]
      for (const variant of variants) yield* measureProbe({ entry, variant, args: [], stream: 'stdout', ready: /^\{/u, internalField: field, cwd: project })
    })
  if (wanted('sdk')) yield* fixture('sdk', 'sdk-first-call.ts', 'firstCallMs', 'SDK connectLocal() first call')
  if (wanted('runtime')) yield* fixture('runtime', 'runtime-boot.ts', 'readyMs', 'bare runtime boot (local profile)')
})

program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain)
