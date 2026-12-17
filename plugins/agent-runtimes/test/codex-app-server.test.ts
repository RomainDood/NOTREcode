import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentEvents, agentInterrupt, agentRun, agentSteer, isAgentProgress } from '@notrecode/agent-loop'
import { agentQueueList } from '@notrecode/agent-loop/queue'
import { messagesSend } from '@notrecode/threads/contracts'
import { questionsAnswer, questionsList } from '@notrecode/agent-loop/questions'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsApprove, runsGet, runsWatch } from '@notrecode/runs'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Schedule, Schema, type Scope, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import {
  builtinProtocols,
  codexAppServerProtocol,
  codexAppServerThread,
  interruptGraceMs,
  killAfterMs,
  type CodexAppServerOptions,
  type CodexAppServerSession,
  type PermissionRequest,
} from '../src/protocols.ts'
import type { CliQuestion, StartedCli } from '../src/process.ts'
import { messagesOf, gone, scratch, session, sessionMarkers, textOf, threadWith, threadWithScreenshot } from './harness.ts'

/**
 * The recorded shapes of `codex app-server` (`plugins/ai-accounts/src/drivers.ts:328`,
 * `plugins/agent-runtimes/README.md`). The fake server (`fixtures/codex-app-server/fake-app-server.mjs`)
 * answers them and reports what it received, so no real Codex process and no subscription is involved.
 */
const fixtureOf = (path: Path.Path) => path.fromFileUrl(new URL('./fixtures/codex-app-server/fake-app-server.mjs', import.meta.url))

/**
 * One app-server on a scratch workspace: the fixture as the CLI, one process for the whole session, still alive when
 * the test's scope closes so a second turn reuses it.
 */
const serverOf = (
  options: {
    readonly mode?: ReadonlyArray<string>
    readonly threadId?: string | null
    readonly fullAccess?: boolean
    readonly permissions?: CodexAppServerOptions['permissions']
    readonly question?: CodexAppServerOptions['question']
    readonly register?: CodexAppServerOptions['register']
    readonly environment?: CodexAppServerOptions['environment']
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codex-app-server-' })
    return yield* codexAppServerThread({
      spawner,
      binary: process.execPath,
      extraArgs: [yield* fixtureOf(path), ...(options.mode ?? [])],
      cwd,
      threadId: options.threadId ?? null,
      fullAccess: options.fullAccess ?? false,
      permissions: options.permissions,
      question: options.question,
      register: options.register,
      environment: options.environment ?? {},
    })
  })

const eventsOfTurn = (session: CodexAppServerSession, prompt: string) => Stream.runCollect(session.turn(prompt))

const textsOf = (events: ReadonlyArray<ExternalEvent>) => events.flatMap(event => (event._tag === 'Text' ? [event.text] : []))

const tagsOf = (events: ReadonlyArray<ExternalEvent>) => events.map(event => event._tag)

