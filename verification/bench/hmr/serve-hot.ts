/**
 * What `notre serve --hot` costs (plans/work/true-hmr.md S6), from source, on a scratch home and `--port 0`:
 *
 *   node verification/bench/hmr/serve-hot.ts [boots=3] [reloads=50] [off]
 *
 * 1. `boot`: time from spawn to the printed address, and RSS (`ps -o rss=`) 3 s after it, `boots` times each with
 *    `--hot` off and on. Off is the number to hold equal to main: run the script on main for the baseline.
 * 2. `reloads`: one `--hot` server, then `reloads` saves of a built-in's source (the launcher's panel description,
 *    alternating two texts), each waited on until the server logs `hot: reloaded`; the latency of each and RSS every 10
 *    saves. RSS that stops growing after the first saves is what says retired generations are collected.
 * 3. `off` as the third argument measures the `--hot`-off boots only: what a checkout without `--hot` (main) can run.
 *
 * The launcher file is put back however the script ends. Appends one JSON line per run to `results/serve-hot.jsonl`.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Deferred, Effect, FileSystem, Option, Path, Queue, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const repoRoot = `${import.meta.dirname}/../../..`
const cliEntry = `${repoRoot}/apps/cli/src/main.ts`
const launcherMetadata = `${repoRoot}/plugins/launcher/src/ui-metadata.ts`
const description = 'Choose a view to open here.'

const argument = (index: number, fallback: number) => {
  const value = Number(globalThis.process.argv[index])
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** The server stopped answering what the bench waits on: the run is void, nothing is appended. */
class BenchStalled extends Schema.TaggedError<BenchStalled>()('BenchStalled', { reason: Schema.String }) {}

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length === 0 ? Number.NaN : sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? Number.NaN)
}

/** Resident set size of `pid` in MB, from `ps`. */
const rssMb = (pid: number) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make('ps', ['-o', 'rss=', '-p', String(pid)], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const text = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString)

    return Math.round(Number(text.trim()) / 102.4) / 10
  }).pipe(Effect.scoped)

/** One scratch `notre serve`: its pid, when it printed its address, and every `hot:` line it logs as a queue. */
const serve = (options: { readonly hot: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-bench-hot-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(home, 'config.json'), '{}\n')
    const started = yield* Clock.currentTimeMillis
    const child = yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, [cliEntry, 'serve', '--port', '0', ...(options.hot ? ['--hot'] : ['--no-hot'])], {
        cwd: project,
        env: { HOME: home, NOTRECODE_HOME: home, NOTRECODE_OPEN: '0', NOTRECODE_SHARED_SERVER: 'off', NOTRECODE_WEB_DIST: path.join(root, 'web') },
        extendEnv: true,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const address = yield* Deferred.make<number>()
    yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(line => (line.startsWith('http://') ? Effect.flatMap(Clock.currentTimeMillis, now => Deferred.succeed(address, now)) : Effect.void)),
      Effect.forkScoped,
    )
    const hotLines = yield* Queue.unbounded<string>()
    const lastLines = yield* Ref.make<ReadonlyArray<string>>([])
    yield* child.stderr.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(line =>
        Ref.update(lastLines, all => [...all.slice(-19), line]).pipe(
          Effect.andThen(line.includes('hot: reloaded') || line.includes('hot: the edit') ? Queue.offer(hotLines, line) : Effect.void),
        ),
      ),
      Effect.forkScoped,
    )
    const bound = yield* Deferred.await(address).pipe(Effect.timeoutOption('180 seconds'))
    if (Option.isNone(bound))
      return yield* new BenchStalled({ reason: `notre serve printed no address in 180 s; stderr:\n${(yield* Ref.get(lastLines)).join('\n')}` })

    return { pid: Number(child.pid), bootMs: bound.value - started, hotLines }
  })

const boots = (count: number, hot: boolean) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    () =>
      Effect.gen(function* () {
        const server = yield* serve({ hot })
        yield* Effect.sleep('3 seconds')

        return { bootMs: server.bootMs, rssMb: yield* rssMb(server.pid) }
      }).pipe(Effect.scoped),
    { concurrency: 1 },
  )

const reloads = (count: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* Effect.acquireRelease(fs.readFileString(launcherMetadata), original => fs.writeFileString(launcherMetadata, original).pipe(Effect.orDie))
    const original = yield* fs.readFileString(launcherMetadata)
    const server = yield* serve({ hot: true })
    yield* Effect.sleep('3 seconds')
    const rss = yield* Ref.make<ReadonlyArray<{ readonly after: number; readonly rssMb: number }>>([{ after: 0, rssMb: yield* rssMb(server.pid) }])
    const latencies: Array<number> = []
    const kept: Array<string> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each save waits for the previous reload
    for (let index = 1; index <= count; index++) {
      const written = yield* Clock.currentTimeMillis
      yield* fs.writeFileString(launcherMetadata, original.replace(description, `Choose a view, save ${index}.`))
      const line = yield* Queue.take(server.hotLines).pipe(Effect.timeoutOption('60 seconds'))
      if (Option.isNone(line)) return yield* new BenchStalled({ reason: `save ${index} was never reloaded` })
      if (!line.value.includes('hot: reloaded')) kept.push(line.value)
      latencies.push((yield* Clock.currentTimeMillis) - written)
      if (index % 10 === 0) {
        const sample = yield* rssMb(server.pid)
        yield* Ref.update(rss, all => [...all, { after: index, rssMb: sample }])
      }
    }

    return { latencyMs: { median: median(latencies), first: latencies[0], max: Math.max(...latencies) }, rss: yield* Ref.get(rss), kept }
  }).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bootCount = argument(2, 3)
  const reloadCount = argument(3, 50)
  const offOnly = globalThis.process.argv[4] === 'off'
  const off = yield* boots(bootCount, false)
  const on = offOnly ? [] : yield* boots(bootCount, true)
  const reloaded = offOnly ? null : yield* reloads(reloadCount)
  const row = {
    at: new Date(yield* Clock.currentTimeMillis).toISOString(),
    boot: {
      off: { medianMs: median(off.map(each => each.bootMs)), medianRssMb: median(off.map(each => each.rssMb)), runs: off },
      hot: { medianMs: median(on.map(each => each.bootMs)), medianRssMb: median(on.map(each => each.rssMb)), runs: on },
    },
    reloads: reloaded === null ? null : { count: reloadCount, ...reloaded },
  }
  const results = path.join(import.meta.dirname, 'results')
  yield* fs.makeDirectory(results, { recursive: true })
  yield* fs.writeFileString(path.join(results, 'serve-hot.jsonl'), `${JSON.stringify(row)}\n`, { flag: 'a' })
  yield* Console.log(JSON.stringify(row, null, 2))
})

program.pipe(Effect.provide(NodeServices.layer), Effect.runPromise)
