import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun, agentsList } from '@notrecode/agent-loop'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { delegationChain } from '@notrecode/kernel/delegation'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import {
  messagesList,
  messagesSend,
  type Message,
  messagesWatch,
  ModelChanges,
  threadsCreate,
  threadsGet,
  threadsLink,
  threadsModel,
  threadsTree,
  ThreadTitles,
} from '@notrecode/threads/contracts'
import { threadsFacts } from '@notrecode/threads/facts'
import { awaitEvent, runKind, runsCancel, runsGet, runsList, runsSignal, runsStart, runsWatch, WaitOutcome } from '@notrecode/runs'
import { type Fire, triggersHistory, triggersList, triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Option, Queue, Ref, Schema, type Scope, Stream, Tracer } from 'effect'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { subagentsCard } from '../src/ui-metadata.ts'
import {
  agentChildren,
  agentDelegate,
  delegationActivity,
  delegationReport,
  delegationRunning,
  delegationSettled,
  delegationThreadSubagents,
  delegationTurnChildren,
} from '../src/contracts.ts'
import { delegationPlugin } from '../src/index.ts'

const NoConfig = Schema.Struct({})
const decodeRecap = Schema.decodeUnknownEffect(Schema.Struct({ status: Schema.String, subagentsRunning: Schema.Number }))

const contentOf = (request: ModelRequest) =>
  request.messages
    .map(message => (message.role === 'user' ? message.content : message.role === 'tool' ? JSON.stringify(message.content) : JSON.stringify(message)))
    .join('\n')

/**
 * One stateless script for every agent: workers answer their task, the coordinator delegates, ends its turn, and once
 * the results message arrives it summarizes both. Children run concurrently, so the reply depends only on the request.
 */
const router = (request: ModelRequest) => {
  const text = contentOf(request)
  // NESTED delegates once to a worker, then answers when that child reports back.
  if (request.system?.includes('NESTED') === true) {
    if (text.includes('Subagent result')) return { text: ['Inner handled.'] }
    if (request.messages.at(-1)?.role === 'tool') return { text: ['Inner started; ending my turn.'] }
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: count apples', agent: 'worker', title: 'inner' }] } }] }
  }
  if (text.includes('Nest one level')) {
    if (request.messages.at(-1)?.role === 'tool' || text.includes('Subagent result')) return { text: ['Nested delegation done.'] }
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: go one level deeper', agent: 'nested', title: 'outer' }] } }] }
  }
  // BACKGROUNDER leaves work running past its turn, as a Claude Code turn ending with a background task does.
  if (request.system?.includes('BACKGROUNDER') === true)
    return request.messages.at(-1)?.role === 'tool'
      ? { text: ['Waiting on the background job; its end wakes me.'] }
      : { toolCalls: [{ name: 'fixture_background', params: {} }] }
  if (text.includes('Run it in the background')) {
    if (request.messages.at(-1)?.role === 'tool' || text.includes('Subagent result') || text.includes('Subagent stalled'))
      return { text: ['Background delegated.'] }
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: start the job', agent: 'backgrounder', title: 'bg' }] } }] }
  }
  if (request.system?.includes('AUDITOR') === true)
    return request.messages.at(-1)?.role === 'tool' ? { text: ['checked'] } : { toolCalls: [{ name: 'fixture_whoami', params: {} }] }
  // LEAD delegates a held subagent, then holds its own turn open until the test releases it.
  if (request.system?.includes('LEAD') === true) {
    if (request.messages.at(-1)?.role !== 'tool')
      return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: hold the line', agent: 'holder', title: 'line' }] } }] }
    return text.includes('released') ? { text: ['Both done.'] } : { toolCalls: [{ name: 'fixture_hold', params: {} }] }
  }
  if (request.system?.includes('HOLDER') === true)
    return request.messages.at(-1)?.role === 'tool'
      ? { text: ['released'] }
      : { text: ['Now holding the line.'], toolCalls: [{ name: 'fixture_hold', params: {} }] }
  if (request.system?.includes('WORKER') === true) {
    if (text.includes('count apples')) return { text: ['apples: 3'] }
    if (text.includes('count pears')) return { text: ['pears: 5'] }
    return { text: ['nothing to do'] }
  }
  if (text.includes('Subagent results')) {
    const found = [...text.matchAll(/(apples|pears): \d/g)].map(match => match[0])
    return { text: [`Summary: ${[...new Set(found)].toSorted().join(', ')}`] }
  }
  if (text.includes('Hold the line in a subagent'))
    return request.messages.at(-1)?.role === 'tool'
      ? { text: ['Holding in a subagent; ending my turn.'] }
      : { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: hold the line', agent: 'holder', title: 'line' }] } }] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated to two subagents; ending my turn until they report.'] }
  return {
    toolCalls: [
      {
        name: 'agent_delegate',
        params: {
          tasks: [
            { task: 'Task: count apples', agent: 'worker', title: 'apples' },
            { task: 'Task: count pears', agent: 'worker', title: 'pears' },
          ],
        },
      },
    ],
  }
}

const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 40 }, () => router)

const session = <A, E>(
  home: string,
  use: Effect.Effect<A, E, Kernel | Scope.Scope>,
  fixtures: ReadonlyArray<Plugin<never>> = [],
  delegation: Parameters<typeof delegationPlugin>[0] = {},
) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns, models: ['default', 'lead'] })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [
            {
              id: 'coordinator',
              model: 'scripted/default',
              systemPrompt: 'COORDINATOR: split the work, delegate, summarize.',
              tools: ['agent.delegate', 'agent.children'],
            },
            { id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: [] },
            { id: 'auditor', model: 'scripted/default', systemPrompt: 'AUDITOR: call the tool.', tools: ['fixture.whoami'] },
            { id: 'holder', model: 'scripted/default', systemPrompt: 'HOLDER: call the tool and wait.', tools: ['fixture.hold'] },
            { id: 'lead', model: 'scripted/default', systemPrompt: 'LEAD: delegate, then hold.', tools: ['agent.delegate', 'fixture.hold'] },
            { id: 'nested', model: 'scripted/default', systemPrompt: 'NESTED: delegate to a worker, then answer.', tools: ['agent.delegate'] },
            { id: 'backgrounder', model: 'scripted/default', systemPrompt: 'BACKGROUNDER: start the job, then end.', tools: ['fixture.background'] },
          ],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution.filter(entry => entry.id !== 'triggers' && entry.id !== 'delegation'), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin(delegation), ...fixtures],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

