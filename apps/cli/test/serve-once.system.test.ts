import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ServedAddress } from '../src/served.ts'

const main = new URL('../src/main.ts', import.meta.url)

/**
 * A second `notre serve` on a home that already serves works instead of refusing (owner, 2026-12-07, one command since
 * 2026-12-11): the same build prints `already running at <url>` plus a one-use login link and exits 0, `--restart` and an
 * older build are taken over and the command exits once the successor serves, and `--open` calls the browser opener
 * `BROWSER` names. One home still runs one server, because two would both run its triggers and schedules.
 *
 * A source run's build is `source-<checkout>`, so "older" is faked where a build would record it: this file rewrites the
 * home's `servers/served.json` with an older stamp, which is exactly what the next `notre serve` compares.
 */
describe('notre serve: a home that already serves', () => {
  it.live(
    'a second `notre serve` on the same home refuses and names the running one; a different home starts',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const script = yield* path.fromFileUrl(main)
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-once-' })
        const home = path.join(root, 'home')
        const other = path.join(root, 'other')
        // HOME is the scratch root: the default `~/.notrecode` is never the developer's own installation.
        const envOf = (installation: string, extra: Readonly<Record<string, string>> = {}) => ({
          HOME: root,
          NOTRECODE_HOME: installation,
          NOTRECODE_SHARED_SERVER: 'off',
          NOTRECODE_OPEN: '0',
          NO_COLOR: '1',
          // A replaced server watches its successor this long before it drains and exits.
          NOTRECODE_SERVE_PROBATION_MS: '2000',
          ...extra,
        })

        /** What a child printed, kept as it prints: a follower must drain both pipes for as long as the child runs. */
        const collected = (child: ChildProcessSpawner.ChildProcessHandle) =>
          Effect.gen(function* () {
            const stdout = yield* Ref.make('')
            const stderr = yield* Ref.make('')
            yield* child.stdout.pipe(
              Stream.decodeText,
              Stream.runForEach(text => Ref.update(stdout, all => all + text)),
              Effect.forkScoped,
            )
            yield* child.stderr.pipe(
              Stream.decodeText,
              Stream.runForEach(text => Ref.update(stderr, all => all + text)),
              Effect.forkScoped,
            )

            return { stdout, stderr, text: () => Ref.get(stdout), errors: () => Ref.get(stderr) }
          })

        const spawnOf = (options: { readonly installation: string; readonly args: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> }) =>
          spawner.spawn(
            ChildProcess.make('node', [script, ...options.args], {
              env: envOf(options.installation, options.env ?? {}),
              extendEnv: true,
              stdin: 'ignore',
              killSignal: 'SIGKILL',
            }),
          )

        /** `notre <args>` against `installation`: its exit code and both outputs once it ends. */
        const run = (options: { readonly installation: string; readonly args: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> }) =>
          Effect.gen(function* () {
            const child = yield* spawnOf(options)
            const output = yield* collected(child)
            const code = yield* child.exitCode

            return { code: Number(code), stdout: yield* output.text(), stderr: yield* output.errors() }
          })

        /** Waits on a fact another process makes true, reading it every 100 ms, for at most `within`. */
        const eventually = <A>(fact: Effect.Effect<A>, done: (value: A) => boolean, what: string, within: `${number} seconds` = '30 seconds') =>
          fact.pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: done }),
            Effect.timeoutOption(within),
            Effect.flatMap(Option.match({ onNone: () => Effect.die(new Error(`timed out waiting for ${what}`)), onSome: Effect.succeed })),
          )

        /** A `notre serve` that stays up, with its address once it prints one. */
        const serve = (options: { readonly installation: string; readonly args: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>> }) =>
          Effect.gen(function* () {
            const child = yield* spawnOf(options)
            const output = yield* collected(child)
            const text = yield* Effect.raceFirst(
              eventually(output.text(), printed => printed.split('\n').some(candidate => candidate.startsWith('http://')), 'an address', '120 seconds'),
              child.exitCode.pipe(
                Effect.flatMap(code =>
                  output
                    .errors()
                    .pipe(Effect.flatMap(errors => Effect.die(new Error(`notre serve exited ${Number(code)} before printing an address: ${errors}`)))),
                ),
              ),
            )
            const url = text.split('\n').find(candidate => candidate.startsWith('http://')) ?? ''
            assert.notStrictEqual(url, '', `notre serve printed no address:\n${text}\n${yield* output.errors()}`)

            return { child, url, output }
          })

        /** The address this home's record names, once `matches` accepts it; `None` while no record exists yet. */
        const record = (matches: (address: ServedAddress) => boolean) =>
          Effect.gen(function* () {
            const text = yield* fs.readFileString(path.join(home, 'servers', 'served.json')).pipe(Effect.option)

            if (Option.isNone(text)) return Option.none<ServedAddress>()
            const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(ServedAddress))(text.value)
            return Option.filter(decoded, matches)
          })

        const first = yield* serve({ installation: home, args: ['serve', '--no-hot', '--port', '0'] })
        const url = first.url
        yield* eventually(
          record(() => true),
          Option.isSome,
          'the running server to record its address',
        )

        // 1. Same build: the command works — the running address, a one-use link (minted by that server), exit 0.
        const same = yield* run({ installation: home, args: ['serve', '--no-hot', '--port', '0'] })
        assert.strictEqual(same.code, 0, `a second \`notre serve\` on the same build exits 0: ${same.stderr}`)
        assert.include(same.stdout, `already running at ${url}`, 'it names the server that answers')
        assert.match(same.stdout, /#login=[\w-]{10,}/u)

        // A flag this command cannot honour is said out loud, not ignored in silence.
        const flagged = yield* run({ installation: home, args: ['serve', '--no-hot', '--port', '1'] })
        assert.strictEqual(flagged.code, 0)
        assert.include(flagged.stdout, `already running at ${url}`)
        assert.include(flagged.stdout, '--port ignored (one server per home)')

        // 2. The old spellings are gone, not aliased.
        for (const args of [
          ['serve', 'restart'],
          ['serve', '--takeover'],
          ['serve', '--no-takeover'],
        ]) {
          const removed = yield* run({ installation: home, args })
          assert.notStrictEqual(removed.code, 0, `\`notre ${args.join(' ')}\` is refused: ${removed.stdout}`)
        }

        // 3. --open runs the browser opener `BROWSER` names, with the one-use link it printed.
        const opened = path.join(root, 'opened')
        const opener = path.join(root, 'opener.sh')
        yield* fs.writeFileString(opener, `#!/bin/sh\nprintf '%s' "$1" > '${opened}'\n`)
        yield* fs.chmod(opener, 0o755)
        const withOpen = yield* run({
          installation: home,
          args: ['serve', '--no-hot', '--port', '0', '--open'],
          env: { BROWSER: opener, NOTRECODE_OPEN: '1' },
        })
        assert.strictEqual(withOpen.code, 0, `--open still exits 0: ${withOpen.stderr}`)
        assert.isTrue(yield* fs.exists(opened), 'the injected opener ran')
        const printed = /web UI: (\S+)/u.exec(withOpen.stdout)?.[1] ?? ''
        assert.include(printed, '#login=', 'the printed line is a login link')
        assert.strictEqual((yield* fs.readFileString(opened)).trim(), printed, 'the browser was handed that same link')

        // 4. `--restart` replaces the same build and prints the way in: the owner could not find the web UI line after a
        //    restart. 5. An older build is replaced without being asked, the same way. Both exit once the successor serves.
        //    The stamp is fixed, and older than any bundle the harness builds (`mjuohs00` is 2026-01-01 in base36).
        const host = yield* Host
        for (const step of [
          { args: ['serve', '--no-hot', '--restart'], stamp: undefined },
          { args: ['serve', '--no-hot'], stamp: 'mjuohs00-0badc0de' },
        ]) {
          const before = Option.getOrThrow(yield* record(() => true))
          if (step.stamp !== undefined) yield* fs.writeFileString(path.join(home, 'servers', 'served.json'), JSON.stringify({ ...before, build: step.stamp }))
          const replaced = yield* run({ installation: home, args: step.args })
          assert.strictEqual(replaced.code, 0, `notre ${step.args.join(' ')}: ${replaced.stderr}`)
          assert.include(replaced.stdout, `took ${url} over`)
          assert.match(replaced.stdout, /web UI: \S+#login=\S+/u, 'the takeover prints a fresh one-use link')
          const after = Option.getOrThrow(
            yield* eventually(
              record(() => true),
              found => Option.match(found, { onNone: () => false, onSome: next => next.pid !== before.pid }),
              'the successor to record itself',
            ),
          )
          assert.strictEqual(after.url, url, 'the successor serves the address it took over')
          yield* eventually(host.isAlive(before.pid), alive => !alive, 'the replaced server to drain and exit')
        }
        // The last successor was started by a one-shot command, so it is this test's to stop.
        const last = Option.getOrThrow(yield* record(() => true))
        yield* host.signal({ pid: last.pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
        yield* eventually(host.isAlive(last.pid), alive => !alive, 'the last successor to stop')

        // Another home still serves its own server, untouched.
        const elsewhere = yield* serve({ installation: other, args: ['serve', '--no-hot', '--port', '0'] })
        assert.notStrictEqual(elsewhere.url, url)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Several source `notre serve` processes (~2-4 s each to boot) and one takeover.
    180_000,
  )
})
