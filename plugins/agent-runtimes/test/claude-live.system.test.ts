import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { agentRun, agentSteer } from '@notrecode/agent-loop'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsList, runsRecord, runsRecover, runsResume, runsStart } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { ExternalTurnInput, ExternalTurnOutput } from '@notrecode/agent-runtime-contracts/turn'
import { KeeperClient } from '../src/keeper/client.ts'
import { KeeperTurns } from '../src/keeper/turns.ts'
import { Host } from '@notrecode/host'
import { ClaudeSessions } from '../src/claude-session.ts'
import { steeredPartKind } from '../src/history.ts'
import { agentExternalSessionsUnposted, agentExternalSessionsWake } from '../src/warm-unposted.ts'
import { messagesOf, scratch, session, textOf, type Scratch } from './harness.ts'

/**
 * Claude Code's warm sessions (`agent-runtimes.claudeSessions`, plans/work/claude-runtime.md S8): one
 * `claude -p --input-format stream-json` per thread under its keeper, answering turn after turn on its stdin, reaped
 * when idle, and bounded only while idle. The recorded session (claude-live/two-turns.ndjson) proves two turns on one
 * process; the warm fake (fake-claude-warm.mjs, shaped after it) drives reaps, resumes and the idle cap.
 */
const timeout = 40_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** A `claude` shim for this scratch home: the fake it runs, with the files it reads and writes. */
const shim = (dirs: Scratch, fake: 'replay' | 'warm', environment: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const script =
      fake === 'replay'
        ? yield* path.fromFileUrl(new URL('./fixtures/claude-live/fake-claude.mjs', import.meta.url))
        : yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
    const file = path.join(path.dirname(dirs.home), 'claude')
    const exports = Object.entries(environment)
      .map(([name, value]) => `${name}='${value}' `)
      .join('')
    yield* fs.writeFileString(file, `#!/bin/sh\nexec env ${exports}'${process.execPath}' '${script}' "$@"\n`)
    yield* fs.chmod(file, 0o755)

    return file
  })

const spawnsOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(file).pipe(
      Effect.map(text => text.split('\n').filter(Boolean)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )
  })

const turn = (threadId: string, text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
    const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
    return yield* kernel.invoke(runsGet, { runId: run.runId })
  })

/**
 * Stops every warm session this home still has once the case ends (golden rule 13): a warm keeper otherwise waits out its
 * idle time, minutes after the test.
 */
const reapedAtEnd = (home: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const names = yield* sessionsOf(home)
      yield* Effect.forEach(
        names.map(name => name.slice(0, -'.json'.length)),
        runId => Effect.flatMap(KeeperClient.find({ home, runId }), record => (Option.isSome(record) ? KeeperClient.reap(record.value) : Effect.void)),
        { discard: true },
      )
    }).pipe(Effect.ignore),
  )

/** The keeper records of this home's warm sessions. */
const sessionsOf = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* fs.readDirectory(path.join(home, 'agent-runtimes', 'keepers')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

    return names.filter(name => name.startsWith('session-') && name.endsWith('.json'))
  })

describe('warm Claude Code sessions', () => {
  live('two turns on one thread are answered by one claude (recorded session)', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/two-turns.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'warm' })
          const first = yield* turn(thread.id, 'first message')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const second = yield* turn(thread.id, 'second message')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
          const text = textOf(yield* messagesOf(thread.id))
          assert.include(text, 'echo: first message')
          assert.include(text, 'echo: second message')
        }),
      )
      assert.lengthOf(yield* spawnsOf(spawns), 1, 'one claude answered both turns')
    }),
  )

  live('a warm CLI reporting its cumulative process ledger records each turn’s own spend, with cache writes, never the total again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_LEDGER: '1' })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'ledger' })
          assert.strictEqual((yield* turn(thread.id, 'first message')).state, 'completed')
          assert.strictEqual((yield* turn(thread.id, 'second message')).state, 'completed')
          // Two turns of 10 uncached + 90 cache read + 4 cache write: the second result carries 208 cumulative, not 208 new.
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          assert.deepInclude(
            usage.groups.find(entry => entry.key === thread.id),
            {
              calls: 2,
              inputTokens: 208,
              cachedTokens: 180,
              cacheWriteTokens: 8,
              outputTokens: 10,
            },
          )
        }),
      )
    }),
  )

  // QA 2026-12-11 row 11: with the MCP gateway on, every turn started a new keeper: the gateway's per-turn run id made
  // `--mcp-config` differ, and the keeper id hashes the launch arguments.
  live('with the MCP gateway, two turns on one thread still share one claude and one keeper', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/two-turns.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      const mcpGateway = { name: 'notrecode', command: process.execPath, args: ['notre', 'mcp', 'serve'], env: { NOTRECODE_HOME: dirs.home } }
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, mcpGateway, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'warm with a gateway' })
          const first = yield* turn(thread.id, 'first message')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const second = yield* turn(thread.id, 'second message')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
        }),
      )
      const launched = yield* spawnsOf(spawns)
      assert.lengthOf(launched, 1, 'one claude answered both turns')
      assert.include(launched[0] ?? '', '--mcp-config', 'the gateway reached the launch')
      assert.lengthOf(yield* sessionsOf(dirs.home), 1, 'one keeper holds the session')
    }),
  )

  live('an idle session is reaped, and the next turn starts a claude that resumes the session', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, claudeIdleMs: 200 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'reaped' })
          assert.strictEqual((yield* turn(thread.id, 'before the reap')).state, 'completed')
          yield* sessionsOf(dirs.home).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: names => names.length === 0 }),
            Effect.timeout('15 seconds'),
          )
          assert.strictEqual((yield* turn(thread.id, 'after the reap')).state, 'completed')
        }),
      )
      const started = yield* spawnsOf(spawns)
      assert.lengthOf(started, 2)
      assert.include(started[1] ?? '', '--resume warm-1', 'the new claude resumes the reaped session')
    }),
  )

  live('over the warm-idle cap the least recently used idle session stops before a new one starts', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, maxWarmIdleSessions: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const a = yield* kernel.invoke(threadsCreate, { title: 'a' })
          const b = yield* kernel.invoke(threadsCreate, { title: 'b' })
          assert.strictEqual((yield* turn(a.id, 'on a')).state, 'completed')
          assert.lengthOf(yield* sessionsOf(dirs.home), 1, "a's session stays warm")
          assert.strictEqual((yield* turn(b.id, 'on b')).state, 'completed')
          assert.lengthOf(yield* sessionsOf(dirs.home), 1, "a's idle session stopped for b's")
        }),
      )
      assert.lengthOf(yield* spawnsOf(spawns), 2)
    }),
  )

  live('running turns over the warm-idle cap are never refused or queued', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const gate = path.join(path.dirname(dirs.home), 'gate')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns, FAKE_WARM_GATE: gate })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true, maxWarmIdleSessions: 1 } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threads = yield* Effect.forEach(['a', 'b', 'c'], title => kernel.invoke(threadsCreate, { title }))
          const runs = yield* Effect.forEach(threads, thread => Effect.forkChild(turn(thread.id, `hold ${thread.title}`)))
          // Every turn's claude started while the others still run: the cap held none of them back.
          yield* spawnsOf(spawns).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: started => started.length === 3 }),
            Effect.timeout('15 seconds'),
          )
          yield* fs.writeFileString(gate, '')
          const settled = yield* Effect.forEach(runs, run => Fiber.await(run))
          assert.deepStrictEqual(
            settled.map(exit => (exit._tag === 'Success' ? exit.value.state : 'failed')),
            ['completed', 'completed', 'completed'],
          )
        }),
      )
    }),
  )
})

