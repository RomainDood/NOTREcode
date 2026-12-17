/**
 * The numbers behind plans/03-harness.md "Performance budgets" and the web "Bundle budgets".
 *
 * Build the artifacts first (into `/tmp`, never inside the committed working copy; `--dist` points the script elsewhere):
 *
 *   node apps/cli/build.ts --out-dir /tmp/notre-perf-budgets-2026-11-25/dist
 *
 * Then, from the repo root:
 *
 *   node verification/bench/perf-budgets-2026-11-25/measure.ts [--runs 10] [--only cli,serve,web]
 *
 * What it records, with the same method as verification/bench/build-experiment/measure.ts:
 *
 * 1. `cli`: hyperfine (`-N`, warmup 3) over `notre --version` and `notre threads list` for the Node bundle (with its
 *    compile cache), the Node bundle without one, and the Bun bytecode binary: wall clock, CPU time (load-insensitive)
 *    and retired instructions. `cold` is the first invocation of each artifact with a fresh compile cache: what a user
 *    gets right after install, not a dropped page cache (that needs root and is not measured).
 * 2. `serve`: spawn → the printed URL, one discarded warmup then `--runs` samples; idle RSS and listening sockets are
 *    sampled on one of them (`minimal profile idle RSS`, `mandatory local services`).
 * 3. `web`: `node apps/web/src/bundle-size.ts`, a real Vite production build, for the entry and initial gzip bytes.
 *
 * Every row carries the CPU, the cores and `/usr/bin/uptime` before and after, because this machine runs a dozen other
 * agents and wall time swings with the load. Results append to `results/measurements.jsonl`.
 */
import { testOwnerEnv } from '@notrecode/host'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Duration, Effect, FileSystem, Option, Path, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Host } from '../../../packages/host/src/index.ts'

const Measured = Schema.Struct({ value: Schema.Number })
const HyperfineReport = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      command: Schema.String,
      measurements: Schema.Array(
        Schema.Struct({
          time_wall_clock: Measured,
          time_cpu: Measured,
          memory_peak_resident: Schema.optional(Measured),
          instructions: Schema.optional(Measured),
        }),
      ),
    }),
  ),
})
const decodeHyperfine = Schema.decodeUnknownEffect(Schema.fromJsonString(HyperfineReport))

const ordered = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right)
const medianOf = (values: ReadonlyArray<number>) => {
  const sorted = ordered(values)
  if (sorted.length === 0) return Number.NaN
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? Number.NaN)
}
const round = (value: number) => Math.round(value * 10) / 10

interface Variant {
  readonly name: string
  readonly command: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const node = (yield* Host).execPath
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
  // Scratch lives outside the repo (the working copy is committed): build artifacts, homes and compile caches under /tmp.
  const dist = path.resolve(flag('--dist') ?? '/tmp/notre-perf-budgets-2026-11-25/dist')
  const work = path.join(dist, 'work')
  const results = path.join(here, 'results', 'measurements.jsonl')
  const home = path.join(work, 'home')
  const project = path.join(work, 'project')
  const compileCache = path.join(work, 'compile-cache')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(path.dirname(results), { recursive: true })

  const bundle = path.join(dist, 'notre.mjs')
  const binary = path.join(dist, 'notre-bun-bytecode')
  for (const artifact of [bundle, binary])
    if (!(yield* fs.exists(artifact)))
      return yield* Effect.die(new Error(`missing ${artifact}: run \`node apps/cli/build.ts --out-dir ${path.relative(repo, dist)}\` first`))

  const string = (command: ReadonlyArray<string>, options: { readonly cwd?: string } = {}) =>
    spawner.string(ChildProcess.make(command[0] ?? '', command.slice(1), { cwd: options.cwd ?? repo })).pipe(
      Effect.map(text => text.trim()),
      Effect.catch(() => Effect.succeed('unavailable')),
    )
  const uptime = string(['/usr/bin/uptime'])
  const machine = {
    cpu: yield* string(['sysctl', '-n', 'machdep.cpu.brand_string']),
    cores: yield* string(['sysctl', '-n', 'hw.ncpu']),
    node: yield* string([node, '--version']),
    bun: yield* string(['bun', '--version']),
    hyperfine: yield* string([hyperfine, '--version']),
  }
  yield* Console.log(`machine: ${JSON.stringify(machine)}`)

  const record = (entry: Readonly<Record<string, string | number | undefined>>) =>
    Effect.gen(function* () {
      const line = JSON.stringify({ at: new Date(yield* Clock.currentTimeMillis).toISOString(), machine, ...entry })
      yield* Console.log(line)
      yield* fs.writeFileString(results, `${line}\n`, { flag: 'a' })
    })

