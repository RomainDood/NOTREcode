import { Host, type HostShape } from '@notrecode/host'
import { hotSinceVariable, ServeRestartFailed } from '@notrecode/runtime-contracts/serve-restart'
import { Clock, Config, Effect, FileSystem, Option, Path, Record, Result } from 'effect'
import { ChildProcess, ChildProcessSpawner, CommandLine } from 'effect/process'
import { successorHotFlags } from './serve-hot.ts'

/** Node launches the source or bundle entry; a compiled binary launches itself. */
const entryWords = (host: HostShape) =>
  host.script === undefined || host.script.includes('/$bunfs/') || host.script.includes('/snapshot/') ? [host.execPath] : [host.execPath, host.script]

/** A local process starts its own entry, never executable words supplied over the operation wire. */
export const startSuccessor = Effect.fn('serve restart start')(
  function* (options: {
    readonly home: string
    readonly url: string
    readonly previousPid: number
    readonly ownerPipe: boolean
    readonly hot: boolean
    readonly profile?: string | undefined
  }) {
    const host = yield* Host
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const address = new URL(options.url)
    const log = path.join(options.home, 'logs', 'serve.log')
    yield* fs.makeDirectory(path.dirname(log), { recursive: true, mode: 0o700 })
    const words = [
      ...entryWords(host),
      'serve',
      '--successor',
      '--port',
      address.port,
      '--host',
      address.hostname.replace(/^\[|\]$/gu, ''),
      ...successorHotFlags(options.hot),
    ]
    const command = Result.getOrThrow(CommandLine.join(words, { format: 'posix' }))
    const quotedLog = Result.getOrThrow(CommandLine.quote(log, { format: 'posix' }))
    const env = Record.filter(yield* host.env, (value): value is string => value !== undefined)
    env['NOTRECODE_HOME'] = options.home
    if (options.profile !== undefined) env['NOTRECODE_PROFILE'] = options.profile
    for (const key of options.profile === undefined ? ['NOTRECODE_PROFILE', 'NOTRECODE_SAFE'] : ['NOTRECODE_SAFE']) {
      const value = yield* Config.option(Config.String(key)).pipe(Effect.orElseSucceed(() => Option.none<string>()))
      if (Option.isSome(value)) env[key] = value.value
    }
    if (options.hot) env[hotSinceVariable] = String(yield* Clock.currentTimeMillis)
    const pid = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(`exec ${command} >>${quotedLog} 2>&1`, {
            shell: '/bin/sh',
            cwd: path.resolve('.'),
            env,
            extendEnv: false,
            detached: true,
            stdin: options.ownerPipe ? 'inherit' : 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
            windowsHide: true,
          }),
        )
        yield* child.unref

        return Number(child.pid)
      }),
    )

    return { previousPid: options.previousPid, nextPid: pid, url: options.url, log }
  },
  Effect.mapError(
    error =>
      new ServeRestartFailed({
        message: `the next \`notre serve\` could not be started: ${error.message}`,
        hint: 'Check that the installation home is writable, then run `notre serve --restart`; the old server keeps serving meanwhile.',
      }),
  ),
)