describe('a background subagent between two turns of a warm Claude Code session', () => {
  // Incident 2026-12-14 (sub-thread 1ce3d28e, seq 28 to 29): a background subagent worked on while no parent turn read
  // the session, and nothing it printed then reached its own thread; the next turn read only from its own first line.
  live('what it printed while no turn read the session reaches its own thread once, with the next turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gate = path.join(path.dirname(dirs.home), 'subagent-gate')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_SUBAGENT_GATE: gate })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'background subagent' })
          const first = yield* turn(thread.id, 'SUBAGENT start a helper')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          yield* fs.writeFileString(gate, '')
          // The subagent's line is in the session's spool: printed after the first turn settled, before the second.
          const [name] = (yield* sessionsOf(dirs.home)).filter(each => !each.endsWith('.wake.json'))
          yield* KeeperClient.readSpool({ home: dirs.home, runId: (name ?? '').slice(0, -'.json'.length) }).pipe(
            Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('between turns')))),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: printed => printed }),
            Effect.timeout('15 seconds'),
          )
          const second = yield* turn(thread.id, 'second message')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
          const links = (yield* messagesOf(thread.id))
            .flatMap(message => message.parts)
            .flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.subagent-thread' ? [part.data] : []))
          const own = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))(links[0])

          return { links: links.length, own: Option.isSome(own) ? textOf(yield* messagesOf(own.value.threadId)) : '' }
        }),
      )
      assert.strictEqual(outcome.links, 1, 'the subagent got one thread of its own')
      assert.strictEqual(outcome.own.split('subagent says hi between turns').length - 1, 1, 'its line between the turns reached its thread once')
    }),
  )
})

describe('pictures on a warm Claude Code turn', () => {
  // Incident 2026-12-14 (thread dbe0ea6f, seq 260 and 261): two messages with a picture each went out in one turn, and
  // only the last stdin line carried pictures, so the CLI read 260's "@Image1" as bare text.
  live('each message written to the CLI carries its own pictures', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const images = path.join(path.dirname(dirs.home), 'images.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_WARM_IMAGES: images })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'two pictures' })
          const post = (text: string, base64: string) =>
            Effect.gen(function* () {
              const stored = Schema.decodeUnknownSync(Schema.Struct({ uri: Schema.String, size: Schema.Number }))(
                yield* kernel.invokeEncoded('artifacts.put', { base64, name: 'shot.png', thread: thread.id }),
              )
              return yield* kernel.invoke(messagesSend, {
                thread: thread.id,
                parts: [
                  { _tag: 'Text', text },
                  { _tag: 'AttachmentRef', uri: stored.uri, mediaType: 'image/png', name: 'shot.png', size: stored.size },
                ],
              })
            })
          const first = yield* post('first picture @Image1', 'AAEC')
          const second = yield* post('second picture @Image1', 'AwQF')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })

          return { first: first.id, second: second.id, settled: yield* kernel.invoke(runsGet, { runId: run.runId }) }
        }),
      )
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      const lines = (yield* fs.readFileString(images)).split('\n').filter(Boolean)
      assert.deepStrictEqual(lines, [`${outcome.first} AAEC`, `${outcome.second} AwQF`], 'each stdin line carries its own message’s picture')
    }),
  )
})

/** A recorded session replayed by the fake claude, a turn started on it, and a steer written while it runs. */
const steered = (input: { readonly capture: string; readonly prompt: string; readonly steer: string; readonly mode: 'next-step' | 'now' }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* reapedAtEnd(dirs.home)
    const path = yield* Path.Path
    const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
    const capture = yield* path.fromFileUrl(new URL(`./fixtures/claude-live/${input.capture}.ndjson`, import.meta.url))
    const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
    const outcome = yield* session(
      { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: input.capture })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: input.prompt }] })
        const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
        // The turn is live on its warm CLI: a steer can be written to it.
        yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
          Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
          Effect.timeout('15 seconds'),
        )
        const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: input.steer, mode: input.mode })
        const settled = yield* kernel
          .invoke(runsGet, { runId: run.runId })
          .pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
            Effect.timeout('20 seconds'),
          )

        return { steer, settled, text: textOf(yield* messagesOf(thread.id)) }
      }),
    )

    return { ...outcome, spawns: yield* spawnsOf(spawns) }
  })

describe('steering a warm Claude Code turn', () => {
  live('a next-step steer during a running tool joins the turn: one run, one result answers both', () =>
    Effect.gen(function* () {
      const outcome = yield* steered({
        capture: 'priority-next-during-running-tool',
        prompt: 'TOOL-GATED run the gated command',
        steer: 'STEER-NEXT also mention this',
        mode: 'next-step',
      })
      assert.strictEqual(outcome.steer.delivered, 'next-step', 'written to the running CLI, not queued for later')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'tool done; I also read STEER-NEXT')
      assert.lengthOf(outcome.spawns, 1)
    }),
  )

  live('a next-step steer during the final request becomes the next turn of the same run', () =>
    Effect.gen(function* () {
      const outcome = yield* steered({
        capture: 'priority-next-during-final-request',
        prompt: 'TOOL-READ please read the file',
        steer: 'STEER-NEXT also mention this',
        mode: 'next-step',
      })
      assert.strictEqual(outcome.steer.delivered, 'next-step')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: STEER-NEXT also mention this', 'the run waited for the steer’s own answer')
      assert.lengthOf(outcome.spawns, 1)
    }),
  )

  live('a now steer interrupts the running tool, then the message is answered, and the turn does not fail', () =>
    Effect.gen(function* () {
      const outcome = yield* steered({
        capture: 'interrupt-running-tool',
        prompt: 'TOOL-SLEEP run the slow command',
        steer: 'after the interrupt',
        mode: 'now',
      })
      assert.strictEqual(outcome.steer.delivered, 'next-step')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'after the interrupt')
      assert.lengthOf(outcome.spawns, 1)
    }),
  )
})