const alice = human('alice', { correlationId: 'test' })

const whoami = defineOperation({
  id: 'fixture.whoami',
  kind: 'mutation',
  input: Schema.Struct({}),
  output: Schema.Struct({ chain: Schema.Array(Schema.String) }),
})

/** Records the chain the kernel carried into a tool call, so the test can read it after the turn. */
const whoamiFixture = (seen: Queue.Queue<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture.whoami',
    version: '1.0.0',
    operations: [whoami],
    setup: Effect.succeed([
      contribute(whoami).impl({
        name: 'fixture',
        strength: 'default',
        run: () =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const chain = delegationChain(invocation.participant).map(hop => hop.id)
            yield* Queue.offer(seen, chain)

            return { chain }
          }),
      }),
    ]),
  })

const hold = defineOperation({ id: 'fixture.hold', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ released: Schema.Boolean }) })

/** A tool call that answers once the test releases it: the child that made it is still working until then. */
const holdFixture = (released: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture.hold',
    version: '1.0.0',
    operations: [hold],
    setup: Effect.succeed([
      contribute(hold).impl({ name: 'fixture', strength: 'default', run: () => Deferred.await(released).pipe(Effect.as({ released: true })) }),
    ]),
  })

const background = defineOperation({
  id: 'fixture.background',
  kind: 'mutation',
  input: Schema.Struct({}),
  output: Schema.Struct({ runId: Schema.String }),
})

/** A tool call that leaves a run of its own on the caller's thread, waiting until the test signals `done`. */
const backgroundFixture = definePlugin({
  id: 'fixture.background',
  version: '1.0.0',
  operations: [background],
  setup: Effect.succeed([
    ...runKind({
      kind: 'fixture.background',
      description: 'Work that outlives the turn that started it.',
      input: Schema.Struct({}),
      output: WaitOutcome,
      startOperation: null,
      run: () => awaitEvent('done', { key: 'background' }),
    }),
    contribute(background).impl({
      name: 'fixture',
      strength: 'default',
      run: () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const thread = invocation.scope.thread
          // Started by the runtime, as a CLI's background run is, not by the agent's own grant.
          yield* kernel
            .invoke(runsStart, { kind: 'fixture.background', runId: 'fixture-background', input: {}, ...(thread === undefined ? {} : { threadId: thread }) })
            .pipe(
              withInvocation({
                participant: { id: 'automation:fixture', kind: 'automation' },
                scope: invocation.scope,
                correlationId: invocation.correlationId,
              }),
              Effect.orDie,
            )

          return { runId: 'fixture-background' }
        }),
    }),
  ]),
})

const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