/**
 * A case that spawns the fake app-server: a real process per session, so it gets the budget of a boot plus one
 * process, not the unit default (harness `spawns`).
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 20_000)

const pidOf = (text: string) => {
  const match = /pid:(\d+)/.exec(text)
  assert.isNotNull(match, `expected ${text} to carry the server pid`)
  return match === null ? '' : match[1]
}

describe('codex app-server: one process per thread', () => {
  live('runs two turns on the one process and the one thread the first turn started', () =>
    Effect.gen(function* () {
      const session = yield* serverOf()
      const first = yield* eventsOfTurn(session, 'first')
      const second = yield* eventsOfTurn(session, 'second')
      // Each answer carries what the server received: one `thread/start`, a growing turn count, one pid.
      assert.match(textsOf(first).join('\n'), /prompt:first thread:thr_1 threads:1 resumes:0 turn:1/)
      assert.match(textsOf(second).join('\n'), /prompt:second thread:thr_1 threads:1 resumes:0 turn:2/)
      const [firstText = ''] = textsOf(first)
      const [secondText = ''] = textsOf(second)
      assert.strictEqual(pidOf(secondText), pidOf(firstText), 'the second turn must reuse the process the first started')
      assert.deepStrictEqual(tagsOf(first), ['Session', 'Text', 'ToolCall', 'ToolResult', 'Usage'])
      assert.deepStrictEqual(first[0], { _tag: 'Session', sessionId: 'thr_1' })
      assert.deepStrictEqual(first[4], {
        _tag: 'Usage',
        provider: 'codex',
        model: null,
        inputTokens: 120,
        outputTokens: 30,
        cachedTokens: 20,
        costMicros: 0,
      })
      assert.strictEqual(session.threadId, 'thr_1')
    }),
  )

  live('never posts a spawned agent’s thread as the turn’s own rows, nor ends the turn on its completion', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ mode: ['--fake-child-thread'] })
      const events = yield* eventsOfTurn(session, 'spawn')
      assert.deepStrictEqual(tagsOf(events), ['Session', 'Text', 'ToolCall', 'ToolResult', 'Usage'])
      assert.deepStrictEqual(
        events.filter(event => event._tag === 'Session'),
        [{ _tag: 'Session', sessionId: 'thr_1' }],
      )
      assert.notInclude(textsOf(events), 'child')
      assert.match(textsOf(events).join('\n'), /prompt:spawn thread:thr_1/)
    }),
  )

  live('replays a real Astra spawn without posting the child command or answer as the parent’s', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ mode: ['--fake-spawn'] })
      const events = yield* eventsOfTurn(session, 'spawn')
      assert.deepStrictEqual(
        events.filter(event => event._tag === 'Session'),
        [{ _tag: 'Session', sessionId: 'thr_1' }],
      )
      assert.deepStrictEqual(textsOf(events), ['child'])
      assert.deepStrictEqual(
        events.filter(event => event._tag === 'ToolCall').map(call => call.tool),
        ['spawnAgent', 'wait'],
      )
      const steps = events.filter(event => event._tag === 'Subagent')
      assert.isTrue(steps.every(step => step.parent === 'id1'))
      assert.deepStrictEqual(
        steps.map(step => step.activity),
        [
          { _tag: 'Started', background: false, name: 'child', task: null, model: 'gpt-6.3-astra' },
          { _tag: 'ToolCall', callId: 'id4', tool: 'shell', input: { command: "/bin/bash -c 'echo child'" } },
          { _tag: 'ToolResult', callId: 'id4', output: { output: 'child\n', exitCode: 0, status: 'completed' }, isError: false },
          { _tag: 'Text', text: 'child' },
          { _tag: 'Ended', state: 'finished', text: 'child' },
        ],
      )
    }),
  )

  live('pairs a collab spawn with its wait verdict and nests activity on the receiver thread', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ mode: ['--fake-collab'] })
      const events = yield* eventsOfTurn(session, 'spawn')
      const steps = events.filter(event => event._tag === 'Subagent')
      assert.deepStrictEqual(steps[0], {
        _tag: 'Subagent',
        parent: 'spawn',
        activity: { _tag: 'Started', background: false, name: 'Check', task: 'Check\nfiles', model: 'astra' },
      })
      assert.deepInclude(steps, { _tag: 'Subagent', parent: 'inner', activity: { _tag: 'Ended', state: 'cancelled', text: null } })
      assert.deepInclude(steps, { _tag: 'Subagent', parent: 'spawn', activity: { _tag: 'Ended', state: 'failed', text: 'boom' } })
      assert.isTrue(steps.some(step => step.parent === 'spawn' && step.activity._tag === 'ToolCall' && step.activity.callId === 'inner'))
    }),
  )

  live('resumes the stored thread id instead of starting a thread', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ threadId: 'thr_stored' })
      const events = yield* eventsOfTurn(session, 'again')
      assert.deepStrictEqual(events[0], { _tag: 'Session', sessionId: 'thr_stored' })
      assert.match(textsOf(events).join('\n'), /thread:thr_stored threads:0 resumes:1 turn:1/)
      assert.strictEqual(session.threadId, 'thr_stored')
    }),
  )

  live('opens the thread read-only under an approval policy that never asks', () =>
    Effect.gen(function* () {
      const session = yield* serverOf()
      const started = yield* eventsOfTurn(session, 'first')
      // The server reports the policy it was opened with: under Codex's own default the first command asks.
      // Read-only, because this transport answers an approval ask with a decline: a thread it cannot park a write on is
      // opened where the write is denied instead.
      assert.match(textsOf(started).join('\n'), /approval:never sandbox:read-only/)
      const resumed = yield* Effect.scoped(
        Effect.gen(function* () {
          const again = yield* serverOf({ threadId: 'thr_stored' })
          return yield* eventsOfTurn(again, 'again')
        }),
      )
      // A resumed thread carries the same policy: the server would ask on this process too.
      assert.match(textsOf(resumed).join('\n'), /approval:never sandbox:read-only/)
    }),
  )

  live('opens a full-access thread unsandboxed, on start and on resume', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ fullAccess: true })
      assert.match(textsOf(yield* eventsOfTurn(session, 'first')).join('\n'), /approval:never sandbox:danger-full-access/)
      const resumed = yield* Effect.scoped(
        Effect.gen(function* () {
          const again = yield* serverOf({ threadId: 'thr_stored', fullAccess: true })
          return yield* eventsOfTurn(again, 'again')
        }),
      )
      // The explicit opt-out is unchanged: a thread whose mode lets every tool run unasked is not sandboxed at all.
      assert.match(textsOf(resumed).join('\n'), /approval:never sandbox:danger-full-access/)
    }),
  )

  live('answers the approval request the server sends, so the turn settles', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ mode: ['--fake-approval'] })
      const events = yield* eventsOfTurn(session, 'listed')
      // The server only finishes the turn once it has the client's decision, and the decision is a decline. The asked
      // command's row goes out before the ask, once: its completion adds only the result.
      assert.deepStrictEqual(tagsOf(events), ['Session', 'ToolCall', 'Text', 'ToolResult', 'Usage'])
      assert.deepStrictEqual(events[1], { _tag: 'ToolCall', callId: 'item_1_2', tool: 'shell', input: { command: 'ls' } })
      assert.match(textsOf(events).join('\n'), /decision:decline/)
    }),
  )

  live('asks notrecode for each call the server asks about, under the policy that asks, and answers with the decision', () =>
    Effect.gen(function* () {
      const asked: Array<PermissionRequest> = []
      const session = yield* serverOf({
        mode: ['--fake-approval'],
        permissions: { edits: false, ask: request => Effect.sync(() => asked.push(request)).pipe(Effect.as(true)) },
      })
      const text = textsOf(yield* eventsOfTurn(session, 'listed')).join('\n')
      // `ask`: Codex asks before any command it does not trust, in a sandbox that writes nothing unasked (t3code's
      // approval-required mode).
      assert.match(text, /approval:untrusted sandbox:read-only/)
      assert.match(text, /decision:accept/)
      assert.deepStrictEqual(asked, [
        { callId: 'item_1_2', tool: 'shell', input: { command: 'ls', cwd: '/work', reason: 'fake codex app-server: run ls in the workspace' } },
      ])
    }),
  )

  live('shows the command it asks about before the ask, so the card has a call to show', () =>
    Effect.gen(function* () {
      const seen: Array<ExternalEvent> = []
      const asking = yield* Deferred.make<ReadonlyArray<ExternalEvent>>()
      const session = yield* serverOf({
        mode: ['--fake-approval'],
        permissions: { edits: false, ask: () => Effect.andThen(Deferred.await(asking), Effect.succeed(true)) },
      })
      const turn = yield* session.turn('listed').pipe(
        Stream.tap(event =>
          Effect.andThen(
            Effect.sync(() => seen.push(event)),
            event._tag === 'ToolCall' ? Effect.suspend(() => Deferred.succeed(asking, [...seen])) : Effect.void,
          ),
        ),
        Stream.runDrain,
        Effect.forkChild,
      )
      // The ask answers only once the row is out: a row that came with the completion would hang this turn.
      const before = yield* Deferred.await(asking)
      yield* Fiber.join(turn)
      assert.deepStrictEqual(tagsOf(before), ['Session', 'ToolCall'])
    }),
  )

  live('asks about a patch with the diff its item/started announced, and posts its row once', () =>
    Effect.gen(function* () {
      const asked: Array<PermissionRequest> = []
      const session = yield* serverOf({
        mode: ['--fake-patch-approval'],
        permissions: { edits: false, ask: request => Effect.sync(() => asked.push(request)).pipe(Effect.as(true)) },
      })
      const events = yield* eventsOfTurn(session, 'add sub')
      const changes = [{ path: 'math.js', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1,2 @@\n+export const sub = (a, b) => a - b;\n' }]
      // The card reads the file and its diff; Codex's own `changes` ride along.
      const input = { path: 'math.js', diff: 'math.js\n@@ -1 +1,2 @@\n+export const sub = (a, b) => a - b;\n', changes }
      assert.deepStrictEqual(asked, [{ callId: 'item_1_patch', tool: 'file_change', input: { startedAtMs: 0, reason: null, ...input } }])
      const calls = events.filter(event => event._tag === 'ToolCall' && event.callId === 'item_1_patch')
      assert.deepStrictEqual(calls, [{ _tag: 'ToolCall', callId: 'item_1_patch', tool: 'file_change', input }])
      assert.isTrue(events.some(event => event._tag === 'ToolResult' && event.callId === 'item_1_patch' && !event.isError))
    }),
  )

  /** Starts the long command's turn and waits until its row is out, then hands back the stop the runtime registered. */
  const longTurn = (mode: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const registered = yield* Deferred.make<StartedCli>()
      const session = yield* serverOf({ mode: ['--fake-long-command', ...mode], register: started => Deferred.doneUnsafe(registered, Effect.succeed(started)) })
      const ran = yield* Deferred.make<void>()
      const turn = yield* session.turn('sleep').pipe(
        // The fake says so right before it starts the command, which then runs until it is stopped.
        Stream.tap(event => (event._tag === 'Text' ? Deferred.succeed(ran, undefined) : Effect.void)),
        Stream.runCollect,
        Effect.exit,
        Effect.forkChild,
      )
      yield* Deferred.await(ran)

      return { stop: (yield* Deferred.await(registered)).kill, turn }
    })

  live('a stop interrupts the turn on the server, which ends the running command, though the server ignores SIGTERM', () =>
    Effect.gen(function* () {
      const { stop, turn } = yield* longTurn(['--fake-ignore-term'])
      // codex-cli drains a running command on SIGTERM: a stop that only signals waits for the command (86 s in QA).
      yield* stop.pipe(Effect.timeoutOrElse({ duration: '8 seconds', orElse: () => Effect.die('the stop waited on a server that ignores SIGTERM') }))
      const exit = yield* Fiber.join(turn)
      assert.isTrue(exit._tag === 'Success', 'the interrupted turn ends as the server reported it')
      const events = exit._tag === 'Success' ? exit.value : []
      assert.isTrue(
        events.some(event => event._tag === 'ToolResult' && JSON.stringify(event.output).includes('"status":"interrupted"')),
        'the server got turn/interrupt and ended the command',
      )
    }),
  )

  live('a stop kills a server that ignores both turn/interrupt and SIGTERM', () =>
    Effect.gen(function* () {
      const { stop, turn } = yield* longTurn(['--fake-ignore-term', '--fake-ignore-interrupt'])
      yield* stop.pipe(Effect.timeoutOrElse({ duration: '8 seconds', orElse: () => Effect.die('the stop never forced the server down') }))
      // The server died under the turn: it fails as stopped before it completed, which the runtime reads as the stop.
      const exit = yield* Fiber.join(turn)
      assert.strictEqual(exit._tag, 'Failure', 'the turn ends with the server it ran on')
    }),
  )

  live('lets file edits run unasked in auto-edit, and declines what the person refused', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ mode: ['--fake-approval'], permissions: { edits: true, ask: () => Effect.succeed(false) } })
      const text = textsOf(yield* eventsOfTurn(session, 'listed')).join('\n')
      assert.match(text, /approval:on-request sandbox:workspace-write/)
      assert.match(text, /decision:decline/)
    }),
  )

  live('grants a sandbox escalation in the shape Codex reads, and grants nothing when the person refuses', () =>
    Effect.gen(function* () {
      const asked: Array<PermissionRequest> = []
      const granted = yield* serverOf({
        mode: ['--fake-permissions'],
        permissions: { edits: false, ask: request => Effect.sync(() => asked.push(request)).pipe(Effect.as(true)) },
      })
      // codex-cli 0.174 `PermissionsRequestApprovalResponse`: the permissions granted and their scope, not `{ decision }`.
      assert.include(
        textsOf(yield* eventsOfTurn(granted, 'escalate')).join('\n'),
        'decision:{"permissions":{"fileSystem":{"write":["/work/out"]}},"scope":"turn"}',
      )
      assert.strictEqual(asked[0]?.tool, 'permissions')
      assert.deepInclude(asked[0]?.input ?? {}, { reason: 'write outside the sandbox' })
      const refused = yield* Effect.scoped(
        Effect.flatMap(serverOf({ mode: ['--fake-permissions'], permissions: { edits: false, ask: () => Effect.succeed(false) } }), session =>
          eventsOfTurn(session, 'escalate'),
        ),
      )
      assert.include(textsOf(refused).join('\n'), 'decision:{"permissions":{},"scope":"turn"}')
    }),
  )

  live('asks request_user_input as a question per prompt, never a secret one, and answers by question id', () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<CliQuestion>> = []
      const session = yield* serverOf({
        mode: ['--fake-user-input'],
        question: questions => Effect.sync(() => asked.push(questions)).pipe(Effect.as(questions.map(() => ({ selected: ['both'], custom: null })))),
      })
      assert.include(textsOf(yield* eventsOfTurn(session, 'style')).join('\n'), 'decision:{"answers":{"q1":{"answers":["both"]}}}')
      assert.deepStrictEqual(asked, [
        [
          {
            question: 'Style: Trim both ends?',
            options: [
              { label: 'both', description: 'trim()' },
              { label: 'start', description: 'trimStart()' },
            ],
            allowCustom: false,
          },
        ],
      ])
      // Nobody to ask: an empty answer, so the turn goes on instead of waiting.
      const unanswered = yield* Effect.scoped(Effect.flatMap(serverOf({ mode: ['--fake-user-input'] }), again => eventsOfTurn(again, 'style')))
      assert.include(textsOf(unanswered).join('\n'), 'decision:{"answers":{}}')
    }),
  )

  live('asks a whole request_user_input batch in one question call and answers every id from it', () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<CliQuestion>> = []
      const session = yield* serverOf({
        mode: ['--fake-user-input-many'],
        question: questions =>
          Effect.sync(() => asked.push(questions)).pipe(
            Effect.as(questions.map((_question, index) => (index === 0 ? { selected: ['both'], custom: null } : { selected: [], custom: 'bare' }))),
          ),
      })
      assert.include(textsOf(yield* eventsOfTurn(session, 'style')).join('\n'), 'decision:{"answers":{"q1":{"answers":["both"]},"q2":{"answers":["bare"]}}}')
      assert.strictEqual(asked.length, 1, 'one question call carries the whole batch')
      assert.deepStrictEqual(
        asked[0]?.map(question => [question.question, question.allowCustom]),
        [
          ['Style: Trim both ends?', false],
          ['Name: What name?', true],
        ],
      )
    }),
  )

  live('fills an MCP server’s one-field form from a question, typed as the field asks', () =>
    Effect.gen(function* () {
      const asked: Array<CliQuestion> = []
      const session = yield* serverOf({
        mode: ['--fake-elicitation'],
        question: questions => Effect.sync(() => asked.push(...questions)).pipe(Effect.as(questions.map(() => ({ selected: [], custom: '42' })))),
      })
      assert.include(textsOf(yield* eventsOfTurn(session, 'issue')).join('\n'), 'decision:{"action":"accept","content":{"issue":42}}')
      assert.deepStrictEqual(asked, [{ question: 'tracker asks: Which issue?', options: [], allowCustom: true }])
      const unanswered = yield* Effect.scoped(Effect.flatMap(serverOf({ mode: ['--fake-elicitation'] }), again => eventsOfTurn(again, 'issue')))
      assert.include(textsOf(unanswered).join('\n'), 'decision:{"action":"cancel","content":null}')
    }),
  )

  live('answers a request it does not know with a JSON-RPC error, so the turn never waits on it', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ mode: ['--fake-unknown-request'] })
      assert.include(
        textsOf(yield* eventsOfTurn(session, 'call')).join('\n'),
        'decision:{"error":{"code":-32601,"message":"notrecode cannot answer item/tool/call"}}',
      )
    }),
  )

  live('fails a turn the server died under, with the restart hint', () =>
    Effect.gen(function* () {
      const session = yield* serverOf({ mode: ['--fake-crash'] })
      const failure = yield* Effect.flip(Stream.runCollect(session.turn('first')))
      assert.strictEqual(failure._tag, 'ExternalAgentFailure')
      assert.match(failure.message, /codex app-server stopped before it completed the turn/)
      // The recovery path names the run and the server, never a dead end.
      assert.match(failure.hint, /agent\.run/)
      assert.match(failure.hint, /app-server/)
    }),
  )

  live('names the directories at the SQLite -shm/-wal paths when the server cannot open its state, not a sign-in', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codex-home-' })
      const failure = yield* Effect.flip(serverOf({ mode: ['--fake-state-db'], environment: { CODEX_HOME: home } }))
      if (failure._tag !== 'ExternalAgentFailure') return assert.fail(`expected ExternalAgentFailure, got ${failure._tag}`)
      assert.match(failure.message, /stopped before it answered initialize/)
      assert.include(failure.hint, `ls -ld ${home}/*.sqlite*`)
      assert.match(failure.hint, /-shm/)
      assert.notMatch(failure.hint, /codex login status/)
    }),
  )
})