describe('background tasks of a warm Claude Code session', () => {
  live('a task that ends after the turn settled reaches the thread in a wake run, tied to its task id', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/background-agent-late.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'background' })
          const first = yield* turn(thread.id, 'BG-AGENT start the background task')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          // The subagent ends after the turn's result: a second run of the thread picks up what it reported.
          const wake = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code' }).pipe(
            Effect.map(runs => runs.find(run => run.runId !== first.runId && run.threadId === thread.id && run.state === 'completed')),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: run => run !== undefined }),
            Effect.timeout('20 seconds'),
          )
          const record = yield* kernel.invoke(runsRecord, { runId: wake?.runId ?? '' })
          // While the task ran the thread had a run of its own saying so; the task's end settled it.
          const background = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code.background', threadId: thread.id })

          // Owner 2026-12-14: the subagent opens as any other thread, the one its work is mirrored into, linked under this one.
          const mirrored = (yield* messagesOf(thread.id))
            .flatMap(message => message.parts)
            .flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.subagent-thread' ? [part.data] : []))
          const ownThread = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))(mirrored[0])
          const ownMessages = Option.isSome(ownThread) ? yield* messagesOf(ownThread.value.threadId) : []
          const posted = JSON.stringify(yield* messagesOf(thread.id))

          // The subagent's answer is the `Agent` call's tool result, posted by the wake run.
          return {
            posted,
            wakeEntry: record.entries.find(entry => entry.name === 'external-wake'),
            background: background.map(run => run.state),
            mirrored: mirrored.length,
            ownMessages: ownMessages.length,
          }
        }),
      )
      assert.include(outcome.posted, 'subagent finished its task', "the subagent's late result is on the thread")
      assert.strictEqual(outcome.mirrored, 1, 'the subagent got one thread of its own')
      assert.isAbove(outcome.ownMessages, 0, 'its work reads in its own thread')
      // The wake turn says what started it, so the timeline draws it apart from the turn before (owner 2026-12-13).
      assert.include(outcome.posted, '"kind":"agent.turn-trigger","data":{"source":"task","text":"subagent finished its task"}')
      assert.deepInclude(outcome.wakeEntry?.data, { taskIds: ['a882e6aa1e60086d9'] })
      assert.deepStrictEqual(outcome.background, ['completed'], 'the background work showed as its own run until the task reported')
      assert.lengthOf(yield* spawnsOf(spawns), 1, 'the same claude answered both')
    }),
  )

  // Owner 2026-12-14: a subagent's own command ending woke the parent thread, whose wake turn read "Background task
  // finished" with that command, then "Working · Thinking" for minutes: the CLI starts no turn for a subagent's own task.
  live("a subagent's own command ending neither wakes the thread nor names the turn the subagent's end starts", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/subagent-own-command-late.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture, FAKE_CLI_SPAWNS: spawns })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'subagent command' })
          const first = yield* turn(thread.id, 'BG-AGENT start the background task')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const wake = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code' }).pipe(
            Effect.map(runs => runs.find(run => run.runId !== first.runId && run.threadId === thread.id && run.state === 'completed')),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: run => run !== undefined }),
            Effect.timeout('20 seconds'),
          )
          const record = yield* kernel.invoke(runsRecord, { runId: wake?.runId ?? '' })

          return { posted: JSON.stringify(yield* messagesOf(thread.id)), wakeEntry: record.entries.find(entry => entry.name === 'external-wake') }
        }),
      )
      assert.include(outcome.posted, '"kind":"agent.turn-trigger","data":{"source":"task","text":"subagent finished its task"}')
      assert.notInclude(outcome.posted, '"text":"jj workspace add --name legacy-config"', "the subagent's command is not the parent's trigger")
      // The wake is the subagent's end: the parent turn never waited on the subagent's own command.
      assert.deepInclude(outcome.wakeEntry?.data, { taskIds: ['a882e6aa1e60086d9'] })
    }),
  )

  // Incident 2026-12-12-warm-unposted: a wake run armed the next wake only for tasks it saw start itself, so the CLI's
  // later turns of its own, for tasks an earlier turn started, ran with no run and were never posted.
  live('each turn the CLI starts on its own, for any task still running, is a wake run that posts it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'two background tasks' })
          assert.strictEqual((yield* turn(thread.id, 'start BACKGROUND2 tasks')).state, 'completed')
          const postedUntil = (text: string) =>
            messagesOf(thread.id).pipe(
              Effect.map(messages => textOf(messages)),
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: posted => posted.includes(text) }),
              Effect.timeout('20 seconds'),
            )
          yield* fs.writeFileString(files.tasks, '')
          yield* postedUntil('noted the background result')
          yield* fs.writeFileString(`${files.tasks}-2`, '')
          assert.include(yield* postedUntil('noted the second background result'), 'noted the second background result')
          const runs = yield* kernel.invoke(runsList, { threadId: thread.id }).pipe(
            Effect.repeat({
              schedule: Schedule.spaced('100 millis'),
              until: each => each.every(run => ['completed', 'failed', 'cancelled'].includes(run.state)),
            }),
            Effect.timeout('10 seconds'),
          )
          // Two turns of the CLI's own, two wake runs; nothing left running once every task reported.
          assert.lengthOf(
            runs.filter(run => run.runId.startsWith('wake-')),
            2,
          )
        }),
      )
      assert.lengthOf(yield* spawnsOf(files.spawns), 1)
    }),
  )
})