describe('coordinator and subagents', () => {
  it.live(
    'the coordinator delegates, ends its turn, and is woken once both scripted subagents finished, seeing both results',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))

            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            assert.strictEqual(first.state, 'completed', 'the delegating turn ends; it does not wait for the children')

            // The batched trigger fires once both children's turns completed, and its action wakes the coordinator.
            const fire = yield* Queue.take(fires).pipe(Effect.repeat({ until: each => each.outcome === 'fired' }))
            assert.match(fire.reason, /^run: all 2 runs finished \(2 completed\)/)

            const summary = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('Summary:')),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            )
            assert.strictEqual(textOf(summary), 'Summary: apples: 3, pears: 5')
            assert.strictEqual(summary.chain?.at(-1)?.id, 'alice', 'the wake turn still acts for the human who started the coordinator')

            const transcript = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages
            const results = transcript.find(message => textOf(message).startsWith('Subagent results'))
            assert.strictEqual(results?.author.kind, 'automation', 'the report is posted by the trigger, not by a person')
            const reported = results === undefined ? '' : textOf(results)
            assert.include(reported, '### apples — completed')
            assert.include(reported, '### pears — completed')

            const children = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            assert.deepStrictEqual(
              yield* kernel.invoke(agentChildren, { threadId: thread.id, limit: 1 }),
              children.slice(-1),
              'a limit keeps the newest children: an agent reading a long-lived coordinator gets a bounded answer',
            )
            // The report is idempotent: a replayed trigger or a retry of the wake reports no child a second time.
            const firstChild = children[0]
            assert.isDefined(firstChild)
            const again = yield* kernel.invoke(delegationReport, { parentThreadId: thread.id, runIds: [firstChild.runId] })
            assert.deepStrictEqual(again.reported, [], 'a child already reported is not reported again')
            assert.strictEqual(again.runId, null, 'and the coordinator is not woken a second time')
            const reportsAfter = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages.filter(message =>
              message.parts.some(part => part._tag === 'Extension' && part.kind === 'delegation.results'),
            )
            assert.lengthOf(reportsAfter, 1, 'one report message for the batch, never a duplicate row in the timeline')
            assert.deepStrictEqual(children.map(child => [child.title, child.state, child.reported, child.result, child.depth]).toSorted(), [
              ['apples', 'completed', true, 'apples: 3', 1],
              ['pears', 'completed', true, 'pears: 5', 1],
            ])
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: first.runId })
            assert.deepStrictEqual(
              ofTurn.map(child => [child.source, child.name, child.task, child.state, child.result, child.callId]).toSorted(),
              [
                ['notrecode', 'apples', 'Task: count apples', 'finished', 'apples: 3', null],
                ['notrecode', 'pears', 'Task: count pears', 'finished', 'pears: 5', null],
              ],
              'the delegating turn lists the subagents it started, settled, with their one-line outcome',
            )
            assert.isTrue(ofTurn.every(child => child.threadId !== null && child.finishedAt !== null))
            assert.deepStrictEqual(ofTurn.map(child => child.detail).toSorted(), ['apples: 3', 'pears: 5'], 'each row opens to its closing message')
            const wake = (yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id })).find(run => run.runId !== first.runId)
            assert.deepStrictEqual(
              wake === undefined ? ['no wake turn'] : yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: wake.runId }),
              [],
              'the wake turn started none',
            )
            const tree = yield* kernel.invoke(threadsTree, { threadId: thread.id })
            assert.deepStrictEqual(
              tree.nodes.map(node => [node.depth, node.parent?.kind ?? null]),
              [
                [0, null],
                [1, 'delegation'],
                [1, 'delegation'],
              ],
              'the children hang under their coordinator in threads.tree',
            )
            const history = yield* kernel.invoke(triggersHistory, { id: fire.triggerId })
            assert.deepStrictEqual(
              history.map(entry => entry.outcome),
              ['fired'],
              'one wake for the batch',
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs four scripted agent turns.
    15_000,
  )

  // 2026-12-16: every thread row ran agent.children, which read each child's run and messages for a count alone.
  it.live(
    'a parent row counts its subagents from one grouped read, never agent.children per row',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-facts-' })
        const calls = yield* Ref.make(0)
        const counter = definePlugin({
          id: 'fixture-delegation-reads',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(agentChildren).observe({
              name: 'count-agent-children',
              tap: event => (event._tag === 'Started' ? Ref.update(calls, count => count + 1) : Effect.void),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            yield* Queue.take(fires).pipe(Effect.repeat({ until: each => each.outcome === 'fired' }))
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('Summary:')),
              Stream.runHead,
            )

            yield* Ref.set(calls, 0)
            const [row] = (yield* kernel.invoke(threadsFacts, { threads: [thread.id] })).facts
            assert.strictEqual(row?.subagents, 2, 'the row counts the two children it delegated to')
            assert.strictEqual(yield* Ref.get(calls), 0, 'one grouped count answers the page, never agent.children per row')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [counter],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.live(
    'delegation.settled names the subagents, then the turn their report wakes, and ends once the tree is quiet',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))

            const quiet = yield* kernel.invoke(threadsCreate, { title: 'nothing delegated' })
            assert.deepStrictEqual(
              yield* Stream.runCollect(kernel.stream(delegationSettled, { threadId: quiet.id, after: 'none' })),
              [],
              'a thread with no subagents ends at once',
            )

            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const steps = yield* Stream.runCollect(kernel.stream(delegationSettled, { threadId: thread.id, after: first.runId }))
            const wake = (yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id })).find(run => run.runId !== first.runId)
            assert.deepStrictEqual(steps, [
              { _tag: 'Delegated', children: 2 },
              { _tag: 'Woken', runId: wake?.runId ?? 'no wake turn' },
            ])
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs four scripted agent turns.
    15_000,
  )

  it.live(
    'a delegated child shows its own model: one overrides the coordinator’s, the other inherits it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'models' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'warm up' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker', wait: true })
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: count apples', agent: 'worker', title: 'apples', model: 'scripted/fast' },
                  { task: 'Task: count pears', agent: 'worker', title: 'pears' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, agent('agent:worker', { scope: { thread: thread.id }, correlationId: 'none' })))
            // Each child's first answer carries its model change.
            const answered = (child: string) =>
              kernel.stream(messagesWatch, { thread: child }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => ModelChanges.changeOf(message) !== undefined),
                Stream.runHead,
              )
            const [apples, pears] = delegated.children.map(child => child.threadId)
            if (apples === undefined || pears === undefined) return yield* Effect.die('two children')
            yield* answered(apples)
            yield* answered(pears)
            const overridden = yield* kernel.invoke(threadsModel, { thread: apples })
            assert.strictEqual(overridden.current?.model, 'scripted/fast')
            assert.deepInclude(overridden.parent, { threadId: thread.id, kind: 'delegation' })
            assert.strictEqual(overridden.parent?.model?.model, 'scripted/default')
            assert.strictEqual(overridden.origin, 'overridden')
            const inherited = yield* kernel.invoke(threadsModel, { thread: pears })
            assert.strictEqual(inherited.current?.model, 'scripted/default')
            assert.strictEqual(inherited.origin, 'inherited')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs three scripted agent turns.
    15_000,
  )

  it.live(
    'an agent delegating to its own agent (the default one, typically) starts the child: the task is posted by the delegation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'self' })
            // Before the fix the task was authored by agent:worker itself, so the child had `NothingToRun`.
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: count apples', agent: 'worker', title: 'apples' },
                  { task: 'Task: count pears\nwith the detail', agent: 'worker' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, agent('agent:worker', { scope: { thread: thread.id }, correlationId: 'none' })))
            assert.strictEqual(
              delegated.children[1]?.title,
              ThreadTitles.fromMessage('Task: count pears\nwith the detail'),
              'an untitled task names its child thread from the task’s first line',
            )
            const child = delegated.children[0]?.threadId ?? ''
            const task = (yield* kernel.invoke(messagesList, { thread: child, limit: 5 })).messages[0]
            assert.deepInclude(task?.author, { id: `delegation:${thread.id}`, kind: 'automation' })
            assert.strictEqual(task?.onBehalfOf?.id, 'agent:worker', "on the coordinator agent's behalf")
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.live(
    'the wake trigger exists before any child starts: a child that finishes before agent.delegate returns still wakes the coordinator',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const watched = yield* Ref.make<ReadonlyArray<boolean>>([])
        // Forces the race: each child turn runs to completion inside agent.delegate (wait: true), and records whether a
        // trigger already watched its run id when it started.
        const childFinishesFirst = definePlugin({
          id: 'fixture-child-first',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(agentRun).around({
              name: 'child-finishes-first',
              wrap: next => input =>
                input.runId === undefined
                  ? next(input)
                  : Effect.gen(function* () {
                      const kernel = yield* Kernel
                      const triggers = yield* Effect.orDie(kernel.invoke(triggersList, {}))
                      const known = triggers.some(trigger => JSON.stringify(trigger.source.config).includes(input.runId ?? ''))
                      yield* Ref.update(watched, current => [...current, known])
                      return yield* next({ ...input, wait: true })
                    }),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples and the pears, in parallel.' }] })
            // The local profile supervises triggers while someone streams triggers.run (notre serve does it for a served one).
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const summary = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('Summary:')),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            )
            assert.strictEqual(textOf(summary), 'Summary: apples: 3, pears: 5')
            assert.deepStrictEqual(yield* Ref.get(watched), [true, true], 'each child started with its wake trigger already in place')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [childFinishesFirst],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs four scripted agent turns.
    15_000,
  )

  it.live(
    'delegation depth and fan-out are bounded',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'too much' })
            const task = (index: number) => ({ task: `Task: nothing ${index}`, agent: 'worker' })
            // `maxChildren` is 6 here: a call of 7 is within the per-call limit but not within the open-children one.
            const tooMany = yield* Effect.flip(
              kernel.invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [task(0), ...Array.from({ length: 6 }, (_, index) => task(index + 1))],
              }),
            )
            assert.strictEqual(tooMany._tag, 'DelegationRefused')
            assert.include(tooMany._tag === 'DelegationRefused' ? tooMany.hint : '', 'maxChildren')
            // One call takes up to `maxTasksPerCall` tasks (default 8): past it the refusal names the setting to raise.
            const tooManyAtOnce = yield* Effect.flip(
              kernel.invoke(agentDelegate, { threadId: thread.id, tasks: [task(0), ...Array.from({ length: 8 }, (_, index) => task(index + 1))] }),
            )
            assert.strictEqual(tooManyAtOnce._tag, 'DelegationRefused')
            assert.include(tooManyAtOnce._tag === 'DelegationRefused' ? tooManyAtOnce.hint : '', 'maxTasksPerCall')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [],
          { maxChildren: 6 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )
  it.live(
    'agent → subagent → tool call keeps the human at the root of the chain',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const seen = yield* Queue.unbounded<ReadonlyArray<string>>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'audit' })
            const delegated = yield* kernel
              .invoke(agentDelegate, { threadId: thread.id, tasks: [{ task: 'Task: whoami', agent: 'auditor', title: 'who' }] })
              .pipe(
                Effect.provideService(CurrentInvocation, {
                  participant: { id: 'agent:coordinator', kind: 'agent', onBehalfOf: alice.participant },
                  scope: { thread: thread.id },
                  correlationId: 'c',
                }),
              )
            // The plan expected a `delegation:<parent>` hop here; `agent.run` is invoked by the coordinator itself
            // (the delegation participant only posts the task message), so the chain is the coordinator's own.
            assert.deepStrictEqual(yield* Queue.take(seen), ['agent:auditor', 'agent:coordinator', 'alice'])
            const child = delegated.children[0]?.threadId ?? ''
            const messages = (yield* kernel.invoke(messagesList, { thread: child, limit: 20 })).messages
            const audited = messages.find(message => message.author.id === 'agent:auditor')
            assert.strictEqual(audited?.chain?.at(-1)?.id, 'alice')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [whoamiFixture(seen)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs the subagent turn that calls the fixture tool.
    15_000,
  )

  it.live(
    'delegation.activity says what a working child is doing: its model, start, tool calls and latest message, and drops it once it settled',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'holding' })
            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: thread.id,
              tasks: [{ task: 'Task: hold the line', agent: 'holder', title: 'Tab + button and tab menu' }],
            })
            const child = delegated.children[0]
            if (child === undefined) return yield* Effect.die('one child')
            // The child's call is out: its message with the call is in its thread, and its run has not settled.
            yield* kernel.stream(messagesWatch, { thread: child.threadId }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall')),
              Stream.runHead,
            )
            const [working, ...more] = yield* kernel.invoke(delegationActivity, { threadId: thread.id })
            assert.lengthOf(more, 0)
            assert.deepInclude(working, {
              threadId: child.threadId,
              runId: child.runId,
              parentRunId: null,
              title: 'Tab + button and tab menu',
              task: 'Task: hold the line',
              agent: 'holder',
              model: 'scripted/default',
              toolCalls: 1,
              lastMessage: 'Now holding the line.',
            })
            assert.isAbove(working?.startedAt ?? 0, 0, 'its run start, the clock its duration is measured from')

            yield* Deferred.succeed(released, undefined)
            // The child's run journal, from its start: it ends once the run settled.
            yield* kernel.stream(runsWatch, { runId: child.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            assert.deepStrictEqual(yield* kernel.invoke(delegationActivity, { threadId: thread.id }), [], 'a settled child leaves the stack')
            assert.lengthOf(yield* kernel.invoke(agentChildren, { threadId: thread.id }), 1, 'agent.children still lists it')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs one held subagent turn.
    15_000,
  )
  it.live(
    'a turn that ended while its subagent works: its row says the call it is on, and the catch-up recap that it still runs',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'holding after the turn' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the line in a subagent.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            assert.strictEqual(first.state, 'completed')
            const [child] = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            if (child === undefined) return yield* Effect.die('one child')
            yield* kernel.stream(messagesWatch, { thread: child.threadId }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall')),
              Stream.runHead,
            )
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: first.runId })
            assert.deepStrictEqual(
              ofTurn.map(row => [row.name, row.state, row.current]),
              [['line', 'running', 'Fixture hold']],
              'a running row says the tool call it is on, by its label (generic: the fixture declares no tool row)',
            )
            const recap = yield* kernel.invokeEncoded('catchUp.recap', { threadId: thread.id, after: 0 }).pipe(Effect.flatMap(decodeRecap))
            assert.deepStrictEqual(recap, { status: 'done', subagentsRunning: 1 }, 'done, but not all done: its subagent still runs')

            yield* Deferred.succeed(released, undefined)
            yield* kernel.stream(runsWatch, { runId: child.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            const settled = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: first.runId })
            assert.deepStrictEqual(
              settled.map(row => [row.state, row.current]),
              [['finished', null]],
              'a settled row has no current step',
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs one delegating turn and one held subagent turn.
    15_000,
  )
})