  // A home with one thread, so `threads list` reads a row.
  const baseEnv = { NOTRECODE_HOME: home, NODE_NO_WARNINGS: '1' }
  yield* spawner.exitCode(
    ChildProcess.make(node, [bundle, 'threads', 'new', 'bench'], {
      cwd: project,
      env: baseEnv,
      extendEnv: true,
      stdout: 'ignore',
      stderr: 'ignore',
    }),
  )

  if (wanted('cli')) {
    const prime = yield* spawner.exitCode(
      ChildProcess.make(node, [bundle, 'threads', 'list'], { cwd: project, env: baseEnv, extendEnv: true, stdout: 'ignore', stderr: 'inherit' }),
    )
    if (Number(prime) !== 0) return yield* Effect.die(new Error('Failed to prime CLI manifest; check the CLI build and work home'))
    yield* Console.log('CLI manifest: present (primed with threads list)')
  }

  const variants: ReadonlyArray<Variant> = [
    { name: 'node bundle (no compile cache)', command: [node, bundle] },
    { name: 'node bundle + compile cache', command: [node, bundle], env: { NODE_COMPILE_CACHE: compileCache } },
    { name: 'bun bytecode binary', command: [binary] },
  ]
  // `/usr/bin/env` sets per-variant variables without a shell; every variant pays the same extra exec.
  const envCommand = (variant: Variant, args: ReadonlyArray<string>) =>
    ['/usr/bin/env', ...Object.entries({ ...baseEnv, ...variant.env }).map(([key, value]) => `${key}=${value}`), ...variant.command, ...args]
      .map(part => (part.includes(' ') ? `'${part}'` : part))
      .join(' ')