describe('Now on a warm Claude Code turn', () => {
  live('an interrupt keeps a steer the CLI still queued: it runs after, once, and the run waits for it and the Now message', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawns = path.join(path.dirname(dirs.home), 'spawns.log')
      const gate = path.join(path.dirname(dirs.home), 'gate')
      const inputs = path.join(path.dirname(dirs.home), 'inputs.log')
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: spawns, FAKE_WARM_GATE: gate, FAKE_WARM_INPUTS: inputs })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'drain' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          // A steer the running CLI queues, then Now: the interrupt answers it `still_queued`, so it drains after.
          const queued = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'queued steer', mode: 'next-step' })
          const now = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'now steer', mode: 'now' })
          yield* fs.writeFileString(gate, '')
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )

          return { queued, now, settled, text: textOf(yield* messagesOf(thread.id)) }
        }),
      )
      assert.strictEqual(outcome.now.delivered, 'next-step')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: queued steer')
      assert.include(outcome.text, 'echo: now steer')
      const read = (yield* fs.readFileString(inputs)).split('\n').filter(Boolean)
      assert.strictEqual(read.length, new Set(read).size, 'no message was written to the CLI twice')
      assert.lengthOf(read, 3)
      assert.lengthOf(yield* spawnsOf(spawns), 1)
    }),
  )
})

describe('a message that arrives as a warm Claude Code turn ends', () => {
  // Incident 2026-12-14 (thread dbe0ea6f, seq 260): the queue sent its row the moment the turn completed; agent.run found
  // the finished turn's claim still recorded, joined it and started nothing, so the message sat unanswered.
  live('a message the queue sends when the turn completes starts the next turn, answered once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'queued at the end' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const queued = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'queued while the turn ran' })
          assert.strictEqual(queued.queued.state, 'queued', 'the turn still ran: the message waits in the queue')
          yield* fs.writeFileString(files.gate, '')
          const text = yield* messagesOf(thread.id).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.includes('echo: queued while the turn ran') }),
            Effect.timeout('20 seconds'),
            Effect.catchTag('TimeoutError', () => Effect.map(messagesOf(thread.id), textOf)),
          )
          const turns = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 10 })

          return { text, turns }
        }),
      )
      assert.include(outcome.text, 'echo: queued while the turn ran', 'a turn answered the queued message')
      assert.strictEqual(outcome.text.split('echo: queued while the turn ran').length - 1, 1, 'its answer was posted once')
      assert.lengthOf(outcome.turns, 2, 'the queued message started a turn of its own')
      const read = (yield* fs.readFileString(files.inputs)).split('\n').filter(Boolean)
      assert.strictEqual(read.length, new Set(read).size, 'no message was written to the CLI twice')
    }),
  )

  live('a steer still posting when the turn reads its last result is answered by that turn, once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const posting = yield* Deferred.make<void>()
      const posted = yield* Deferred.make<void>()
      // Holds the steer's post, so the turn reads its last result while the steer is between its check and its write.
      const heldSteerPost = definePlugin({
        id: 'test-held-steer-post',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(messagesSend).around({
            name: 'hold-steer-post',
            wrap: next => input =>
              input.parts.some(part => part._tag === 'Extension' && part.kind === steeredPartKind)
                ? Effect.andThen(Effect.andThen(Deferred.succeed(posting, undefined), Deferred.await(posted)), next(input))
                : next(input),
          }),
        ]),
      })
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const outcome = yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true }, plugins: [heldSteerPost] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer at the end' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'held turn' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
          yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const steer = yield* Effect.forkChild(kernel.invoke(agentSteer, { runId: run.runId, text: 'late steer', mode: 'next-step' }))
          yield* Deferred.await(posting)
          yield* fs.writeFileString(files.gate, '')
          // The turn has read its own answer; before the fix it then settled and stopped following its CLI.
          yield* messagesOf(thread.id).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each.includes('echo: held turn') }),
            Effect.timeout('15 seconds'),
          )
          const followedThrough = yield* Effect.sync(() => ClaudeSessions.turnOf(run.runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn === undefined }),
            Effect.timeout('2 seconds'),
            Effect.as(false),
            Effect.catchTag('TimeoutError', () => Effect.succeed(true)),
          )
          yield* Deferred.succeed(posted, undefined)
          // Before the fix the steer wrote to the connection the settled turn had closed, and never returned.
          const steered = yield* Fiber.join(steer).pipe(Effect.timeout('10 seconds'), Effect.option)
          assert.isTrue(Option.isSome(steered), 'the steer returned')
          const text = yield* messagesOf(thread.id).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each.includes('echo: late steer') }),
            Effect.timeout('20 seconds'),
            Effect.catchTag('TimeoutError', () => Effect.map(messagesOf(thread.id), textOf)),
          )
          const settled = yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: detail => detail.state === 'completed' || detail.state === 'failed' }),
              Effect.timeout('20 seconds'),
            )

          return { text, settled, followedThrough }
        }),
      )
      assert.isTrue(outcome.followedThrough, 'the turn kept following its CLI while the steer was posting')
      assert.strictEqual(outcome.settled.state, 'completed', outcome.settled.reason ?? '')
      assert.include(outcome.text, 'echo: late steer', 'a turn read and posted the steer’s answer')
      assert.strictEqual(outcome.text.split('echo: late steer').length - 1, 1, 'its answer was posted once')
      const read = (yield* fs.readFileString(files.inputs)).split('\n').filter(Boolean)
      assert.strictEqual(read.length, new Set(read).size, 'no message was written to the CLI twice')
    }),
  )
})

/** Files beside a scratch home the warm fake reads and writes. */
const filesOf = (dirs: Scratch) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const beside = (name: string) => path.join(path.dirname(dirs.home), name)
    return { spawns: beside('spawns.log'), gate: beside('gate'), tasks: beside('task-gate'), report: beside('report-gate'), inputs: beside('inputs.log') }
  })

/**
 * A server that dies mid-turn: the drive stops with the turn handed over (as a draining or killed server leaves it), the
 * run stays running and the warm session's keeper keeps its CLI.
 */
const serverDiesMidTurn = (threadTitle: string, text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: threadTitle })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })
    const runId = globalThis.crypto.randomUUID()
    const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
    yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
      Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
      Effect.timeout('15 seconds'),
    )
    // The draining server waits on the runs it drives that were not handed over: a warm turn is named by its run, not by
    // its session's keeper, or the drain waits out its cap (incident 2026-12-12-stuck-warm).
    assert.include(KeeperTurns.handOver(), runId)
    yield* Fiber.interrupt(drive)

    return { threadId: thread.id, runId }
  })