describe('the subagents of each running turn', () => {
  // Owner 2026-12-11: the thread list showed no subagent of a running thread, and a CLI's own Agent calls nowhere.
  it.live(
    "lists a running turn's delegated child and its CLI Agent call in one read, and nothing once the turn ended",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        const reads = yield* Ref.make({ messages: 0, runs: 0, largest: 0 })
        const counter = definePlugin({
          id: 'fixture.fact-reads',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(messagesList).around({
              name: 'count-messages-list',
              wrap: next => input =>
                Effect.andThen(
                  Ref.update(reads, count => ({ ...count, messages: count.messages + 1, largest: Math.max(count.largest, input.limit ?? 0) })),
                  next(input),
                ),
            }),
            contribute(runsGet).around({
              name: 'count-runs-get',
              wrap: next => input =>
                Effect.andThen(
                  Ref.update(reads, count => ({ ...count, runs: count.runs + 1 })),
                  next(input),
                ),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lead' })
            const quiet = yield* kernel.invoke(threadsCreate, { title: 'quiet' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Lead both kinds.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'lead' })
            // The lead's own hold call: the turn delegated, and now stays running.
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )
            // What an external runtime posts for Claude Code's own subagent: an `Agent` call stamped with the turn, and the
            // subagent it starts.
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 99 } },
                { _tag: 'ToolCall', callId: 'cli-1', tool: 'Agent', input: { description: 'Map the plugin', model: 'haiku' } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-1', activity: { _tag: 'Started', background: false, name: 'Map the plugin', task: null, model: 'haiku' } },
                },
              ],
            })
            const running = yield* kernel.invoke(delegationRunning, { threads: [thread.id, quiet.id] })
            assert.deepStrictEqual(
              running.map(row => [row.threadId, row.runId, row.children.map(child => [child.source, child.name, child.state, child.model])]),
              [
                [
                  thread.id,
                  turn.runId,
                  [
                    ['notrecode', 'line', 'running', 'scripted/default'],
                    ['cli', 'Map the plugin', 'running', 'haiku'],
                  ],
                ],
              ],
              'one row for the running thread, none for the quiet one',
            )
            const [delegated, cli] = running[0]?.children ?? []
            assert.isString(delegated?.threadId, 'a delegated child links to its own thread')
            assert.strictEqual(cli?.callId, 'cli-1', 'a CLI subagent links to its call in the parent thread')
            assert.isNull(cli?.threadId, 'a CLI subagent is never a thread')
            assert.strictEqual(cli?.turnRunId, turn.runId, 'each row names the turn that started it, so it can open on its own')

            // Owner 2026-12-13: the context column's card lists them, each opening its own tab.
            const spans: Array<string> = []
            const recording = Tracer.make({
              span: options => {
                spans.push(options.name)
                return new Tracer.NativeSpan(options)
              },
            })
            const column = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id }).pipe(Effect.provideService(Tracer.Tracer, recording))
            // Owner 2026-12-17: threads.model per child read the coordinator's 10k messages each refresh and melted serve.
            assert.notInclude(spans, 'op threads.model')
            assert.deepStrictEqual(
              column.rows.map(row => [row.name, row.mark, row.openKind, row.modelName]),
              [
                ['line', 'running', 'thread', 'default'],
                ['Map the plugin', 'running', 'thread', 'haiku'],
              ],
            )
            assert.deepInclude(column, { count: 2, running: 2, finished: 0, runningText: '2 running', finishedText: '' })

            yield* Deferred.succeed(released, undefined)
            yield* kernel.stream(runsWatch, { runId: turn.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationRunning, { threads: [thread.id] })).map(row => row.children.map(child => [child.name, child.state])),
              [[['line', 'running']]],
              'an ended turn keeps only the subagents still running: its settled CLI call leaves the row',
            )

            // Owner 2026-12-12: a CLI's background subagent outlives the turn that started it, and the row listed none.
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 100 } },
                { _tag: 'ToolCall', callId: 'cli-2', tool: 'Agent', input: { description: 'Land the stack', run_in_background: true } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-2', activity: { _tag: 'Started', background: true, name: 'Land the stack', task: null, model: 'opus' } },
                },
              ],
            })
            const background = yield* kernel.invoke(delegationRunning, { threads: [thread.id] })
            assert.deepStrictEqual(
              background.map(row => row.children.map(child => [child.name, child.state])),
              [
                [
                  ['line', 'running'],
                  ['Land the stack', 'running'],
                ],
              ],
              'a background subagent of an ended turn is listed while it runs, its settled siblings are not',
            )

            // Owner 2026-12-16: a warm session replays its earlier Agent call under the next run's step stamp, so the same
            // call sits in two recent turns' messages: the row listed it twice.
            const wake = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'worker' })
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: wake.runId, step: 1 } },
                { _tag: 'ToolCall', callId: 'cli-2', tool: 'Agent', input: { description: 'Land the stack', run_in_background: true } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-2', activity: { _tag: 'Started', background: true, name: 'Land the stack', task: null, model: 'opus' } },
                },
              ],
            })
            const once = yield* kernel.invoke(delegationRunning, { threads: [thread.id] })
            assert.deepStrictEqual(
              once.map(row => row.children.map(child => child.name).toSorted()),
              [['Land the stack', 'line']],
              'a subagent call replayed under a later turn is listed once',
            )

            // The thread it is mirrored into has no turn of its own: it reads the subagent's state and timing, working
            // while it runs, then settled with the time it ended (owner 2026-12-14: it read idle while its rows arrived).
            const mirror = yield* kernel.invoke(threadsCreate, { title: 'Land the stack' })
            yield* kernel.invoke(threadsLink, { threadId: mirror.id, parentId: thread.id, kind: 'subagent' })
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 101 } },
                { _tag: 'Extension', kind: 'agent.subagent-thread', data: { parent: 'cli-2', threadId: mirror.id } },
              ],
            })
            yield* Ref.set(reads, { messages: 0, runs: 0, largest: 0 })
            const [working] = (yield* kernel.invoke(threadsFacts, { threads: [mirror.id] })).facts
            // Owner 2026-12-18: the page's facts poll read the parent's messages and runs once per recent turn (≈90
            // messages.list of 500 rows every 15 s) and grew serve past 1.5 GB. Two recent turns here: one read serves both.
            const factReads = yield* Ref.get(reads)
            assert.deepInclude(factReads, { messages: 1, runs: 0 }, 'a mirrored row reads its parent transcript once, whatever its recent turns')
            // Owner 2026-12-18: that one read was still a full page of 500 per parent, ~0.8 MB each on a coordinator thread
            // whose recent turns span 30 messages, re-read on every poll of the browser's thread list.
            assert.isBelow(factReads.largest, 500, 'recent turns a few messages back are read in a small page, not a full one')
            assert.deepInclude(working, { parent: thread.id, state: 'working', endedAt: null })
            assert.isNumber(working?.startedAt, 'a running subagent says since when')
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 102 } },
                { _tag: 'ToolResult', callId: 'cli-2', output: { status: 'completed', summary: 'Landed' }, isError: false },
              ],
            })
            const [ended] = (yield* kernel.invoke(threadsFacts, { threads: [mirror.id] })).facts
            assert.deepInclude(ended, { state: 'idle', startedAt: working?.startedAt ?? -1 })
            assert.isNumber(ended?.endedAt, 'a settled subagent says when it ended')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), counter],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs one held lead turn and one held subagent turn.
    20_000,
  )

  // Owner 2026-12-16: parent thread ae2be877 had 12 running subagents (agent.children) and its row listed only old CLI rows.
  // Every delegation written under a CLI runtime turn was stored without `parent_run` (the caller check only took
  // `agent.turn`), so delegation.running never listed it. A running child must show under its running turn, running first.
  it.live(
    'lists a running delegation whose parent run was never recorded under the running turn, running before settled',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'external lead' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the thread while the children start.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'holder' })
            // The turn is running and parked on its own hold call.
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )
            const outside = agent('agent:worker', { scope: { thread: thread.id }, correlationId: 'none' })
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: hold the line', agent: 'holder', title: 'legacy running' },
                  { task: 'Task: count apples', agent: 'worker', title: 'legacy settled' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, outside))
            const settledRun = delegated.children[1]?.runId ?? ''
            yield* kernel.stream(runsWatch, { runId: settledRun }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            const rows = yield* kernel.invoke(delegationRunning, { threads: [thread.id] })
            assert.deepStrictEqual(
              rows[0]?.children.map(child => [child.name, child.state]),
              [
                ['legacy running', 'running'],
                ['legacy settled', 'finished'],
              ],
              'both children show under the running turn without parent_run, running first',
            )
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            assert.deepInclude(
              ofTurn.map(child => child.name),
              'legacy running',
            )
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})

