import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import {
  checkoutFile,
  contributionsSay,
  eventually,
  hotPluginsModule,
  isAlive,
  keptPerImport,
  kernelEntry,
  launcherDescription,
  launcherMetadata,
  liveThroughAnEdit,
  saveLauncher,
  saveUntil,
  servedHome,
  successorOf,
  hotLayerTimeout,
  webBuildLayer,
} from './served-hot-reload-harness.ts'

/** A memory bound or a core edit under `--hot` hands the address to a server on the latest code (plans/work/true-hmr.md; the shared harness and its checkout lock: `served-hot-reload-harness.ts`). */
describe('notre serve --hot: a takeover keeps the address on the latest code', () => {
  it.layer(webBuildLayer, { excludeTestServices: true, timeout: hotLayerTimeout })(it => {
    // Owner, 2026-12-08: "we really have to let go of old modules and free memory when we're done with them". Node never
    // unloads an ES module, so what a reload leaves stays. A `--hot` server whose JS heap holds past its bound for three
    // reloads in a row hands the address to a fresh one on the same code through the S5 takeover: the successor boots
    // clean and the open pages reconnect. The launcher keeps ~8 MB of heap per import in this test's server only.
    it.effect(
      'a --hot server whose heap grows past its memory bound hands the address to a fresh one on the same code',
      () =>
        Effect.gen(function* () {
          const launcher = yield* checkoutFile(launcherMetadata)
          const served = yield* servedHome({ args: ['--hot'], environment: { NOTRECODE_HOT_MEMORY_BOUND_MB: '16' } })
          const metadata = {
            ...launcher,
            original: `${launcher.original}${keptPerImport(served.nonce, 'Array.from({ length: 1_000_000 }, (_, index) => index + 0.5)')}`,
          }
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('hot: watching the sources')),
            '120 seconds',
            served.failure('the watchers to start'),
          )
          yield* saveUntil({ served, metadata, label: 'past the bound', until: 'handing it over to a fresh one on the same code', times: 1, saves: 12 })
          yield* eventually(
            Effect.map(served.recordedPid, pid => pid !== served.serve.pid),
            '120 seconds',
            served.failure('the successor to take the address'),
          )
          assert.isTrue(globalThis.process.kill(yield* served.recordedPid, 0), 'the successor is alive')
          assert.include(yield* served.serve.stderr, 'heap grew', 'the server said how far past its baseline its heap grew before handing over')
        }).pipe(Effect.scoped),
      // Two servers from source: the successor boots a whole kernel, no web build and no browser.
      240_000,
    )

    // Breaker caveat (plans/work/true-hmr.md, round 3 #3) and the real-server A/B (research/hmr-memory-2026-12-08.md
    // §4): RSS swings by hundreds of MB with no trend while the heap stays flat, so an RSS bound chained fresh boots for
    // nothing. The bound counts the heap; RSS is only a ceiling. Here the launcher keeps 48 MB of Buffer (outside the JS
    // heap) per import: RSS climbs past a 40 MB bound, the heap does not.
    it.effect(
      'a --hot server whose RSS grows while its heap does not keeps serving under a 40 MB bound',
      () =>
        Effect.gen(function* () {
          const launcher = yield* checkoutFile(launcherMetadata)
          const served = yield* servedHome({ args: ['--hot'], environment: { NOTRECODE_HOT_MEMORY_BOUND_MB: '40' } })
          const metadata = { ...launcher, original: `${launcher.original}${keptPerImport(served.nonce, 'globalThis.Buffer.alloc(48 * 1_048_576, 1)')}` }
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('hot: watching the sources')),
            '120 seconds',
            served.failure('the watchers to start'),
          )
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each save waits on its reload
          for (const save of [1, 2, 3, 4]) yield* saveLauncher({ served, metadata, text: `Choose a view, outside the heap ${save}.` })
          const stderr = yield* served.serve.stderr
          assert.notInclude(stderr, 'handing it over to a fresh one', `four saves kept the heap under the bound:\n${stderr.slice(-3_000)}`)
          assert.strictEqual(yield* served.recordedPid, served.serve.pid, 'the server the test started still serves')
        }).pipe(Effect.scoped),
      // One server from source, four reloads.
      180_000,
    )

    // Breaker finding B6 (plans/work/true-hmr.md): a memory handover whose successor died left the bound spent: the server
    // served on and grew without it, since only a core save's mark was cleared when it served again.
    it.effect(
      'a --hot server whose memory-bound successor died hands over again once it grows past the bound',
      () =>
        Effect.gen(function* () {
          const metadata = yield* checkoutFile(launcherMetadata)
          // A 1 MB RSS ceiling: every reload is past it.
          const served = yield* servedHome({ args: ['--hot'], environment: { NOTRECODE_HOT_RSS_CEILING_MB: '1' } })
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('hot: watching the sources')),
            '120 seconds',
            served.failure('the watchers to start'),
          )
          const handing = 'handing it over to a fresh one on the same code'
          yield* saveUntil({ served, metadata, label: 'first bound', until: handing, times: 1, saves: 10 })
          const dead = yield* successorOf(served)
          yield* Effect.sync(() => isAlive(dead) && globalThis.process.kill(dead, 'SIGKILL'))
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('the next server did not take over')),
            '60 seconds',
            served.failure('the server to serve on after its successor died'),
          )
          assert.strictEqual(yield* served.recordedPid, served.serve.pid, 'the server the test started still serves')
          yield* saveUntil({ served, metadata, label: 'second bound', until: handing, times: 2, saves: 10 })
          yield* eventually(
            Effect.map(served.recordedPid, pid => pid !== served.serve.pid && pid !== dead).pipe(Effect.orElseSucceed(() => false)),
            '120 seconds',
            served.failure('a fresh server after the second handover'),
          )
        }).pipe(Effect.scoped),
      // Three servers from source; one is killed as it boots.
      300_000,
    )

    // Breaker finding B5 (plans/work/true-hmr.md): a built-in saved while a core edit's successor boots, after it imported
    // that built-in and before its watchers were live, was never served: the successor replayed core saves only.
    it.effect(
      'a built-in saved while the successor still boots is served by that successor',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const metadata = yield* checkoutFile(launcherMetadata)
          const watcherModule = yield* checkoutFile(hotPluginsModule)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('hot: watching the sources')),
            '120 seconds',
            served.failure('the watchers to start'),
          )
          // A core save: the successor imports the watcher module last, after every built-in, and this one waits there on a
          // gate, so the save below lands after it imported the launcher and before it watches anything.
          const reached = path.join(path.dirname(served.files.gate), 'successor-reached')
          const gate = path.join(path.dirname(served.files.gate), 'successor-gate')
          yield* watcherModule.write(
            [
              watcherModule.original,
              `if (globalThis.process.env['NOTRECODE_TEST_HOT_NONCE'] === ${JSON.stringify(served.nonce)} && globalThis.process.env['NOTRECODE_HOT_SINCE'] !== undefined) {`,
              "  const probeFs = globalThis.process.getBuiltinModule('node:fs')",
              `  probeFs.writeFileSync(${JSON.stringify(reached)}, '')`,
              `  while (!probeFs.existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 50))`,
              '}',
              '',
            ].join('\n'),
          )
          yield* eventually(
            fs.exists(reached).pipe(Effect.orElseSucceed(() => false)),
            '120 seconds',
            served.failure('the successor to reach the watcher module'),
          )
          const edited = `Choose a view, saved while the successor boots ${served.nonce}.`
          yield* metadata.write(metadata.original.replace(launcherDescription, edited))
          yield* fs.writeFileString(gate, '')
          yield* eventually(
            Effect.map(served.recordedPid, pid => pid !== served.serve.pid).pipe(Effect.orElseSucceed(() => false)),
            '120 seconds',
            served.failure('the successor to take the address'),
          )
          yield* eventually(
            contributionsSay(served.call, edited).pipe(Effect.orElseSucceed(() => false)),
            '60 seconds',
            Effect.map(
              fs.readFileString(path.join(served.home, 'logs', 'serve.log')).pipe(Effect.orElseSucceed(() => '')),
              text => `the successor to serve the save made while it booted; serve.log:\n${text.slice(-3_000)}`,
            ),
          )
        }).pipe(Effect.scoped),
      // Two servers from source, one after the other.
      300_000,
    )

    it.effect(
      'a kernel edit under --hot hands the address to a server on the new code: the page reconnects without a reload, the streaming turn finishes',
      () =>
        Effect.gen(function* () {
          const kernel = yield* checkoutFile(kernelEntry)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          yield* liveThroughAnEdit({
            served,
            takeover: true,
            edit: kernel.write(`${kernel.original}// a core edit under --hot\n`),
            answered: Effect.map(served.recordedPid, pid => pid !== served.serve.pid),
          })
          assert.include(yield* served.serve.stderr, 'is core code; handing this server over', 'the server said why it handed over')
        }).pipe(Effect.scoped),
      // Two servers from source (the successor boots on the edit), one browser and one scripted turn.
      300_000,
    )

    it.effect(
      'a kernel save made while the successor still boots is not lost: that successor hands over once more, to a server on the latest code (R4)',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const kernel = yield* checkoutFile(kernelEntry)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          const log = path.join(served.home, 'logs', 'serve.log')
          yield* kernel.write(`${kernel.original}// the first core edit under --hot\n`)
          const successor = yield* successorOf(served)
          // The old server handed over already and the successor is still booting: neither watches this save.
          yield* kernel.write(`${kernel.original}// the second core edit, while the successor boots\n`)
          const logText = fs.readFileString(log).pipe(Effect.orElseSucceed(() => ''))
          yield* eventually(
            Effect.map(served.recordedPid, pid => pid !== served.serve.pid && pid !== successor).pipe(Effect.orElseSucceed(() => false)),
            '180 seconds',
            Effect.map(logText, text => `a third server after the save the successor booted through; serve.log:\n${text.slice(-3_000)}`),
          )
          assert.include(yield* logText, 'is core code; handing this server over', 'the successor said why it handed over')
        }).pipe(Effect.scoped),
      // Three servers from source, one after the other.
      300_000,
    )

    it.effect(
      'a core file deleted while the successor still boots counts as a change: that successor hands over once more',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          const probe = path.join(path.dirname(kernelEntry), `hot-probe-${served.nonce}.ts`)
          yield* Effect.addFinalizer(() => fs.remove(probe, { force: true }).pipe(Effect.ignore))
          // A new core file is a core save: the first takeover.
          yield* fs.writeFileString(probe, 'export {}\n')
          const successor = yield* successorOf(served)
          // Removed while the successor boots: no file is newer, one is gone.
          yield* fs.remove(probe)
          yield* eventually(
            Effect.map(served.recordedPid, pid => pid !== served.serve.pid && pid !== successor).pipe(Effect.orElseSucceed(() => false)),
            '180 seconds',
            Effect.map(
              fs.readFileString(path.join(served.home, 'logs', 'serve.log')).pipe(Effect.orElseSucceed(() => '')),
              text => `a third server after the deletion; serve.log:\n${text.slice(-3_000)}`,
            ),
          )
        }).pipe(Effect.scoped),
      // Three servers from source, one after the other.
      300_000,
    )

    it.effect(
      'a server whose successor died keeps watching core saves: the save that fixes the crash hands it over',
      () =>
        Effect.gen(function* () {
          const kernel = yield* checkoutFile(kernelEntry)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          // Breaks only the servers that carry this test's nonce: the successor dies as it boots.
          yield* kernel.write(
            `${kernel.original}if (globalThis.process?.env.NOTRECODE_TEST_HOT_NONCE === '${served.nonce}') throw new Error('a broken core edit (test)')\n`,
          )
          const dead = yield* successorOf(served)
          yield* eventually(
            Effect.sync(() => !isAlive(dead)),
            '120 seconds',
            served.failure('the broken successor to die'),
          )
          assert.strictEqual(yield* served.recordedPid, served.serve.pid, 'the server the test started still serves')
          yield* kernel.write(`${kernel.original}// the fix\n`)
          yield* eventually(
            Effect.map(served.recordedPid, pid => pid !== served.serve.pid && pid !== dead).pipe(Effect.orElseSucceed(() => false)),
            '180 seconds',
            served.failure('a server on the fixed code'),
          )
        }).pipe(Effect.scoped),
      // Three servers from source; one dies at boot.
      300_000,
    )
  })
})