/** The warm session keeper of a home (one thread), once it runs. */
const sessionKeeper = (home: string) =>
  Effect.gen(function* () {
    // The record appears once the session's keeper bound: wait for it, and never take a pending wake's file for it.
    const [name] = yield* sessionsOf(home).pipe(
      Effect.map(names => names.filter(each => !each.endsWith('.wake.json'))),
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }),
      Effect.timeout('10 seconds'),
    )
    const record = yield* KeeperClient.find({ home, runId: (name ?? '').slice(0, -'.json'.length) }).pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => Option.exists(found, each => each.childPid !== null) }),
      Effect.timeout('10 seconds'),
    )
    const live = Option.getOrThrow(record)
    // A signal to process group 0 would be this test's own: no CLI pid is a failure, never a fallback.
    if (live.childPid === null) return yield* Effect.die('the session keeper never named its CLI')

    return { ...live, childPid: live.childPid }
  })

describe('a warm Claude Code turn across a server crash', () => {
  live('the next drive re-attaches to the live session and settles the turn, answering once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn('crash', 'answer after the crash'))
      // The CLI answers while no server listens.
      yield* fs.writeFileString(files.gate, '')
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.strictEqual(resumed.text.split('echo: answer after the crash').length - 1, 1, 'the answer was posted once')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1)
    }),
  )

  live('a session keeper that died after the answer settles the turn from its spool, never as uncertain', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn('spool', 'answer in the spool'))
      const record = yield* sessionKeeper(dirs.home)
      yield* fs.writeFileString(files.gate, '')
      // The result is in the spool, then keeper and CLI die (a reboot).
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('"type":"result"')))),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }),
        Effect.timeout('15 seconds'),
      )
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId })

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.strictEqual(resumed.text.split('echo: answer in the spool').length - 1, 1)
    }),
  )

  live('a session keeper that died before the answer leaves the turn delivery uncertain', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(options, serverDiesMidTurn('lost', 'never answered'))
      const record = yield* sessionKeeper(dirs.home)
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      const run = yield* session(
        options,
        Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsResume, { runId: crashed.runId })),
      )
      assert.strictEqual(run.state, 'failed')
      assert.include(run.reason ?? '', 'delivery uncertain')
    }),
  )

  live('a steer during the turn survives a takeover: the next drive re-attaches and the turn settles, answering once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const crashed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer across a takeover' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: turn => turn !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* kernel.invoke(agentSteer, { runId, text: 'STEER also mention this', mode: 'next-step' })
          // The CLI read the steer's line (it joined the running turn) before this server left.
          yield* fs.readFileString(files.inputs).pipe(
            Effect.map(text => text.split('\n').filter(Boolean)),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length === 2 }),
            Effect.timeout('15 seconds'),
          )
          assert.include(KeeperTurns.handOver(), runId)
          yield* Fiber.interrupt(drive)

          return { threadId: thread.id, runId }
        }),
      )
      // The CLI answers both lines while no server listens; the next server adopts the turn from its keeper.
      yield* fs.writeFileString(files.gate, '')
      const resumed = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsResume, { runId: crashed.runId }).pipe(Effect.timeout('30 seconds'))

          return { run, text: textOf(yield* messagesOf(crashed.threadId)) }
        }),
      )
      assert.strictEqual(resumed.run.state, 'completed', resumed.run.reason ?? '')
      assert.strictEqual(resumed.text.split('echo: first').length - 1, 1, 'the answer was posted once')
      assert.strictEqual(resumed.text.split('echo: STEER also mention this').length - 1, 1, "the steer's answer was posted once")
    }),
  )

  live('a wake pending when the server stopped is followed by the next server', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      const threadId = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          // The pending wake is written down before this server stops.
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }), Effect.timeout('10 seconds'))

          return thread.id
        }),
      )
      // The task reports while no server runs.
      yield* fs.writeFileString(files.tasks, '')
      const posted = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          return yield* messagesOf(threadId).pipe(
            Effect.map(messages => JSON.stringify(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('background done') }),
            Effect.timeout('20 seconds'),
          )
        }),
      )
      assert.include(posted, 'background done')
      assert.lengthOf(yield* wakesOf, 0, 'the followed wake is no longer pending')
    }),
  )

  // Thread 77c9093f (2026-12-15): a `notre mcp serve` booted beside the live server, re-armed the server's pending wake
  // and drove it with none of the server's live turns in view: it posted the live turn's lines a second time, and its run
  // failed when that process exited.
  live('a pending wake another live process watches is not re-armed here', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      const threadId = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake watched elsewhere' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }), Effect.timeout('10 seconds'))

          return thread.id
        }),
      )
      // The process that armed it (this test's parent stands in for the live server) still runs.
      const [name] = yield* wakesOf
      const file = path.join(keepers, name ?? '')
      const pending = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(yield* fs.readFileString(file))
      yield* fs.writeFileString(file, JSON.stringify({ ...pending, armedPid: process.ppid }))
      yield* fs.writeFileString(files.tasks, '')
      const posted = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runsRecover, {})
          // A re-armed watcher reads the reported task at once and posts its output well within this bound.
          return yield* messagesOf(threadId).pipe(
            Effect.map(messages => JSON.stringify(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('background done') }),
            Effect.timeoutOption('3 seconds'),
          )
        }),
      )
      assert.isTrue(Option.isNone(posted), 'the live process that armed the wake posts its output, not this one')
      assert.lengthOf(yield* wakesOf, 1, 'the wake stays pending for the process that watches it')
    }),
  )

  // Thread 77c9093f (2026-12-15): a message sent while a wake run read the session joined that run, which writes nothing to
  // the CLI: the message was posted and never answered.
  live('a message sent while a wake run reads the session starts a turn instead of joining the wake', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'message during a wake' })
          const first = yield* turn(thread.id, 'start a BACKGROUND task')
          assert.strictEqual(first.state, 'completed', first.reason ?? '')
          const record = yield* sessionKeeper(dirs.home)
          const after = Option.getOrElse(
            yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(Effect.map(spool => Option.map(spool, each => each.lines.length))),
            () => 0,
          )
          const base = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(first.input)
          // The task has not reported: this wake waits for a turn of the CLI's own and reads nothing meanwhile.
          const wakeRunId = 'wake-during-message'
          yield* Effect.forkChild(
            kernel.invoke(runsStart, {
              kind: 'agent.external.claude-code',
              runId: wakeRunId,
              input: Schema.decodeUnknownSync(ExternalTurnInput)({ ...base, wake: { keeperId: record.runId, after } }),
              threadId: thread.id,
            }),
          )
          yield* kernel
            .invoke(runsGet, { runId: wakeRunId })
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: run => run.state === 'running' }),
              Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 100 }),
              Effect.timeout('10 seconds'),
            )
          const second = yield* turn(thread.id, 'second message').pipe(Effect.timeout('20 seconds'))
          assert.notStrictEqual(second.runId, wakeRunId, 'the message did not join the wake run')
          assert.strictEqual(second.state, 'completed', second.reason ?? '')
          assert.include(textOf(yield* messagesOf(thread.id)), 'echo: second message')
        }),
      )
    }),
  )

  // Recovery for incident 2026-12-12-warm-unposted: answers a session printed that no run read are listed from its spool
  // and posted by a wake run from its last acknowledged line.
  live('answers no run read are listed from the spool, and a confirmed wake posts them', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      const threadId = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'unposted' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }), Effect.timeout('10 seconds'))

          return thread.id
        }),
      )
      // The wake is lost (as no wake was armed in the incident) and the CLI answers on its own while no server runs.
      yield* Effect.forEach(yield* wakesOf, name => fs.remove(path.join(keepers, name)), { discard: true })
      yield* fs.writeFileString(files.tasks, '')
      yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const listed = yield* kernel
            .invoke(agentExternalSessionsUnposted, {})
            .pipe(
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: sessions => sessions.some(each => each.unposted.length > 0) }),
              Effect.timeout('10 seconds'),
            )
          const keeperId = listed[0]?.keeperId ?? ''
          assert.lengthOf(listed[0]?.unposted ?? [], 1)
          const preview = yield* kernel.invoke(agentExternalSessionsWake, { threadId, keeperId, confirm: false })
          assert.deepInclude(preview, { started: false, unposted: 1, reason: null })
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'noted the background result', 'a preview posts nothing')
          const other = yield* kernel.invoke(threadsCreate, { title: 'another thread' })
          const refused = yield* kernel.invoke(agentExternalSessionsWake, { threadId: other.id, keeperId, confirm: true })
          assert.isFalse(refused.started, "another thread's session is never posted there")
          assert.isTrue((yield* kernel.invoke(agentExternalSessionsWake, { threadId, keeperId, confirm: true })).started)
          yield* messagesOf(threadId).pipe(
            Effect.map(textOf),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
        }),
      )
    }),
  )

  // The incident's keeper was gone by the time it was found: only a copy of its spool was left. Its unread answers are
  // posted from that copy as the agent's messages, once, and no model turn starts.
  live("a gone keeper's copied spool is recovered onto its thread: previewed, posted once, no new turn", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'recovered' })
          assert.strictEqual((yield* turn(thread.id, 'hello')).state, 'completed')
          const keeperId = (yield* sessionsOf(dirs.home))[0]?.slice(0, -'.json'.length) ?? ''
          assert.match(keeperId, /^session-/u)
          const line = (seq: number, text: string) => JSON.stringify({ _tag: 'Line', seq, text })
          const said = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
          const result = (text: string) => JSON.stringify({ type: 'result', result: text })
          const copy = path.join(path.dirname(dirs.home), 'incident', `${keeperId}.spool.jsonl`)
          yield* fs.makeDirectory(path.dirname(copy), { recursive: true })
          yield* fs.writeFileString(
            copy,
            [
              line(1, said('already read')),
              line(2, result('already read')),
              JSON.stringify({ _tag: 'Ack', seq: 2 }),
              line(3, said('RECOVERED one')),
              line(4, result('RECOVERED one')),
              line(5, result('RECOVERED two')),
            ].join('\n'),
          )
          const listed = yield* kernel.invoke(agentExternalSessionsUnposted, { spool: copy })
          assert.deepStrictEqual(
            listed.map(each => ({ keeperId: each.keeperId, seqs: each.unposted.map(result => result.seq) })),
            [{ keeperId, seqs: [4, 5] }],
          )
          const runsBefore = (yield* kernel.invoke(runsList, { threadId: thread.id })).length
          const preview = yield* kernel.invoke(agentExternalSessionsWake, { threadId: thread.id, spool: copy, confirm: false })
          assert.deepInclude(preview, { mode: 'recover', started: false, unposted: 2, recovered: 0, reason: null })
          assert.notInclude(textOf(yield* messagesOf(thread.id)), 'RECOVERED', 'a preview posts nothing')
          const other = yield* kernel.invoke(threadsCreate, { title: 'another thread' })
          const refused = yield* kernel.invoke(agentExternalSessionsWake, { threadId: other.id, spool: copy, confirm: true })
          assert.strictEqual(refused.recovered, 0, "another thread's session is never posted there")
          assert.isNotNull(refused.reason)
          const posted = yield* kernel.invoke(agentExternalSessionsWake, { threadId: thread.id, spool: copy, confirm: true })
          assert.deepInclude(posted, { mode: 'recover', started: false, recovered: 2 })
          const again = yield* kernel.invoke(agentExternalSessionsWake, { threadId: thread.id, spool: copy, confirm: true })
          assert.strictEqual(again.recovered, 0, 'a repeated recovery posts nothing twice')
          const messages = yield* messagesOf(thread.id)
          const recovered = messages.filter(message => textOf([message]).startsWith('RECOVERED'))
          assert.deepStrictEqual(
            recovered.map(message => ({ text: textOf([message]), author: message.author.id })),
            [
              { text: 'RECOVERED one', author: 'agent:claude-code' },
              { text: 'RECOVERED two', author: 'agent:claude-code' },
            ],
          )
          assert.strictEqual((yield* kernel.invoke(runsList, { threadId: thread.id })).length, runsBefore, 'no model turn started')
        }),
      )
    }),
  )
})