describe('the Subagents card of a thread', () => {
  it.live(
    'shows a thread’s children delegated outside any turn, running first, so the card is always present while children exist',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-card-' })
        const released = yield* Deferred.make<void>()
        const runReads = yield* Ref.make<ReadonlyArray<string>>([])
        const readGate = yield* Ref.make(Option.none<{ readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }>())
        const countReads = definePlugin({
          id: 'fixture.count-run-reads',
          version: '1.0.0',
          operations: [],
          setup: Effect.succeed([
            contribute(runsGet).around({
              name: 'count',
              wrap: next => input =>
                Effect.gen(function* () {
                  yield* Ref.update(runReads, ids => [...ids, input.runId])
                  // Holds the first read open so concurrent callers arrive while it runs, as they do over the network.
                  const held = yield* Ref.getAndSet(readGate, Option.none())
                  if (Option.isSome(held)) {
                    yield* Deferred.succeed(held.value.entered, undefined)
                    yield* Deferred.await(held.value.release)
                  }
                  return yield* next(input)
                }),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'outside turn' })
            // Delegated by the page, not by an agent turn: every row's parent_run is NULL (the case of ae2be877).
            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: thread.id,
              tasks: [
                { task: 'Task: count apples', title: 'quick', agent: 'worker' },
                { task: 'Task: hold the line', title: 'held', agent: 'holder' },
              ],
            })
            assert.lengthOf(delegated.children, 2)
            const [quick, held] = delegated.children
            assert.isDefined(quick)
            assert.isDefined(held)
            yield* kernel.stream(runsWatch, { runId: quick.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runHead,
            )
            const read = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id })
            assert.deepStrictEqual(
              read.rows.map(row => [row.name, row.mark]),
              [
                ['held', 'running'],
                ['quick', 'passed'],
              ],
              'running children first, then the settled child the thread delegated outside a turn',
            )
            assert.deepInclude(read, { count: 2, running: 1, finished: 1, runningText: '1 running', finishedText: '1 finished' })
            assert.deepInclude(read.rows[0], { id: held.runId, threadId: held.threadId, openThreadId: held.threadId })
            const answer = yield* Schema.decodeUnknownEffect(Schema.Json)(read)
            const card = ContextCards.view({ now: 0, card: subagentsCard, answer, threadId: thread.id })
            assert.isNotNull(card, 'the Subagents card is present while the thread has children')
            assert.strictEqual(card?.summary, '1 running · 1 finished')
            assert.deepStrictEqual(
              card?.rows.map(row => row.label),
              ['held', 'quick'],
            )

            // 2026-12-18: the card, its list and ui.contextCards re-read a busy coordinator every few seconds, each read
            // asking runs.get of every child it ever had: serve spent its heap re-reading children that ended long ago.
            yield* Ref.set(runReads, [])
            const again = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id })
            assert.deepStrictEqual(again.rows, read.rows)
            assert.deepStrictEqual(yield* Ref.get(runReads), [held.runId], 'a finished child is not read again: only the running one')
            yield* Ref.set(runReads, [])
            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            yield* Ref.set(readGate, Option.some({ entered, release }))
            const callers = yield* Effect.forkChild(
              Effect.all(
                Array.from({ length: 5 }, () => kernel.invoke(delegationThreadSubagents, { threadId: thread.id })),
                { concurrency: 'unbounded' },
              ),
            )
            yield* Deferred.await(entered)
            yield* Effect.yieldNow
            yield* Deferred.succeed(release, undefined)
            const together = yield* Fiber.join(callers)
            for (const answer of together) assert.deepStrictEqual(answer.rows, read.rows)
            assert.deepStrictEqual(yield* Ref.get(runReads), [held.runId], 'five concurrent callers share one read')
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), countReads],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})