  const hyperfineRun = (options: { readonly entry: string; readonly args: ReadonlyArray<string> }) =>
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
            ...variants.flatMap(variant => ['-n', variant.name, envCommand(variant, options.args)]),
          ],
          { cwd: project, stdout: 'inherit', stderr: 'inherit' },
        ),
      )
      const report = yield* fs.readFileString(exported).pipe(Effect.flatMap(decodeHyperfine))
      const after = yield* uptime
      for (const [index, result] of report.results.entries()) {
        const wall = result.measurements.map(run => run.time_wall_clock.value * 1000)
        const cpu = result.measurements.map(run => run.time_cpu.value * 1000)
        const instructions = result.measurements.flatMap(run => (run.instructions === undefined ? [] : [run.instructions.value / 1e6]))
        const memory = result.measurements.flatMap(run => (run.memory_peak_resident === undefined ? [] : [run.memory_peak_resident.value / 2 ** 20]))
        yield* record({
          entry: options.entry,
          manifest: 'present',
          variant: variants[index]?.name,
          runs,
          medianMs: round(medianOf(wall)),
          minMs: round(ordered(wall)[0] ?? Number.NaN),
          p90Ms: round(ordered(wall)[Math.max(0, Math.ceil(wall.length * 0.9) - 1)] ?? Number.NaN),
          cpuMedianMs: round(medianOf(cpu)),
          // Retired instructions barely move with machine load, unlike wall time.
          instructionsMedianM: round(medianOf(instructions)),
          instructionsMinM: round(ordered(instructions)[0] ?? Number.NaN),
          peakRssMedianMb: round(medianOf(memory)),
          uptimeBefore: before,
          uptimeAfter: after,
        })
      }
    })

  // Cold: the first invocation of a freshly installed artifact, with no V8 compile cache (not a dropped page cache).
  const coldRun = (options: { readonly entry: string; readonly args: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const before = yield* uptime
      const samples = yield* Effect.forEach(variants, variant =>
        Effect.gen(function* () {
          const cache = path.join(work, `cold-cache-${variant.name.replace(/\W+/gu, '-')}`)
          yield* fs.remove(cache, { recursive: true, force: true })
          yield* fs.makeDirectory(cache, { recursive: true })
          const command = [...variant.command, ...options.args]
          const started = yield* Clock.currentTimeMillis
          const code = yield* spawner.exitCode(
            ChildProcess.make(command[0] ?? '', command.slice(1), {
              cwd: project,
              env: { ...baseEnv, ...variant.env, NODE_COMPILE_CACHE: cache },
              extendEnv: true,
              stdout: 'ignore',
              stderr: 'ignore',
            }),
          )

          return { variant: variant.name, ms: (yield* Clock.currentTimeMillis) - started, exitCode: Number(code) }
        }),
      )
      for (const sample of samples)
        yield* record({
          entry: `${options.entry} (cold, fresh compile cache)`,
          manifest: 'present',
          ...sample,
          uptimeBefore: before,
          uptimeAfter: yield* uptime,
        })
    })

  if (wanted('cli'))
    for (const command of [['--version'], ['threads', 'list'], ['status', '--help']]) {
      yield* hyperfineRun({ entry: `notre ${command.join(' ')}`, args: command })
      yield* coldRun({ entry: `notre ${command.join(' ')}`, args: command })
    }

  const serveHome = path.join(work, 'serve-home')
  yield* fs.makeDirectory(serveHome, { recursive: true })
  yield* fs.writeFileString(
    path.join(serveHome, 'config.json'),
    JSON.stringify({ server: { tokens: [{ token: 'secret:BENCH_TOKEN', participant: { id: 'bench', kind: 'human' } }] } }),
  )
  // A throwaway token for a loopback server that lives for one probe.
  const serveEnv = { NOTRECODE_HOME: serveHome, NOTRECODE_SECRET_BENCH_TOKEN: 'bench-only', NODE_NO_WARNINGS: '1' }
  const serveVariant = (variant: Variant): Variant =>
    variant.name === 'node bundle + compile cache' ? { ...variant, env: { ...variant.env, ...serveEnv } } : { ...variant, env: { ...variant.env, ...serveEnv } }

  const probeServe = (variant: Variant) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        const handle = yield* spawner.spawn(
          ChildProcess.make(variant.command[0] ?? '', [...variant.command.slice(1), 'serve', '--no-hot', '--port', '0'], {
            cwd: project,
            env: { ...serveVariant(variant).env, ...(yield* testOwnerEnv) },
            extendEnv: true,
          }),
        )
        yield* Effect.addFinalizer(() => Effect.ignore(handle.kill()))
        yield* Effect.forkScoped(Stream.runDrain(handle.stderr))
        const ready = yield* handle.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter(text => /^https?:\/\//u.test(text)),
          Stream.runHead,
          Effect.timeout(Duration.minutes(3)),
        )
        const readyMs = (yield* Clock.currentTimeMillis) - started
        if (Option.isNone(ready)) return yield* Effect.die(new Error(`${variant.name} exited before printing its URL`))
        // One second of idle, so the RSS sample is the settled process, not the boot spike.
        yield* Effect.sleep(Duration.millis(1_000))
        const rss = yield* spawner.string(ChildProcess.make('ps', ['-o', 'rss=', '-p', String(handle.pid)]))
        const children = yield* spawner.string(ChildProcess.make('ps', ['-o', 'pid=', '--ppid', String(handle.pid)]))
        const listeners = yield* spawner.string(ChildProcess.make('lsof', ['-nP', '-iTCP', '-a', '-p', String(handle.pid)]))

        return {
          readyMs,
          url: ready.value,
          idleRssMb: round(Number(rss.trim()) / 1024),
          childCount: children.trim() === '' ? 0 : children.trim().split('\n').length,
          listeners: listeners.trim() === '' ? [] : listeners.trim().split('\n').slice(1),
          pid: Number(handle.pid),
        }
      }),
    )

  if (wanted('serve'))
    for (const variant of variants) {
      const before = yield* uptime
      const samples = yield* Effect.forEach(Array.from({ length: runs }), () => probeServe(variant))
      const ready = samples.map(sample => sample.readyMs)
      const last = samples[samples.length - 1]
      yield* record({
        entry: 'notre serve → URL',
        variant: variant.name,
        runs,
        medianMs: round(medianOf(ready)),
        minMs: round(ordered(ready)[0] ?? Number.NaN),
        maxMs: round(ordered(ready)[ready.length - 1] ?? Number.NaN),
        firstRunMs: round(samples[0]?.readyMs ?? Number.NaN),
        idleRssMb: last?.idleRssMb,
        childCount: last?.childCount,
        listeners: last?.listeners.join(' | '),
        uptimeBefore: before,
        uptimeAfter: yield* uptime,
      })
    }

  if (wanted('web')) {
    const summary = /entry (\d+) B gz \(budget (\d+)\) · initial (\d+) B gz \(budget (\d+)\) · all (\d+) B gz/u
    for (let run = 0; run < 3; run++) {
      const before = yield* uptime
      const output = yield* spawner.string(ChildProcess.make(node, [path.join(repo, 'apps/web/src/bundle-size.ts')], { cwd: repo }))
      const match = summary.exec(output)
      if (match === null) return yield* Effect.die(new Error(`bundle-size printed no summary line:\n${output.slice(-2000)}`))
      yield* record({
        entry: 'web first load (real Vite build)',
        run: run + 1,
        entryGzipBytes: Number(match[1]),
        entryBudgetBytes: Number(match[2]),
        initialGzipBytes: Number(match[3]),
        initialBudgetBytes: Number(match[4]),
        totalGzipBytes: Number(match[5]),
        uptimeBefore: before,
        uptimeAfter: yield* uptime,
      })
    }
  }
})

program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain)