describe('codex app-server protocol', () => {
  const eventsOf = (line: typeof Schema.Json.Type) => {
    const parsed = codexAppServerProtocol.parseLine(JSON.stringify(line))
    assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
    return Option.isSome(parsed) ? parsed.value : []
  }

  it('maps the turn notifications to the runtime events', () => {
    assert.deepStrictEqual(
      eventsOf({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 't', item: { id: 'i1', type: 'agentMessage', text: 'done' } } }),
      [{ _tag: 'Text', text: 'done' }],
    )
    assert.deepStrictEqual(
      eventsOf({
        method: 'item/completed',
        params: { threadId: 'thr_1', turnId: 't', item: { id: 'i2', type: 'reasoning', summary: ['weighing'], content: [] } },
      }),
      [{ _tag: 'Reasoning', text: 'weighing' }],
    )
    assert.deepStrictEqual(
      eventsOf({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 't',
          item: { id: 'i3', type: 'commandExecution', command: 'ls', aggregatedOutput: 'README.md', exitCode: 1, status: 'failed' },
        },
      }),
      [
        { _tag: 'ToolCall', callId: 'i3', tool: 'shell', input: { command: 'ls' } },
        { _tag: 'ToolResult', callId: 'i3', output: { output: 'README.md', exitCode: 1, status: 'failed' }, isError: true },
      ],
    )
    assert.deepStrictEqual(
      eventsOf({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 't',
          item: { id: 'i4', type: 'mcpToolCall', server: 'github', tool: 'search', arguments: { q: 'x' }, status: 'completed' },
        },
      }),
      [
        { _tag: 'ToolCall', callId: 'i4', tool: 'github/search', input: { q: 'x' } },
        { _tag: 'ToolResult', callId: 'i4', output: { result: null, error: null, status: 'completed' }, isError: false },
      ],
    )
    assert.deepInclude(
      eventsOf({
        method: 'item/completed',
        params: {
          threadId: 'thr_1',
          turnId: 't',
          item: { id: 'i5', type: 'mcpToolCall', server: 'notrecode', tool: 'tools.search', result: { content: [] }, error: null, status: 'completed' },
        },
      })[1] ?? {},
      { _tag: 'ToolResult', isError: false },
      'an explicit `error: null` is a success',
    )
  })

  it('reads the thread it started, the usage a turn spent and the error it reported', () => {
    assert.deepStrictEqual(eventsOf({ method: 'thread/started', params: { threadId: 'thr_1' } }), [{ _tag: 'Session', sessionId: 'thr_1' }])
    // Recorded from codex-cli 0.174 (2026-12-07), two turns on one thread: `turn/completed` carries no usage; each model
    // response reports `thread/tokenUsage/updated`, whose `total` is the whole thread's and `last` that response's own.
    const updated = (total: number, last: number, cached: number, output: number) => ({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr_1',
        turnId: 't',
        tokenUsage: {
          total: { totalTokens: total, inputTokens: total, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
          last: {
            totalTokens: last + output,
            inputTokens: last,
            cachedInputTokens: cached,
            cacheWriteInputTokens: 0,
            outputTokens: output,
            reasoningOutputTokens: 0,
          },
        },
      },
    })
    assert.deepStrictEqual(eventsOf(updated(31_035, 31_035, 6_912, 106)), [
      { _tag: 'Usage', provider: 'codex', model: null, inputTokens: 31_035, outputTokens: 106, cachedTokens: 6_912, costMicros: 0 },
    ])
    // The second turn spends its own response, not the thread's 63 268 so far.
    assert.deepStrictEqual(eventsOf(updated(63_268, 32_233, 30_848, 48)), [
      { _tag: 'Usage', provider: 'codex', model: null, inputTokens: 32_233, outputTokens: 48, cachedTokens: 30_848, costMicros: 0 },
    ])
    assert.deepStrictEqual(eventsOf({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 't', status: 'completed' } } }), [])
    assert.deepStrictEqual(eventsOf({ method: 'error', params: { threadId: 'thr_1', error: { message: 'sandbox refused the command' } } }), [
      { _tag: 'Failure', message: 'sandbox refused the command' },
    ])
    const [refused] = eventsOf({ method: 'error', params: { threadId: 'thr_1', error: { message: 'model_not_in_accessible_catalog' } } }) ?? []
    assert.match(refused?._tag === 'Failure' ? refused.message : '', /codex --version.*update Codex/)
  })

  it('leaves a reply, an unknown method and a plain line unhandled', () => {
    assert.isTrue(Option.isNone(codexAppServerProtocol.parseLine(JSON.stringify({ id: 1, result: { userAgent: 'codex' } }))))
    assert.isTrue(Option.isNone(codexAppServerProtocol.parseLine(JSON.stringify({ method: 'item/started', params: {} }))))
    assert.isTrue(Option.isNone(codexAppServerProtocol.parseLine('Warning: something')))
    assert.isTrue(Option.isNone(codexAppServerProtocol.parseLine('')))
  })

  it('is one of the protocols a boot resolves, so a profile can name it', () => {
    // `protocols.ts` promises a profile selects it by naming `codex-app-server`: the registry reads this list.
    assert.include(
      builtinProtocols.map(protocol => protocol.id),
      'codex-app-server',
    )
  })

  it('names the server it launches', () => {
    assert.strictEqual(codexAppServerProtocol.id, 'codex-app-server')
    assert.strictEqual(codexAppServerProtocol.binary, 'codex')
    assert.deepStrictEqual(codexAppServerProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), ['app-server'])
  })
})