describe('the CLI subagents of a stopped turn', () => {
  // 2026-12-15: a warm turn cancelled after its CLI died kept its two background subagents "Still running after the turn".
  it.live(
    "settles a background CLI subagent once its turn is cancelled: the turn's CLI stopped with it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-stopped-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lead' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Lead both kinds.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'lead' })
            yield* kernel.invoke(messagesSend, {
              thread: thread.id,
              parts: [
                { _tag: 'Extension', kind: 'agent.step', data: { runId: turn.runId, step: 99 } },
                { _tag: 'ToolCall', callId: 'cli-bg', tool: 'Agent', input: { description: 'Plan the fixes', run_in_background: true } },
                {
                  _tag: 'Extension',
                  kind: 'agent.subagent',
                  data: { parent: 'cli-bg', activity: { _tag: 'Started', background: true, name: 'Plan the fixes', task: null, model: 'opus' } },
                },
              ],
            })
            const markOf = Effect.map(kernel.invoke(delegationThreadSubagents, { threadId: thread.id }), column =>
              column.rows.filter(row => row.callId === 'cli-bg').map(row => [row.mark, row.result]),
            )
            assert.deepStrictEqual(yield* markOf, [['running', null]])
            yield* kernel.invoke(runsCancel, { runId: turn.runId, reason: 'the owner stopped it' })
            yield* kernel.stream(runsWatch, { runId: turn.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
              Stream.runHead,
            )
            assert.deepStrictEqual(
              yield* markOf,
              [['failed', 'Cancelled']],
              'a settled subagent is listed as failed, never as running (owner 2026-12-16: the card keeps the finished count)',
            )
            const rows = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            assert.deepStrictEqual(
              rows.filter(row => row.callId === 'cli-bg').map(row => [row.state, row.result]),
              [['failed', 'Cancelled']],
            )
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs one held lead turn.
    20_000,
  )
})

describe("a subagent's own delegations", () => {
  // S7: the rows under a turn nest as deep as the delegations do, one read per row a view opened.
  it.live(
    'expands one opened row into its own delegations, one level in, and gives none for a child thread its viewer cannot read',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-nested-' })
        const denied = yield* Ref.make<ReadonlySet<string>>(new Set())
        const gate = definePlugin({
          id: 'fixture.thread-grant',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(threadsGet).admit({
              name: 'fixture-thread-grant',
              guard: input =>
                Effect.map(Ref.get(denied), ids => (ids.has(input.thread) ? Verdict.deny('a subagent thread this viewer cannot read') : Verdict.defer)),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'nested delegations' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Nest one level.' }] })
            // The supervisor only runs while its stream is read: the wake reports of both levels need it.
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), () => Effect.void))
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const [outer] = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            if (outer === undefined || outer.threadId === null) return yield* Effect.die('the coordinator started no child')
            const outerThread = outer.threadId
            // A's own delegation is recorded before its child starts: the report it posts to A proves the row exists.
            const report = yield* kernel.stream(messagesWatch, { thread: outerThread }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).startsWith('Subagent result')),
              Stream.runHead,
            )
            assert.isDefined(report)
            // One read per opened row: a row a view did not open lists no delegation of its own.
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })).map(row => [row.name, row.depth, row.parent]),
              [['outer', 0, null]],
              "the turn's own row, not what that subagent delegated",
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId, expand: [outer.id] })).map(row => [
                row.name,
                row.depth,
                row.parent,
              ]),
              [
                ['outer', 0, null],
                ['inner', 1, outer.id],
              ],
              "the opened row lists A's own delegation right under it, one level in",
            )
            // The same thread-read check runs on A's thread: a viewer who may not read it gets no nested rows, still no error.
            yield* Ref.set(denied, new Set([outerThread]))
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId, expand: [outer.id] })).map(row => row.name),
              ['outer'],
              'a denied child thread contributes nothing to the list',
            )
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [gate],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs the coordinator, A and B turns plus two wakes.
    25_000,
  )
})