// plans/work/runtime-hardening.md R3, the turn path: a recorded session replayed through agent.run in each mode reads
// every line it printed, so a turn's output names no unhandled line. A CLI whose lines drift shows up here first.
describe('recorded sessions on the turn path, in each mode', () => {
  live('a CLI per turn: the recorded background-agent turn completes and leaves no line unread', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/background-agent-stdin-closed.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'per turn' })
          const done = yield* turn(thread.id, 'BG-AGENT start the background task')
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          assert.notProperty(Schema.decodeUnknownSync(ExternalTurnOutput)(done.output), 'unhandledLines')
        }),
      )
    }),
  )

  live('a warm session: both recorded turns complete and leave no line unread', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const path = yield* Path.Path
      const capture = yield* path.fromFileUrl(new URL('./fixtures/claude-live/two-turns.ndjson', import.meta.url))
      const claude = yield* shim(dirs, 'replay', { FAKE_CLAUDE_CAPTURE: capture })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'warm' })
          for (const text of ['first message', 'second message']) {
            const done = yield* turn(thread.id, text)
            assert.strictEqual(done.state, 'completed', done.reason ?? '')
            assert.notProperty(Schema.decodeUnknownSync(ExternalTurnOutput)(done.output), 'unhandledLines', text)
          }
        }),
      )
    }),
  )
})