describe('codex app-server: a runtime that names the protocol', () => {
  live('a turn reaches the server as turn/start and its answer lands in the thread', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            providers: [
              {
                definition: {
                  id: 'codex-app',
                  description: 'Codex through its app-server.',
                  protocol: 'codex-app-server',
                  binary: process.execPath,
                  args: [fixture],
                },
                protocols: [],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('hello app-server')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex-app', wait: true })
            assert.strictEqual(started.state, 'completed')
            const messages = yield* messagesOf(threadId)
            // The fake answers with what it received: the prompt on a `turn/start`, on the thread `thread/start` opened.
            assert.match(textOf(messages), /prompt:[^]*hello app-server[^]*thread:thr_1 threads:1 resumes:0 turn:1/)
            assert.deepStrictEqual(sessionMarkers(messages), ['thr_1'])
          }),
        )
      }),
    ),
  )

  live('the built-in codex runtime parks the call Codex asks about in ask mode, instead of a read-only exec that cannot ask', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            plugins: [approvalsPlugin({ defaultMode: 'ask' })],
            providers: [
              {
                // The `codex` protocol every installation's codex runtime names (`codex exec`), not the opt-in app-server one.
                definition: { id: 'codex', description: 'Codex.', protocol: 'codex', binary: process.execPath, args: [fixture, '--fake-approval'] },
                protocols: [],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('make greet() trim its input')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', reasoningEffort: 'high' })
            // The first state the run settles in or parks on: quality session 2026-12-09 #2 saw `completed`, with the
            // CLI's own "I need approval" text and nothing `runs approve` could answer.
            const [first] = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.map(entry => (entry.event._tag === 'Lifecycle' ? entry.event.state : null)),
              Stream.filter(state => state === 'waitingApproval' || state === 'completed' || state === 'failed' || state === 'cancelled'),
              Stream.take(1),
              Stream.runCollect,
            )
            assert.strictEqual(first, 'waitingApproval')
            const parked = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(parked.pendingApproval?.request?.tool, 'shell')
            yield* kernel.invoke(runsApprove, { runId: started.runId })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.take(1),
              Stream.runDrain,
            )
            const text = textOf(yield* messagesOf(threadId))
            assert.match(text, /approval:untrusted sandbox:read-only[^]*decision:accept/)
            // The turn's effort still reaches the CLI, as `codex exec` took it.
            assert.match(text, /config:model_reasoning_effort="high"/)
          }),
        )
      }),
    ),
  )

  live('a codex turn with a pasted picture in ask mode hands the file to the app-server, not to a read-only exec', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            plugins: [approvalsPlugin({ defaultMode: 'ask' })],
            providers: [{ definition: { id: 'codex', description: 'Codex.', protocol: 'codex', binary: process.execPath, args: [fixture] }, protocols: [] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWithScreenshot
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
            assert.strictEqual(run.state, 'completed')
            // One `localImage` part, whose file existed in the workspace while the server read it.
            assert.match(textOf(yield* messagesOf(threadId)), /images:1\/1 prompt:[^]*approval:untrusted sandbox:read-only/)
          }),
        )
      }),
    ),
  )

  const questionSession = (use: Effect.Effect<void, unknown, Kernel | NodeServices.NodeServices>, flag = '--fake-user-input') =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            plugins: [approvalsPlugin({ defaultMode: 'ask' })],
            providers: [
              {
                definition: { id: 'codex', description: 'Codex.', protocol: 'codex', binary: process.execPath, args: [fixture, flag] },
                protocols: [],
              },
            ],
          },
          use,
        )
      }),
    )

  /** The run's states as its journal records them, from its start: each lifecycle step once. */
  const statesUntil = (runId: string, last: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      return yield* kernel.stream(runsWatch, { runId }).pipe(
        Stream.map(entry => (entry.event._tag === 'Lifecycle' ? entry.event.state : null)),
        Stream.filter(state => state !== null),
        Stream.takeUntil(state => state === last),
        Stream.runCollect,
      )
    })

  live('a question Codex asks mid-turn parks the run on its card until the person answers it, then runs on', () =>
    questionSession(
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threadId = yield* threadWith('tidy greet()')
        const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex' })
        yield* statesUntil(started.runId, 'waitingApproval')
        // The same "needs you" state an approval gives, and the card names the question.
        const parked = yield* kernel.invoke(runsGet, { runId: started.runId })
        assert.strictEqual(parked.state, 'waitingApproval')
        assert.strictEqual(parked.pendingApproval?.request?.tool, 'question')
        // Parked means asked: the card reads the question once, so it must already be there (no retry).
        const [open] = yield* kernel.invoke(questionsList, { threadId })
        assert.strictEqual(open?.question, 'codex asks: Style: Trim both ends?')
        yield* kernel.invoke(questionsAnswer, { id: open?.id ?? '', selected: ['start'] })
        assert.deepStrictEqual(yield* statesUntil(started.runId, 'completed'), ['queued', 'running', 'waitingApproval', 'running', 'completed'])
        assert.include(textOf(yield* messagesOf(threadId)), 'decision:{"answers":{"q1":{"answers":["start"]}}}')
      }),
    ),
  )

  live('a batched request_user_input parks once, stores one batch, and answers every id when the person replies', () =>
    questionSession(
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threadId = yield* threadWith('tidy greet()')
        const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex' })
        yield* statesUntil(started.runId, 'waitingApproval')
        const open = (yield* kernel.invoke(questionsList, { threadId })).toSorted((left, right) => (left.batch?.index ?? 0) - (right.batch?.index ?? 0))
        assert.strictEqual(open.length, 2, 'one form of two questions, one run wait')
        assert.strictEqual(open[0]?.batch?.id, open[1]?.batch?.id)
        assert.strictEqual(open[0]?.batch?.total, 2)
        yield* kernel.invoke(questionsAnswer, { id: open[0]?.id ?? '', selected: ['start'] })
        yield* kernel.invoke(questionsAnswer, { id: open[1]?.id ?? '', custom: 'Ada' })
        assert.deepStrictEqual(yield* statesUntil(started.runId, 'completed'), ['queued', 'running', 'waitingApproval', 'running', 'completed'])
        assert.include(textOf(yield* messagesOf(threadId)), 'decision:{"answers":{"q1":{"answers":["start"]},"q2":{"answers":["Ada"]}}}')
      }),
      '--fake-user-input-many',
    ),
  )

  live('deciding the question’s card instead withdraws the question and the CLI gets no answer', () =>
    questionSession(
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threadId = yield* threadWith('tidy greet()')
        const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex' })
        yield* statesUntil(started.runId, 'waitingApproval')
        yield* kernel.invoke(questionsList, { threadId }).pipe(Effect.repeat({ until: questions => questions.length > 0 }))
        yield* kernel.invoke(runsApprove, { runId: started.runId })
        yield* statesUntil(started.runId, 'completed')
        assert.include(textOf(yield* messagesOf(threadId)), 'decision:{"answers":{"q1":{"answers":[]}}}')
        const [asked] = yield* kernel.invoke(questionsList, { threadId, status: 'all' })
        assert.strictEqual(asked?.status, 'withdrawn')
      }),
    ),
  )

  live('a call the server asks about waits on the run’s approval card, and the approval reaches the same process', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            plugins: [approvalsPlugin({ defaultMode: 'ask' })],
            providers: [
              {
                definition: {
                  id: 'codex-app',
                  description: 'Codex through its app-server.',
                  protocol: 'codex-app-server',
                  binary: process.execPath,
                  args: [fixture, '--fake-approval'],
                },
                protocols: [],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('list the files')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex-app' })
            // The run's journal says when it asks: no sleep, no poll of our own.
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
              Stream.take(1),
              Stream.runDrain,
            )
            const parked = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(parked.pendingApproval?.request?.tool, 'shell')
            assert.strictEqual(parked.pendingApproval?.request?.agent, 'codex-app')
            // Every terminal prints this sentence as its prompt: it names the command and where it runs.
            assert.strictEqual(parked.pendingApproval?.reason, 'codex-app wants to run shell — $ ls · in /work')
            yield* kernel.invoke(runsApprove, { runId: started.runId })
            const settled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.take(1),
              Stream.runCollect,
            )
            assert.lengthOf(settled, 1)
            // The fake server finishes the turn with the decision it was handed, on the process that asked.
            assert.match(textOf(yield* messagesOf(threadId)), /approval:untrusted sandbox:read-only[^]*decision:accept/)
          }),
        )
      }),
    ),
  )

  live('a shell ask carries its command line, a file_change its patch', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        /** One turn on its own session and thread: the run's card, as a terminal or the web reads it. */
        const parkedAsk = (mode: string, agent: string) =>
          session(
            {
              ...dirs,
              mode: 'protocols',
              plugins: [approvalsPlugin({ defaultMode: 'ask' })],
              providers: [
                {
                  definition: {
                    id: agent,
                    description: 'Codex through its app-server.',
                    protocol: 'codex-app-server',
                    binary: process.execPath,
                    args: [fixture, mode],
                  },
                  protocols: [],
                },
              ],
            },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('list the files')
              const started = yield* kernel.invoke(agentRun, { threadId, agent })
              yield* statesUntil(started.runId, 'waitingApproval')

              return (yield* kernel.invoke(runsGet, { runId: started.runId })).pendingApproval
            }),
          )
        // The ask's own sentence is all a terminal can print and what the card leads with: the command line, not “shell”.
        const shell = yield* parkedAsk('--fake-approval', 'codex-app')
        assert.strictEqual(shell?.request?.tool, 'shell')
        assert.strictEqual(shell?.reason, 'codex-app wants to run shell — $ ls · in /work')
        // A patch ask has no command: it names the file and the lines it changes, and its row carries the diff itself.
        const patch = yield* parkedAsk('--fake-patch-approval', 'codex-patch')
        assert.strictEqual(patch?.request?.tool, 'file_change')
        assert.strictEqual(patch?.reason, 'codex-patch wants to run file_change — edit math.js (+1/-0)')
      }),
    ),
  )

  live('the card names the asked call, and Allow for this thread lets the next ask of that tool run unasked', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            plugins: [approvalsPlugin({ defaultMode: 'ask' })],
            providers: [
              {
                definition: {
                  id: 'codex-app',
                  description: 'Codex through its app-server.',
                  protocol: 'codex-app-server',
                  binary: process.execPath,
                  args: [fixture, '--fake-approval'],
                },
                protocols: [],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('list the files')
            // The card binds to the call's row (`ApprovalNeeded` with its id): that row carries the command.
            const needed = yield* Effect.forkChild(
              kernel.stream(agentEvents, { threadId }).pipe(
                Stream.filter(isAgentProgress),
                Stream.map(delivery => delivery.event),
                Stream.filter(event => event._tag === 'ToolCalled' || event._tag === 'ApprovalNeeded'),
                Stream.take(2),
                Stream.runCollect,
              ),
              { startImmediately: true },
            )
            const first = yield* kernel.invoke(agentRun, { threadId, agent: 'codex-app' })
            yield* statesUntil(first.runId, 'waitingApproval')
            const [called, asked] = yield* Fiber.join(needed)
            assert.deepInclude(called ?? {}, { _tag: 'ToolCalled', callId: 'item_1_2', operationId: 'shell', input: { command: 'ls' } })
            assert.deepInclude(asked ?? {}, { _tag: 'ApprovalNeeded', callId: 'item_1_2' })
            const parked = yield* kernel.invoke(runsGet, { runId: first.runId })
            yield* kernel.invoke(runsApprove, { runId: first.runId, approval: parked.pendingApproval?.key ?? '', remember: 'thread' })
            yield* statesUntil(first.runId, 'completed')
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'list them again' }] })
            const second = yield* kernel.invoke(agentRun, { threadId, agent: 'codex-app' })
            // Codex asks again (its own policy did not change); the thread's allowance answers without a card.
            assert.deepStrictEqual(yield* statesUntil(second.runId, 'completed'), ['queued', 'running', 'completed'])
            assert.match(textOf(yield* messagesOf(threadId)), /resumes:1 turn:1 approval:untrusted[^]*decision:accept/)
          }),
        )
      }),
    ),
  )

  live('Stop during a running command ends the run cancelled at once, though Codex drains on SIGTERM', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            providers: [
              {
                definition: {
                  id: 'codex-app',
                  description: 'Codex through its app-server.',
                  protocol: 'codex-app-server',
                  binary: process.execPath,
                  args: [fixture, '--fake-long-command', '--fake-ignore-term'],
                },
                protocols: [],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('sleep 90')
            // The fake says so right before it starts the command, which then runs until it is stopped.
            const running = yield* Effect.forkChild(
              kernel.stream(agentEvents, { threadId }).pipe(
                Stream.filter(isAgentProgress),
                Stream.filter(delivery => delivery.event._tag === 'TextDelta'),
                Stream.runHead,
              ),
              { startImmediately: true },
            )
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex-app' })
            yield* Fiber.join(running)
            const followUp = 'stop counting and reply now'
            const steered = yield* kernel.invoke(agentSteer, { runId: started.runId, text: followUp, mode: 'now' }).pipe(Effect.result)
            const queued = yield* kernel.invoke(agentQueueList, { threadId })
            yield* kernel.invoke(agentInterrupt, { runId: started.runId })
            const settled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.map(entry => (entry.event._tag === 'Lifecycle' ? entry.event.state : null)),
              Stream.filter(state => state === 'completed' || state === 'failed' || state === 'cancelled'),
              Stream.take(1),
              Stream.runCollect,
            )
            assert.deepStrictEqual(settled, ['cancelled'])
            assert.deepInclude(steered, {
              _tag: 'Success',
              success: { runId: started.runId, mode: 'next-step', delivered: 'queued', queuedId: queued.messages[0]?.id ?? '' },
            })
            assert.deepStrictEqual(
              queued.messages.map(message => message.text),
              [followUp],
            )
          }),
        )
      }),
    ),
  )

  /** The plan's `killGraceMs`: the interrupt's grace, the forced kill's, and a second for a loaded machine. */
  const killGraceMs = interruptGraceMs + killAfterMs + 1_000

  /**
   * R5 (QA 2026-12-11 Codex #2): a Stop during an approved `sleep 90` waited 86 s, and the command ran to completion.
   * One stop proves the run-level shape: the server gets `turn/interrupt` (the message that ends its command) and is
   * gone, both inside the plan's `killGraceMs`, and the run reads cancelled rather than answered. The session test
   * above proves the same interrupt ends the command's own call (`status:"interrupted"`).
   */
  live('Stop during a running command ends the command and the server in ≤ killGraceMs, run cancelled', () =>
    Effect.flatMap(scratch, dirs =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fixture = yield* fixtureOf(path)
        return yield* session(
          {
            ...dirs,
            mode: 'protocols',
            providers: [
              {
                definition: {
                  id: 'codex-app',
                  description: 'Codex through its app-server.',
                  protocol: 'codex-app-server',
                  binary: process.execPath,
                  args: [fixture, '--fake-long-command', '--fake-ignore-term'],
                },
                protocols: [],
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fs = yield* FileSystem.FileSystem
            const threadId = yield* threadWith('sleep 90')
            const ran = yield* Deferred.make<string>()
            const progress = yield* Effect.forkChild(
              kernel.stream(agentEvents, { threadId }).pipe(
                Stream.filter(isAgentProgress),
                Stream.map(delivery => delivery.event),
                Stream.tap(event => (event._tag === 'TextDelta' ? Deferred.succeed(ran, event.delta) : Effect.void)),
                Stream.runDrain,
              ),
              { startImmediately: true },
            )
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex-app' })
            // The fake says so right before it starts its command, which runs until it is stopped.
            const running = yield* Deferred.await(ran)
            const pid = pidOf(running)
            const cwd = /cwd:(\S+)/.exec(running)?.[1] ?? ''
            yield* kernel.invoke(agentInterrupt, { runId: started.runId })
            // The server must get `turn/interrupt` (what ends the command inside its sandbox), then die, in that budget.
            const interrupted = yield* fs
              .exists(path.join(cwd, '.fake-interrupt'))
              .pipe(Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: Boolean }), Effect.timeoutOption(killGraceMs))
            const serverGone = yield* gone(Number(pid)).pipe(Effect.timeoutOption(killGraceMs))
            assert.isTrue(Option.isSome(interrupted), `the app-server must get turn/interrupt within ${killGraceMs} ms of a stop`)
            assert.isTrue(Option.isSome(serverGone), `the app-server ${pid} must be gone within ${killGraceMs} ms of a stop`)
            const settled = yield* kernel.invoke(runsGet, { runId: started.runId }).pipe(
              // The run settles on its own fiber: read it until it has, never a live watch started after the fact.
              Effect.repeat({
                schedule: Schedule.spaced('50 millis'),
                until: detail => detail.state === 'completed' || detail.state === 'failed' || detail.state === 'cancelled',
              }),
              Effect.timeout(killGraceMs),
            )
            assert.strictEqual(settled.state, 'cancelled', 'the stopped run settles cancelled, never answered')
            yield* Fiber.interrupt(progress)
          }),
        )
      }),
    ),
  )
})

describe('codex app-server lines it cannot read', () => {
  it.live('are counted as unhandled, and the turn still answers', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* serverOf({ mode: ['--fake-newer-lines'] })
        const events = yield* eventsOfTurn(server, 'hello')
        assert.isAbove(textsOf([...events]).length, 0, 'the turn answered')
        assert.strictEqual(yield* server.unhandledLines, 2)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