/** A runtime agent another plugin serves (`claude-code`): listed, and its own `agent.run` impl records what it was asked. */
const claudeRuntime = (asked: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-runtime-claude-code',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentsList).finalize({
        name: 'claude-code',
        map: agents =>
          Effect.succeed([
            ...agents,
            {
              id: 'claude-code',
              description: 'A fixture runtime.',
              model: null,
              systemPrompt: '',
              tools: [],
              approvalMode: 'inherit' as const,
              maxSteps: 50,
              isDefault: false,
            },
          ]),
      }),
      contribute(agentRun).impl({
        name: 'claude-code',
        strength: 'normal',
        match: { keys: ['claude-code'] },
        run: input =>
          Ref.update(asked, all => [...all, `${input.agent ?? 'default'} ${input.model ?? 'none'}`]).pipe(
            Effect.as({ runId: input.runId ?? 'fixture-claude-run', started: true, state: 'queued' as const }),
          ),
      }),
    ]),
  })

describe('a delegated model picks its runtime', () => {
  it.live(
    'a task naming a claude-code model runs its child on claude-code, and a task whose agent cannot run its model refuses the batch',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'route by model' })
            const coordinator = agent('agent:coordinator', { scope: { thread: thread.id }, correlationId: 'none' })
            const delegated = yield* kernel
              .invoke(agentDelegate, { threadId: thread.id, tasks: [{ task: 'Task: review', model: 'claude-code/claude-opus-5-5', title: 'review' }] })
              .pipe(Effect.provideService(CurrentInvocation, coordinator))
            assert.strictEqual(delegated.children[0]?.agent, 'claude-code')
            assert.deepStrictEqual(yield* Ref.get(asked), ['claude-code claude-code/claude-opus-5-5'])

            const before = (yield* kernel.invoke(agentChildren, { threadId: thread.id })).length
            const refused = yield* kernel
              .invoke(agentDelegate, {
                threadId: thread.id,
                tasks: [
                  { task: 'Task: count apples', agent: 'worker', title: 'apples' },
                  { task: 'Task: review', agent: 'worker', model: 'claude-code/claude-opus-5-5', title: 'review' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, coordinator), Effect.flip)
            assert.strictEqual(refused._tag, 'DelegationRefused')
            assert.include(refused.message, 'claude-code runtime')
            assert.lengthOf(yield* kernel.invoke(agentChildren, { threadId: thread.id }), before, 'no child of the refused batch was created')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [claudeRuntime(asked)],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in).
    15_000,
  )
})

