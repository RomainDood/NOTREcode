import { Host, testOwnerEnv } from '@notrecode/host'
import { Duration, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export const productionServer = (entry: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-tti-production-' })
    const turns = path.join(root, 'turns.json')
    yield* fs.writeFileString(turns, JSON.stringify([{ text: ['benchmark'] }]))
    const env = { HOME: root, NOTRECODE_HOME: root, NOTRECODE_SCRIPTED_MODEL: turns, PATH: '/usr/bin:/bin' }
    const seed = yield* spawner.spawn(ChildProcess.make(host.execPath, [entry, 'threads', 'new', 'TTI benchmark thread'], { cwd: root, env }))
    yield* Effect.forkScoped(Stream.runDrain(seed.stdout))
    yield* Effect.forkScoped(Stream.runDrain(seed.stderr))
    if ((yield* seed.exitCode) !== 0) return yield* Effect.fail(new Error('Could not seed benchmark thread'))
    const child = yield* spawner.spawn(
      ChildProcess.make(host.execPath, [entry, 'serve', '--no-hot', '--port', '0'], {
        cwd: root,
        env: { ...env, ...(yield* testOwnerEnv) },
        killSignal: 'SIGTERM',
      }),
    )
    yield* Effect.forkScoped(Stream.runDrain(child.stderr))
    const link = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter(line => line.startsWith('web UI: ') && line.includes('#login=')),
      Stream.runHead,
      Effect.timeout(Duration.seconds(90)),
    )
    if (Option.isNone(link)) return yield* Effect.fail(new Error('Production server exited before its login link'))
    const url = link.value.slice('web UI: '.length).split('  (one use')[0]
    if (url === undefined) return yield* Effect.fail(new Error('Production server did not provide a login link'))

    return { root, env, url }
  })