// plans/work/runtime-hardening.md R4.1 and R4.2: the chaos matrix's warm cells (chaos.system.test.ts names them).
describe('warm sessions with a process killed', () => {
  live('a warm CLI killed mid-turn fails that turn once, and the next turn starts a claude that resumes the session', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'warm cli killed' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true }))
          const record = yield* sessionKeeper(dirs.home)
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: messages => textOf(messages).includes('echo: first') }),
            Effect.timeout('10 seconds'),
          )
          yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' })
          const killed = yield* Fiber.join(drive).pipe(Effect.flatMap(run => kernel.invoke(runsGet, { runId: run.runId })))
          assert.strictEqual(killed.state, 'failed', killed.reason ?? '')
          yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
          yield* fs.writeFileString(files.gate, '')
          const next = yield* turn(thread.id, 'second')
          assert.strictEqual(next.state, 'completed', next.reason ?? '')
          assert.strictEqual(textOf(yield* messagesOf(thread.id)).split('echo: first').length - 1, 1, 'the killed turn posted its answer once')
        }),
      )
      const started = yield* spawnsOf(files.spawns)
      assert.lengthOf(started, 2, 'a new claude after the killed one')
      assert.include(started[1] ?? '', '--resume', 'the new claude resumes the session')
    }),
  )

  live('a session keeper killed while a background task is pending leaves no claude running and no wake pending forever', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks })
      const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
      const wakesOf = fs.readDirectory(keepers).pipe(
        Effect.map(names => names.filter(name => name.endsWith('.wake.json'))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake keeper killed' })
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: names => names.length > 0 }), Effect.timeout('10 seconds'))
          const record = yield* sessionKeeper(dirs.home)
          yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
          yield* host
            .isAlive(record.childPid)
            .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
          yield* wakesOf.pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: names => names.length === 0 }), Effect.timeout('15 seconds'))
        }),
      )
    }),
  )

  // Incident 2026-12-12-stuck-warm, fixed 2026-12-15: a second reader (a wake turn's attach) cut off the live turn's
  // connection, failing it. Several readers now share the session's lines; the live turn completes, answering once.
  live('a reader attaching beside a live turn reads the same lines without cutting the turn off', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_START_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'read beside a live turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const runId = globalThis.crypto.randomUUID()
          const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          const record = yield* sessionKeeper(dirs.home)
          // Another reader attaches beside the turn and reads to the result while opening the gate.
          const reader = yield* KeeperClient.attach({
            record,
            authorize: Effect.void,
            launch: { input: null, end: false },
            after: null,
            control: false,
            onLine: () => Effect.void,
            onAttached: () => Effect.void,
            onConnected: () => fs.writeFileString(files.gate, '').pipe(Effect.orDie),
            until: text => Effect.succeed(text.includes('"type":"result"')),
          }).pipe(Effect.scoped)
          assert.strictEqual(reader.exitCode, 0)
          const done = yield* Fiber.join(drive).pipe(Effect.flatMap(run => kernel.invoke(runsGet, { runId: run.runId })))
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          assert.strictEqual(textOf(yield* messagesOf(thread.id)).split('echo: first').length - 1, 1, 'the answer was posted once')
        }),
      )
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'the session kept its one claude')
      assert.lengthOf(yield* spawnsOf(files.inputs), 1, 'the message was written to claude once')
    }),
  )

  // Bug B (2026-12-15 11:12): a background task of the session reported while a live turn of the thread was attached;
  // the wake run that started attached over that turn and failed it. The live turn already reads the session, so the
  // wake does not start beside it, and the background result reaches the thread through the live turn.
  live('a background task that reports during a live turn folds into that turn: no wake run and no failure', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_TASK_GATE: files.tasks,
        FAKE_WARM_INPUTS: files.inputs,
      })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'background during a live turn' })
          yield* fs.writeFileString(files.gate, '')
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          // The next turn is held before its result, while the background task still runs.
          yield* fs.remove(files.gate)
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'second' }] })
          const runId = globalThis.crypto.randomUUID()
          const live = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          yield* Effect.sync(() => spawnsOf(files.inputs)).pipe(
            Effect.flatten,
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: lines => lines.length >= 2 }),
            Effect.timeout('15 seconds'),
          )
          // The background task reports while the live turn is attached.
          yield* fs.writeFileString(files.tasks, '')
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('15 seconds'),
          )
          yield* fs.writeFileString(files.gate, '')
          const done = yield* Fiber.join(live).pipe(Effect.flatMap(run => kernel.invoke(runsGet, { runId: run.runId })))
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          const wakes = (yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', limit: 50 })).filter(run => run.runId.startsWith('wake-'))
          assert.deepStrictEqual(
            wakes.map(run => run.runId),
            [],
            'a wake run started beside the live turn on the same session',
          )
          const text = textOf(yield* messagesOf(thread.id))
          assert.strictEqual(text.split('echo: second').length - 1, 1)
          assert.strictEqual(text.split('noted the background result').length - 1, 1)
        }),
      )
    }),
  )

  // Bug B, a wake run started while a live turn already reads the session (2026-12-15 11:12: wake-session-…-366): the
  // wake attached over the live turn's connection and one of them failed. A wake now folds into the live turn: it
  // completes quietly, the live turn posts what is left once, and no connection is closed under anyone.
  live('a wake run started while a live turn reads the session folds into it, nothing failing and nothing twice', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', {
        FAKE_CLI_SPAWNS: files.spawns,
        FAKE_WARM_GATE: files.gate,
        FAKE_WARM_TASK_GATE: files.tasks,
        FAKE_WARM_REPORT_GATE: files.report,
        FAKE_WARM_INPUTS: files.inputs,
      })
      yield* session(
        { ...dirs, mode: 'claude', keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake run beside a live turn' })
          yield* fs.writeFileString(files.gate, '')
          assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
          const record = yield* sessionKeeper(dirs.home)
          const first = (yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 20 })).find(
            run => !run.runId.startsWith('wake-'),
          )
          const firstDetail = yield* kernel.invoke(runsGet, { runId: first?.runId ?? '' })
          const after = Option.getOrElse(
            yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(Effect.map(spool => Option.map(spool, each => each.lines.length))),
            () => 0,
          )
          // The live turn starts and is held before its result.
          yield* fs.remove(files.gate)
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'second' }] })
          const runId = globalThis.crypto.randomUUID()
          const live = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
          yield* Effect.sync(() => ClaudeSessions.turnOf(runId)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: each => each !== undefined }),
            Effect.timeout('15 seconds'),
          )
          // A wake run for the session starts while the live turn is attached: it folds instead of attaching over it.
          const base = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(firstDetail.input)
          const wakeInput = Schema.decodeUnknownSync(ExternalTurnInput)({ ...base, wake: { keeperId: record.runId, after } })
          const wakeRun = yield* kernel.invoke(runsStart, {
            kind: 'agent.external.claude-code',
            runId: 'wake-while-live',
            input: wakeInput,
            threadId: thread.id,
          })
          assert.strictEqual(wakeRun.state, 'completed', wakeRun.reason ?? '')
          // The background task reports while the live turn is attached; its answer reaches the thread once.
          yield* fs.writeFileString(files.tasks, '')
          yield* fs.writeFileString(files.report, '')
          yield* messagesOf(thread.id).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('15 seconds'),
          )
          yield* fs.writeFileString(files.gate, '')
          const done = yield* Fiber.join(live).pipe(Effect.flatMap(run => kernel.invoke(runsGet, { runId: run.runId })))
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          const text = textOf(yield* messagesOf(thread.id))
          assert.strictEqual(text.split('echo: second').length - 1, 1)
          assert.strictEqual(text.split('noted the background result').length - 1, 1)
        }),
      )
    }),
  )
})