describe('a child whose turn ends while its work still runs', () => {
  // 2026-12-17: Claude Code executors ended their turn with "Waiting on remote run …; its completion notice wakes me" while
  // a background task ran, and the coordinator was told they completed.
  it.live(
    'is reported once as waiting on that work, then as completed when the work ends',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // The trigger supervisor runs only while its stream is read.
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'background child' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Run it in the background.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const reportWith = (heading: string) =>
              kernel.stream(messagesWatch, { thread: thread.id }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => textOf(message).includes(heading)),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
                Effect.timeout('10 seconds'),
              )
            const resultsOf = (message: Message) =>
              message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === 'delegation.results' ? [part.data] : []))

            const waiting = yield* reportWith('### bg — waiting')
            assert.include(textOf(waiting), 'Waiting on the background job')
            assert.include(JSON.stringify(resultsOf(waiting)), '"state":"waiting"')
            const [child] = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            assert.deepInclude(child, { runId: 'fixture-background', reported: false }, 'the child follows the work that still runs')

            yield* kernel.invoke(runsSignal, { runId: 'fixture-background', event: 'done' })
            const done = yield* reportWith('### bg — completed')
            assert.include(JSON.stringify(resultsOf(done)), '"state":"completed"')
            const reports = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages.filter(message => resultsOf(message).length > 0)
            assert.lengthOf(reports, 2, 'told once that it waits, once that it finished')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [backgroundFixture],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in).
    20_000,
  )
})

describe('a child nothing will wake', () => {
  it.live(
    'is reported once as stalled after the idle bound and wakes its coordinator; its later end still reports',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'stalled child' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Run it in the background.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            const reportWith = (heading: string) =>
              kernel.stream(messagesWatch, { thread: thread.id }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => textOf(message).includes(heading)),
                Stream.runHead,
                Effect.map(Option.getOrThrow),
                Effect.timeout('10 seconds'),
              )

            // The work the child left waits on an event with no deadline: nothing is due to wake it.
            const stalled = yield* reportWith('### bg — stalled (fixture.background waiting')
            assert.include(JSON.stringify(stalled.parts.flatMap(part => (part._tag === 'Extension' ? [part.data] : []))), '"state":"stalled"')
            // The woken turn answers like the first one did: its reply is the signal the wake ran.
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).includes('Background delegated.')),
              Stream.take(2),
              Stream.runDrain,
              Effect.timeout('10 seconds'),
            )
            assert.lengthOf(yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id }), 2, 'the stall woke the coordinator once')
            const stalls = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 })).messages.filter(message =>
              textOf(message).includes('— stalled'),
            )
            assert.lengthOf(stalls, 1, 'a stall is reported once, however many sweeps see it')

            yield* kernel.invoke(runsSignal, { runId: 'fixture-background', event: 'done' })
            yield* reportWith('### bg — completed')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [backgroundFixture],
          { stalledMinutes: 0.002 },
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in).
    20_000,
  )
})

const approvalsGetMode = defineOperation({
  id: 'approvals.getMode',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({ mode: Schema.String, source: Schema.String }),
})

/** Full access, as a live install runs: an MCP client's writes (the delegation and what it creates) go through. */
const fullAccess = definePlugin({
  id: 'fixture.full-access',
  version: '1.0.0',
  operations: [approvalsGetMode],
  setup: Effect.succeed([
    contribute(approvalsGetMode).impl({ name: 'fixture', strength: 'default', run: () => Effect.succeed({ mode: 'full-access', source: 'default' }) }),
  ]),
})

describe('a delegation over a turn’s MCP gateway', () => {
  // 2026-12-18: under warm sessions a Claude Code turn's gateway names only its thread, so agent.delegate arrived as
  // participant `mcp:claude-code` with a random correlation id, found no calling turn, and the child had no model.
  it.live(
    'is the thread’s running turn: the child inherits its agent and is listed under it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'warm lead' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the thread while the child starts.' }] })
            const turn = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'holder' })
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )
            const gateway = { participant: { id: 'mcp:claude-code', kind: 'mcp' as const }, scope: { thread: thread.id }, correlationId: 'mcp:random' }
            const delegated = yield* kernel
              .invoke(agentDelegate, { tasks: [{ task: 'Task: hold the line', title: 'warm child' }] })
              .pipe(Effect.provideService(CurrentInvocation, gateway))
            assert.strictEqual(delegated.children[0]?.agent, 'holder', 'the child runs on the calling turn’s agent')
            const ofTurn = yield* kernel.invoke(delegationTurnChildren, { threadId: thread.id, runId: turn.runId })
            assert.deepInclude(
              ofTurn.map(child => child.name),
              'warm child',
            )
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), fullAccess],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs the holding turn and its child.
    20_000,
  )
})

const decodeTurnModel = Schema.decodeUnknownOption(Schema.Struct({ model: Schema.optionalKey(Schema.String) }))

describe('the model a delegation hands its child', () => {
  // 2026-12-19: since an MCP delegation inherits the thread's running turn, a Claude Code turn delegating to a codex agent
  // handed it `claude-code/…`, which the codex runtime refused (`codex-model`) before any child started.
  it.live(
    'is the calling turn’s only for a child of the same agent; another agent keeps its own',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-' })
        const released = yield* Deferred.make<void>()
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lead on its own model' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Hold the thread while the children start.' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'holder', model: 'scripted/lead' })
            yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'fixture.hold')),
              Stream.runHead,
            )
            const gateway = { participant: { id: 'mcp:claude-code', kind: 'mcp' as const }, scope: { thread: thread.id }, correlationId: 'mcp:random' }
            const delegated = yield* kernel
              .invoke(agentDelegate, {
                tasks: [
                  { task: 'Task: answer briefly', title: 'other agent', agent: 'worker' },
                  { task: 'Task: hold the line', title: 'same agent' },
                ],
              })
              .pipe(Effect.provideService(CurrentInvocation, gateway))
            const modelOf = (title: string) =>
              Effect.gen(function* () {
                const child = delegated.children.find(each => each.title === title)
                assert.isDefined(child)
                const run = yield* kernel.invoke(runsGet, { runId: child?.runId ?? '' })

                return Option.getOrUndefined(Option.flatMap(decodeTurnModel(run.input), input => Option.fromNullishOr(input.model)))
              })
            assert.notStrictEqual(yield* modelOf('other agent'), 'scripted/lead', 'another agent never runs the calling turn’s model')
            assert.strictEqual(yield* modelOf('same agent'), 'scripted/lead', 'a child of the calling agent inherits its model')
            yield* Deferred.succeed(released, undefined)
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
          [holdFixture(released), fullAccess],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs the holding turn and its children.
    20_000,
  )
})