describe('a wake run across a server stop', () => {
  /** Starts a BACKGROUND task, lets it report through `task_notification`, and leaves its wake run waiting for the result. */
  const wakeWaitingAtStop = (options: { readonly dirs: Scratch; readonly claude: string; readonly fs: FileSystem.FileSystem; readonly tasks: string }) =>
    session(
      {
        ...options.dirs,
        mode: 'claude' as const,
        keepers: true,
        claudeBinary: options.claude,
        runtimeOptions: { claudeSessions: true },
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'wake across a stop' })
        assert.strictEqual((yield* turn(thread.id, 'start a BACKGROUND task')).state, 'completed')
        yield* options.fs.writeFileString(options.tasks, '')
        yield* Effect.repeat(
          Effect.gen(function* () {
            const runs = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId: thread.id, limit: 20 })

            return runs.find(run => run.runId.startsWith('wake-'))
          }),
          { schedule: Schedule.spaced('50 millis'), until: wake => wake !== undefined },
        ).pipe(Effect.timeout('15 seconds'))
        KeeperTurns.handOver()

        return thread.id
      }),
    )

  // Bug A (2026-12-15 01:43): the keeper outlived the server, yet the next server failed the wake run instead of
  // re-attaching to the live session from the wake's `after` line.
  live('the next server adopts a wake run running at the stop from its live keeper, answering once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_REPORT_GATE: files.report })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const threadId = yield* wakeWaitingAtStop({ dirs, claude, fs, tasks: files.tasks })
      // The CLI prints the late answer while no server listens; the live keeper holds it.
      yield* fs.writeFileString(files.report, '')
      const adopted = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* messagesOf(threadId).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
          const runs = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId, limit: 20 })
          const wake = runs.find(run => run.runId.startsWith('wake-'))
          const detail = yield* Effect.repeat(
            Effect.gen(function* () {
              const found = yield* kernel.invoke(runsGet, { runId: wake?.runId ?? '' }).pipe(Effect.option)

              return Option.getOrUndefined(found)
            }),
            { schedule: Schedule.spaced('50 millis'), until: run => run !== undefined && run.state !== 'running' },
          ).pipe(Effect.timeout('20 seconds'))

          return { detail, text: textOf(yield* messagesOf(threadId)) }
        }),
      )
      assert.strictEqual(adopted.detail?.state, 'completed', adopted.detail?.reason ?? '')
      assert.strictEqual(adopted.text.split('noted the background result').length - 1, 1, 'the late answer was posted once')
      assert.lengthOf(yield* spawnsOf(files.spawns), 1, 'the adopted wake read the session keeper, not a second claude')
    }),
  )

  // Bug A, keeper gone too: the wake settles quietly from its spool's unposted lines, never a scary failure.
  live('a wake run whose keeper is gone settles quietly and posts the spool answer once, not failed', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* reapedAtEnd(dirs.home)
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const path = yield* Path.Path
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, 'warm', { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_TASK_GATE: files.tasks, FAKE_WARM_REPORT_GATE: files.report })
      const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
      const threadId = yield* wakeWaitingAtStop({ dirs, claude, fs, tasks: files.tasks })
      const record = yield* sessionKeeper(dirs.home)
      // The CLI prints the late answer into the spool while no server reads; then keeper and CLI die (a reboot).
      yield* fs.writeFileString(files.report, '')
      yield* KeeperClient.readSpool({ home: dirs.home, runId: record.runId }).pipe(
        Effect.map(spool => Option.exists(spool, each => each.lines.some(line => line.text.includes('noted the background result')))),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }),
        Effect.timeout('15 seconds'),
      )
      yield* host.signalGroup({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
      yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
      yield* host.isAlive(record.pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
      const settled = yield* session(
        options,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* messagesOf(threadId).pipe(
            Effect.map(messages => textOf(messages)),
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => text.includes('noted the background result') }),
            Effect.timeout('20 seconds'),
          )
          const runs = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId, limit: 20 })
          const wake = runs.find(run => run.runId.startsWith('wake-'))
          const detail = yield* Effect.repeat(
            Effect.gen(function* () {
              const found = yield* kernel.invoke(runsGet, { runId: wake?.runId ?? '' }).pipe(Effect.option)

              return Option.getOrUndefined(found)
            }),
            { schedule: Schedule.spaced('50 millis'), until: run => run !== undefined && run.state !== 'running' },
          ).pipe(Effect.timeout('20 seconds'))

          return { detail, text: textOf(yield* messagesOf(threadId)) }
        }),
      )
      assert.strictEqual(settled.detail?.state, 'completed', settled.detail?.reason ?? '')
      assert.strictEqual(settled.text.split('noted the background result').length - 1, 1, 'the spool answer was posted once')
      assert.isFalse(yield* fs.exists(KeeperClient.spoolOf({ path, home: dirs.home, runId: record.runId })), 'the settled wake cleaned its keeper spool')
    }),
  )
})
