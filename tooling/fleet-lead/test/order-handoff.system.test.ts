import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Digest } from 'effect/crypto'
import { Effect, FileSystem, Layer, Path, Queue, Schema, Stream, type Scope } from 'effect'
import { backlogStart } from '../../../plugins/backlog/src/contracts.ts'
import { type OrdersRequest } from '../../../plugins/plans/src/contracts.ts'
import { PlanOrders } from '../../../plugins/plans/src/orders.ts'
import { BacklogStartInput, HandoffPacket } from '../order-handoff.ts'

/**
 * One reviewed executor order, driven through the tool's own CLI on real JJ workspaces: the dispatch input it prints,
 * every stale or unowned input it refuses, and the changed-path inventory a hand-back is judged on. The packet is made
 * by the preview's own encoder, so the digest the tool checks is the preview's, not a copy's.
 */

const repository = new URL('../../../', import.meta.url)

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

interface Ran {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/** `jj --no-pager --color never <args>` in `cwd`; a setup failure dies with its output instead of a later assertion. */
const jj = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const answer = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make('jj', ['--no-pager', '--color', 'never', ...args], { cwd, env: jjEnvironment, extendEnv: true, stdin: 'ignore' }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Ran
      }),
    )
    if (answer.exitCode !== 0) return yield* Effect.die(new Error(`jj ${args.join(' ')} exited ${answer.exitCode}: ${answer.stderr}`))

    return answer.stdout.trim()
  })

/** The tool as an operator runs it: `node tooling/fleet-lead/order-handoff.ts <packet> <key> <workspace> <mode>`. */
const runTool = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const tool = yield* path.fromFileUrl(new URL('tooling/fleet-lead/order-handoff.ts', repository))
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make(process.execPath, [tool, ...args], { cwd, env: jjEnvironment, extendEnv: true, stdin: 'ignore' }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Ran
      }),
    )
  })

/** The packet `plans.previewOrders` would answer, from the preview's own encoder and digest. */
const packetFor = (input: { readonly base: string; readonly landing: string; readonly orders: OrdersRequest['orders'] }) =>
  Effect.gen(function* () {
    const request: OrdersRequest = { version: 1, title: 'Batch R22 hand-off proof', landing: input.landing, base: input.base, orders: input.orders }
    const refusal = PlanOrders.refusalOf(request)
    if (refusal !== null) return yield* Effect.die(new Error(`the fixture packet is refused by the preview: ${refusal.message}`))
    const packet = PlanOrders.packetOf(request)
    const digest = yield* Digest.Digest
    const digestHex = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(PlanOrders.canonicalTextOf(packet)))

    return { ...packet, digest: digestHex }
  })

/** One order, with the fields a scenario does not vary filled in. */
const order = (own: ReadonlyArray<string>, overrides: Partial<OrdersRequest['orders'][number]> = {}): OrdersRequest['orders'][number] => ({
  key: 'handoff',
  itemId: 'b-handoff',
  title: 'Hand the order over',
  own,
  instructions: 'Write the owned file, then prove it with the focused check the order names.',
  agent: 'codex',
  ...overrides,
})

/** What the preview returns: the canonical packet and its digest. */
type PreviewPacket = ReturnType<typeof PlanOrders.packetOf> & { readonly digest: string }

/** Writes the packet to a scratch directory outside the workspace, as an operator would. */
const packetFile = (packet: PreviewPacket) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-packet-' })
    const file = path.join(directory, 'packet.json')
    yield* fs.writeFileString(file, JSON.stringify(packet))

    return file
  })

interface Workspace {
  readonly root: string
  readonly landing: string
  readonly baseline: string
}

/**
 * A project repository whose `main` and landing bookmark sit on one base commit, with an empty working-copy change on top:
 * the shape an operator dispatches from. Files are written into the base before it is described.
 */
const scratchWorkspace = (input: { readonly files?: Readonly<Record<string, string>> } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-handoff-' })
    const landing = 'gr9-22-reviewed-order-handoff'
    yield* jj(['git', 'init'], root)
    for (const [file, content] of Object.entries(input.files ?? { 'README.md': 'base\n' })) {
      const target = path.join(root, file)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, content)
    }
    yield* jj(['describe', '-m', 'base'], root)
    yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
    yield* jj(['bookmark', 'create', landing, '-r', '@'], root)
    const baseline = yield* jj(['log', '--no-graph', '-r', `bookmarks(exact:"${landing}")`, '-T', 'commit_id'], root)
    yield* jj(['new'], root)

    return { root, landing, baseline } satisfies Workspace
  })

/** Writes one file under the workspace root, creating its parent directories: the executor's edit stand-in. */
const write = (root: string, file: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const target = path.join(root, file)
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.writeFileString(target, content)
  })

/** Moves a file inside the workspace root: one deletion and one addition JJ reports as a rename. */
const move = (root: string, from: string, to: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(path.join(root, to)), { recursive: true })
    yield* fs.rename(path.join(root, from), path.join(root, to))
  })

/** The tool's own output contract, decoded with excess properties refused: an extra key is a bug, not a detail. */
type StartInput = typeof BacklogStartInput.Type

const decodeStartInput = Schema.decodeUnknownSync(Schema.fromJsonString(BacklogStartInput))

/** The decoded `backlog.start` input the tool printed, and the exact line count that proves it printed nothing else. */
const startInputOf = (ran: Ran): StartInput => {
  assert.strictEqual(ran.exitCode, 0, `dispatch refused: ${ran.stderr}`)
  const lines = ran.stdout.split('\n').filter(line => line !== '')
  assert.lengthOf(lines, 1, `dispatch printed more than the one input: ${ran.stdout}`)
  return decodeStartInput(lines[0] ?? '', { onExcessProperty: 'error' })
}

const live = (name: string, body: () => Effect.Effect<void, unknown, Scope.Scope | NodeServices.NodeServices | Digest.Digest>, timeout: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), Layer.merge(NodeServices.layer, Digest.layerWebCrypto))), timeout)

describe('order hand-off: dispatch from the preview packet', () => {
  live(
    'prints exactly one backlog.start input naming the landing bookmark, never the immutable base',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace()
        const orderOne = order(['tooling/fleet-lead/order-handoff.ts'], { model: 'deepseek-v4.1-flash', hostHint: 'vibe-linux' })
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [orderOne] })
        const file = yield* packetFile(packet)
        const root = yield* jj(['root'], workspace.root)

        const ran = yield* runTool([file, 'handoff', workspace.root, 'dispatch'], workspace.root)
        const input = startInputOf(ran)
        assert.deepStrictEqual(Object.keys(input), ['id', 'agent', 'model', 'project', 'base', 'instructions', 'wait'])
        assert.strictEqual(input['id'], 'b-handoff')
        assert.strictEqual(input['agent'], 'codex')
        assert.strictEqual(input['model'], 'deepseek-v4.1-flash')
        assert.strictEqual(input['base'], workspace.landing, 'the named landing bookmark is what the attempt keeps as its target')
        assert.strictEqual(input['project'], root, 'the project is the workspace the operator verified')
        assert.strictEqual(input['instructions'], orderOne.instructions)
        assert.isTrue(input['wait'], 'one blocking start is the operator’s whole dispatch step')
        assert.isFalse('host' in input, 'a hostHint is not forwarded: it would bill a slot for a turn that may run elsewhere')
        assert.strictEqual(ran.stderr, '', 'a clean dispatch says nothing on stderr')
      }),
    60_000,
  )

  live(
    'refuses a landing bookmark that moved off the packet base, and writes nothing',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace()
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        // A second commit moves the landing bookmark: the base the planner wrote the order against is no longer its tip.
        yield* write(workspace.root, 'moved.txt', 'later\n')
        yield* jj(['describe', '-m', 'later work'], workspace.root)
        const moved = yield* jj(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], workspace.root)
        yield* jj(['bookmark', 'set', workspace.landing, '-r', '@'], workspace.root)

        const ran = yield* runTool([file, 'handoff', workspace.root, 'dispatch'], workspace.root)
        assert.strictEqual(ran.exitCode, 4, 'a stale bookmark is a refused hand-off')
        assert.strictEqual(ran.stdout, '', 'a refusal prints no input')
        assert.include(ran.stderr, 'not the packet base')
        const tip = yield* jj(['log', '--no-graph', '-r', `bookmarks(exact:"${workspace.landing}")`, '-T', 'commit_id'], workspace.root)
        assert.strictEqual(tip, moved, 'the refusal moved nothing')
      }),
    60_000,
  )

  live(
    'refuses an extra path and a similarly prefixed path beside the owned file, and leaves the tree where it was',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* scratchWorkspace({ files: { 'README.md': 'base\n', 'tooling/fleet-lead/order-handoff.ts': 'old\n' } })
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        // A similarly prefixed sibling is not the owned path: exact ownership is a set, not a prefix rule.
        const stray = path.join(workspace.root, 'tooling/fleet-lead/order-handoff.ts.bak')
        yield* write(workspace.root, 'tooling/fleet-lead/order-handoff.ts.bak', 'stray\n')
        const ran = yield* runTool([file, 'handoff', workspace.root, 'dispatch'], workspace.root)
        assert.strictEqual(ran.exitCode, 4)
        assert.strictEqual(ran.stdout, '')
        assert.include(ran.stderr, 'tooling/fleet-lead/order-handoff.ts.bak')
        assert.strictEqual(yield* fs.readFileString(stray), 'stray\n', 'the refused path stays where it was, uncommitted')

        // A tracked, unowned path modified in place is refused the same way.
        yield* write(workspace.root, 'README.md', 'changed\n')
        const again = yield* runTool([file, 'handoff', workspace.root, 'dispatch'], workspace.root)
        assert.strictEqual(again.exitCode, 4)
        assert.include(again.stderr, 'README.md')
      }),
    60_000,
  )

  live(
    'refuses a packet that is not the preview’s and an order key it does not carry',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const workspace = yield* scratchWorkspace()
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        const tampered = { ...packet, orders: [{ ...packet.orders[0], instructions: 'Do something else entirely, then claim it was the preview.' }] }
        yield* fs.writeFileString(file, JSON.stringify(tampered))
        const forged = yield* runTool([file, 'handoff', workspace.root, 'dispatch'], workspace.root)
        assert.strictEqual(forged.exitCode, 3, 'a hand-edited packet is refused before anything is dispatched')
        assert.strictEqual(forged.stdout, '')
        assert.include(forged.stderr, 'does not match its digest')

        yield* fs.writeFileString(file, JSON.stringify(packet))
        const unknown = yield* runTool([file, 'other', workspace.root, 'dispatch'], workspace.root)
        assert.strictEqual(unknown.exitCode, 3)
        assert.include(unknown.stderr, 'has no order keyed "other"')
        assert.include(unknown.stderr, 'handoff', 'the refusal names the key the packet carries')
      }),
    60_000,
  )
})

/** The owning contract's own decoder: a printed input a `backlog.start` caller could not decode is not one. */
const decodeContractStart = Schema.decodeUnknownSync(Schema.fromJsonString(backlogStart.input))

/** Everything a dispatch must leave alone: the commits, the uncommitted tree and the landing bookmark's tip. */
const repositoryState = (root: string, landing: string) =>
  Effect.gen(function* () {
    const commits = yield* jj(['log', '--no-graph', '-r', 'all()', '-T', 'commit_id ++ "\\n"'], root)
    const summary = yield* jj(['diff', '--summary'], root)
    const tip = yield* jj(['log', '--no-graph', '-r', `bookmarks(exact:"${landing}")`, '-T', 'commit_id'], root)

    return { commits: commits.split('\n').sort(), summary, tip }
  })

describe('order hand-off: dispatch bound to the operator’s worker and account', () => {
  live(
    'emits one execution naming the worker, the account and the packet model, with no top-level host or model',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const workspace = yield* scratchWorkspace()
        const orderOne = order(['tooling/fleet-lead/order-handoff.ts'], { model: 'deepseek-v4.1-flash', hostHint: 'vibe-linux' })
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [orderOne] })
        const file = yield* packetFile(packet)
        const root = yield* jj(['root'], workspace.root)
        const before = yield* repositoryState(workspace.root, workspace.landing)
        const packetBefore = yield* fs.readFileString(file)

        const ran = yield* runTool([file, 'handoff', workspace.root, 'dispatch', '--worker', 'vibe-linux', '--account', 'owner-a'], workspace.root)
        const input = startInputOf(ran)
        assert.deepStrictEqual(Object.keys(input).sort(), ['agent', 'base', 'execution', 'id', 'instructions', 'project', 'wait'])
        assert.strictEqual(input['id'], 'b-handoff')
        assert.strictEqual(input['agent'], 'codex')
        assert.strictEqual(input['base'], workspace.landing)
        assert.strictEqual(input['project'], root)
        assert.isFalse('host' in input, 'the binding carries the host: a top-level host would bill a second slot')
        assert.isFalse('model' in input, 'the binding is exclusive with a top-level model')
        const execution = input['execution']
        assert.strictEqual(execution?.workerId, 'vibe-linux')
        assert.strictEqual(execution?.account, 'owner-a')
        assert.strictEqual(execution?.model, 'deepseek-v4.1-flash', 'the attempt runs the packet order’s model')
        assert.deepStrictEqual(execution === undefined ? [] : Object.keys(execution).sort(), ['account', 'model', 'workerId'])
        assert.strictEqual(ran.stderr, '', 'a clean bound dispatch says nothing on stderr')

        // The preview the tool printed decodes with the owning contract, not with this test's reading of it.
        const decoded = decodeContractStart(ran.stdout.trim(), { onExcessProperty: 'error' })
        assert.deepStrictEqual(decoded.execution, { workerId: 'vibe-linux', account: 'owner-a', model: 'deepseek-v4.1-flash' })

        // Data only: the commits, the uncommitted tree, the bookmark and the packet are exactly where they were.
        assert.deepStrictEqual(yield* repositoryState(workspace.root, workspace.landing), before, 'a bound preview mutated nothing')
        assert.strictEqual(yield* fs.readFileString(file), packetBefore, 'the packet file is untouched')
      }),
    60_000,
  )

  live(
    'leaves the model out of the execution when the order names none, keeping the local shape otherwise',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace()
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        const ran = yield* runTool([file, 'handoff', workspace.root, 'dispatch', '--worker', 'vibe-linux', '--account', 'owner-b'], workspace.root)
        const input = startInputOf(ran)
        assert.isNull(packet.orders[0]?.model ?? null, 'the fixture order carries no model')
        assert.deepStrictEqual(input['execution'], { workerId: 'vibe-linux', account: 'owner-b' })
        assert.deepStrictEqual(decodeContractStart(ran.stdout.trim(), { onExcessProperty: 'error' }).execution, {
          workerId: 'vibe-linux',
          account: 'owner-b',
        })
        assert.strictEqual(ran.stderr, '')
      }),
    60_000,
  )

  live(
    'refuses one option alone, a duplicate, an empty value and any other argument, and prints nothing',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace()
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)
        const before = yield* repositoryState(workspace.root, workspace.landing)

        const refusals: ReadonlyArray<{ readonly extra: ReadonlyArray<string>; readonly says: string }> = [
          { extra: ['--worker', 'vibe-linux'], says: '--account' },
          { extra: ['--account', 'owner-a'], says: '--worker' },
          { extra: ['--worker', 'vibe-linux', '--worker', 'vibe-mac', '--account', 'owner-a'], says: 'once' },
          { extra: ['--worker', 'vibe-linux', '--account', 'owner-a', '--account', 'owner-b'], says: 'once' },
          { extra: ['--worker', '', '--account', 'owner-a'], says: 'value' },
          { extra: ['--worker', 'vibe-linux', '--account', ''], says: 'value' },
          { extra: ['--worker', '--account', 'owner-a'], says: 'value' },
          { extra: ['--worker', 'vibe-linux', '--account', 'owner-a', '--host', 'vibe-linux'], says: '--host' },
          { extra: ['--worker', 'vibe-linux', '--account', 'owner-a', '--model', 'deepseek-v4.1-flash'], says: '--model' },
          { extra: ['vibe-linux'], says: 'only --worker' },
        ]
        for (const refusal of refusals) {
          const ran = yield* runTool([file, 'handoff', workspace.root, 'dispatch', ...refusal.extra], workspace.root)
          assert.strictEqual(ran.exitCode, 2, `${refusal.extra.join(' ')} was not a usage refusal: ${ran.stderr}`)
          assert.strictEqual(ran.stdout, '', `${refusal.extra.join(' ')} printed an input`)
          assert.include(ran.stderr, refusal.says, `the refusal for ${refusal.extra.join(' ')} does not say ${refusal.says}: ${ran.stderr}`)
        }
        assert.deepStrictEqual(yield* repositoryState(workspace.root, workspace.landing), before, 'every refusal mutated nothing')
      }),
    60_000,
  )

  live(
    'keeps the packet digest and the landing base gates with the binding on, printing no execution',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const workspace = yield* scratchWorkspace()
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        yield* fs.writeFileString(file, JSON.stringify({ ...packet, orders: [{ ...packet.orders[0], agent: 'vibe' }] }))
        const forged = yield* runTool([file, 'handoff', workspace.root, 'dispatch', '--worker', 'vibe-linux', '--account', 'owner-a'], workspace.root)
        assert.strictEqual(forged.exitCode, 3, 'a stale digest is refused before any binding is printed')
        assert.strictEqual(forged.stdout, '')
        assert.include(forged.stderr, 'does not match its digest')

        yield* fs.writeFileString(file, JSON.stringify(packet))
        yield* write(workspace.root, 'moved.txt', 'later\n')
        yield* jj(['describe', '-m', 'later work'], workspace.root)
        yield* jj(['bookmark', 'set', workspace.landing, '-r', '@'], workspace.root)
        const stale = yield* runTool([file, 'handoff', workspace.root, 'dispatch', '--worker', 'vibe-linux', '--account', 'owner-a'], workspace.root)
        assert.strictEqual(stale.exitCode, 4, 'a landing bookmark off the packet base is still refused with a binding')
        assert.strictEqual(stale.stdout, '')
        assert.include(stale.stderr, 'not the packet base')
      }),
    60_000,
  )
})

describe('order hand-off: review the changed-path inventory', () => {
  live(
    'allows only the paths the order owns, a rename keeping both sides and uncommitted edits included',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace({
          files: { 'README.md': 'base\n', 'tooling/fleet-lead/order-handoff.ts': 'old\n', 'tooling/fleet-lead/instructions.ts': 'old instructions\n' },
        })
        const own = ['tooling/fleet-lead/order-handoff.ts', 'tooling/fleet-lead/handoff.ts', 'tooling/fleet-lead/instructions.ts']
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(own)] })
        const file = yield* packetFile(packet)

        // A rename whose two sides the order owns, plus an edit the executor never committed.
        yield* move(workspace.root, 'tooling/fleet-lead/order-handoff.ts', 'tooling/fleet-lead/handoff.ts')
        yield* write(workspace.root, 'tooling/fleet-lead/instructions.ts', 'new instructions\n')

        const ran = yield* runTool([file, 'handoff', workspace.root, 'review'], workspace.root)
        assert.strictEqual(ran.exitCode, 0, `review refused: ${ran.stderr}`)
        const [verdict = ''] = ran.stdout.split('\n')
        assert.strictEqual(verdict, 'ALLOWED handoff 3', `the verdict names the order and every changed path: ${ran.stdout}`)
        assert.include(ran.stdout, 'R tooling/fleet-lead/order-handoff.ts => tooling/fleet-lead/handoff.ts')
        assert.include(ran.stdout, 'M tooling/fleet-lead/instructions.ts')
        assert.strictEqual(ran.stderr, '', 'an allowed review says nothing on stderr')
      }),
    60_000,
  )

  live(
    'refuses a renamed unowned file naming both paths, a deleted unowned file, and a merge working copy',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* scratchWorkspace({ files: { 'README.md': 'base\n', 'docs/old.md': 'old\n', 'docs/keep.md': 'keep\n' } })
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        // A rename of a file the order never owned: both the path it left and the path it arrived at are unowned.
        yield* move(workspace.root, 'docs/old.md', 'docs/new.md')
        const renamed = yield* runTool([file, 'handoff', workspace.root, 'review'], workspace.root)
        assert.strictEqual(renamed.exitCode, 4)
        assert.include(renamed.stdout, 'REFUSED handoff')
        assert.include(renamed.stdout, 'docs/old.md', 'the path the rename left is judged too')
        assert.include(renamed.stdout, 'docs/new.md')
        assert.include(renamed.stderr, 'Revert, move or commit only what the order owns')

        // A deletion is a changed path even though the file no longer exists to diff.
        yield* fs.remove(path.join(workspace.root, 'docs/keep.md'))
        const deleted = yield* runTool([file, 'handoff', workspace.root, 'review'], workspace.root)
        assert.strictEqual(deleted.exitCode, 4)
        assert.include(deleted.stdout, 'docs/keep.md')

        // A merge working copy has no single inventory: the tool refuses rather than pick a parent.
        yield* jj(['new', 'main'], workspace.root)
        yield* write(workspace.root, 'merge-side.txt', 'side\n')
        yield* jj(['describe', '-m', 'side'], workspace.root)
        yield* jj(['new', 'main', '@'], workspace.root)
        const merge = yield* runTool([file, 'handoff', workspace.root, 'review'], workspace.root)
        assert.strictEqual(merge.exitCode, 4)
        assert.include(merge.stderr, 'merge')
      }),
    60_000,
  )

  live(
    'refuses an inventory past the one order bound instead of judging a truncated one',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace()
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        // More changed paths than any one order may own (64 paths, doubled for renames): an inventory no order explains.
        yield* Effect.forEach(
          Array.from({ length: 257 }, (_, index) => index),
          index => write(workspace.root, `bulk/${index}.txt`, 'x\n'),
          {
            discard: true,
            concurrency: 8,
          },
        )
        const ran = yield* runTool([file, 'handoff', workspace.root, 'review'], workspace.root)
        assert.strictEqual(ran.exitCode, 4)
        assert.include(ran.stderr, 'past the 256')
      }),
    60_000,
  )

  live(
    'refuses a workspace that does not build on the packet base',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace()
        const other = yield* scratchWorkspace()
        const packet = yield* packetFor({ base: other.baseline, landing: other.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        const ran = yield* runTool([file, 'handoff', workspace.root, 'review'], workspace.root)
        assert.strictEqual(ran.exitCode, 4, 'another repository’s base proves nothing about this order')
        assert.include(ran.stderr, 'does not build on the packet base')
      }),
    60_000,
  )

  live(
    'judges only the attempt’s own conflicts, not another head’s in the same repository',
    () =>
      Effect.gen(function* () {
        const workspace = yield* scratchWorkspace({ files: { 'README.md': 'base\n' } })
        const packet = yield* packetFor({ base: workspace.baseline, landing: workspace.landing, orders: [order(['tooling/fleet-lead/order-handoff.ts'])] })
        const file = yield* packetFile(packet)

        // A conflicted commit on another lineage: the same JJ repository, not the attempt's ancestry.
        yield* jj(['new', 'main'], workspace.root)
        yield* write(workspace.root, 'README.md', 'one\n')
        yield* jj(['describe', '-m', 'one'], workspace.root)
        const one = yield* jj(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], workspace.root)
        yield* jj(['new', 'main'], workspace.root)
        yield* write(workspace.root, 'README.md', 'two\n')
        yield* jj(['describe', '-m', 'two'], workspace.root)
        yield* jj(['rebase', '-s', '@', '-d', one], workspace.root)
        yield* jj(['new', 'main'], workspace.root)
        yield* write(workspace.root, 'tooling/fleet-lead/order-handoff.ts', 'owned\n')

        assert.isNotEmpty(
          yield* jj(['log', '--no-graph', '-r', 'conflicts()', '-T', 'commit_id'], workspace.root),
          'the repository really has a conflicted head',
        )
        const ran = yield* runTool([file, 'handoff', workspace.root, 'review'], workspace.root)
        assert.strictEqual(ran.exitCode, 0, `an unrelated conflicted head refused the attempt: ${ran.stderr}`)
        assert.strictEqual(ran.stdout.split('\n')[0], 'ALLOWED handoff 1')
      }),
    60_000,
  )
})

/** One command, its streams and its exit code: setup, the product CLI and the tool all run through it. */
const runProcess = (argv: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(argv[0] ?? '', argv.slice(1), {
            cwd: options.cwd,
            env: { ...process.env, ...jjEnvironment, ...options.env },
            extendEnv: true,
            stdin: 'ignore',
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Ran
      }),
    )
  })

/** One product CLI one-shot on the scratch installation; a non-zero exit dies with both streams. */
const cli = (fleet: PilotFleet, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const entry = yield* path.fromFileUrl(new URL('apps/cli/src/main.ts', repository))
    const answer = yield* runProcess([process.execPath, entry, ...args], { cwd: fleet.project, env: pilotEnv(fleet) })
    if (answer.exitCode !== 0) return yield* Effect.die(new Error(`notre ${args.join(' ')} exited ${answer.exitCode}: ${answer.stderr}`))

    return answer
  })

const pilotEnv = (fleet: PilotFleet) => ({ NOTRECODE_HOME: fleet.home, PATH: `${fleet.bin}:${process.env['PATH'] ?? ''}` })

interface PilotFleet {
  readonly root: string
  readonly home: string
  readonly project: string
  readonly origin: string
  readonly bin: string
  readonly landing: string
  readonly base: string
}

/**
 * A scratch fleet: one bare git repository as the only origin, one project whose landing bookmark sits on one immutable
 * base, one installation home, and the repository's scripted Codex fixture on PATH as `codex` (no paid provider).
 */
const scratchFleet = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pilot-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const origin = path.join(root, 'origin.git')
    const bin = path.join(root, 'bin')
    yield* Effect.forEach([home, project, bin], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })

    // The temp origin: a bare repository, so the landing has somewhere real to go and no network is involved.
    yield* runProcess(['git', 'init', '--bare', '-q', origin], { cwd: root })
    yield* jj(['git', 'init'], project)
    yield* fs.writeFileString(path.join(project, 'README.md'), 'base\n')
    yield* jj(['commit', '-m', 'base'], project)
    yield* jj(['bookmark', 'create', 'main', '-r', '@-'], project)
    const landing = 'gr9-22-reviewed-order-handoff'
    yield* jj(['bookmark', 'create', landing, '-r', '@-'], project)
    yield* jj(['git', 'remote', 'add', 'origin', origin], project)
    yield* jj(['git', 'push', '-b', 'main', '-b', landing], project)
    const base = yield* jj(['log', '--no-graph', '-r', `bookmarks(exact:"${landing}")`, '-T', 'commit_id'], project)

    // One configured external runtime: the shared Codex fixture answers as `codex`, no subscription and no tokens.
    const fixture = yield* path.fromFileUrl(new URL('plugins/agent-runtimes/test/fixtures/fake-cli.mjs', repository))
    yield* fs.writeFileString(path.join(bin, 'codex'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} --fake-codex "$@"\n`)
    yield* fs.chmod(path.join(bin, 'codex'), 0o755)
    yield* fs.writeFileString(
      path.join(home, 'config.json'),
      JSON.stringify({
        plugins: {
          builtin: {
            backlog: { enabled: true },
            plans: { enabled: true },
            workspace: { enabled: true },
            reviews: { enabled: true },
            'agent-runtimes': { enabled: true },
            'integration-queue': { enabled: true, config: { remote: { name: 'origin', fetch: true, push: true } } },
          },
        },
      }),
    )

    return { root, home, project, origin, bin, landing, base } satisfies PilotFleet
  })

/** The queue's pump belongs to a long-lived runtime: `notre serve` on the scratch home is what picks a queued entry up. */
const startServe = (fleet: PilotFleet) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const entry = yield* path.fromFileUrl(new URL('apps/cli/src/main.ts', repository))
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [entry, 'serve', '--no-hot', '--port', '0'], {
        cwd: fleet.project,
        env: { ...process.env, ...pilotEnv(fleet) },
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore, Effect.andThen(child.exitCode), Effect.ignore))
    const lines = yield* Queue.unbounded<string>()
    yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(line => Queue.offer(lines, line)),
      Effect.ignore,
      Effect.forkScoped,
    )
    // Wait on the server's own URL line, not a timer: the boot is the signal.
    const ready = yield* Effect.gen(function* () {
      for (let attempt = 0; attempt < 400; attempt++) {
        const line = yield* Queue.take(lines)
        if (line.startsWith('http://')) return line
      }
      return yield* Effect.die(new Error('notre serve printed no URL'))
    })

    return ready
  })

const Started = Schema.Struct({
  item: Schema.Struct({ id: Schema.String, status: Schema.String }),
  threadId: Schema.String,
  runId: Schema.String,
  workspace: Schema.NullOr(Schema.String),
  reviewMode: Schema.String,
})

const RunDetail = Schema.Struct({
  runId: Schema.String,
  state: Schema.String,
  output: Schema.NullOr(
    Schema.Struct({
      ranOn: Schema.optionalKey(Schema.String),
      exitCode: Schema.optionalKey(Schema.Number),
    }),
  ),
})

const Entry = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  base: Schema.String,
  target: Schema.String,
  status: Schema.String,
  attempts: Schema.Int,
  runId: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
})

const decodeItem = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String, status: Schema.String })))
const decodeStarted = Schema.decodeUnknownSync(Schema.fromJsonString(Started))
const decodeRun = Schema.decodeUnknownSync(Schema.fromJsonString(RunDetail))
const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(Entry))
const decodeEntries = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Entry)))
const decodePacket = Schema.decodeUnknownSync(Schema.fromJsonString(HandoffPacket))

describe('order hand-off: one planner-executor-queue run on a scratch fleet', () => {
  it.live(
    'dispatches the reviewed order through backlog.start, judges the hand-back, and lands it on the temp origin',
    () =>
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const fleet = yield* scratchFleet()

            const item = decodeItem((yield* cli(fleet, ['backlog', 'create', '--title', 'Pilot one reviewed order', '--status', 'todo', '--json'])).stdout)
            assert.strictEqual(item.status, 'todo')

            // 1. The planner's packet: the canonical packet, its digest and one order naming the item, the file and a host hint.
            const request = {
              version: 1,
              title: 'Pilot batch R22',
              landing: fleet.landing,
              base: fleet.base,
              orders: [
                {
                  key: 'pilot',
                  itemId: item.id,
                  title: 'Pilot one reviewed order',
                  own: ['tooling/fleet-lead/order-handoff.ts'],
                  instructions: 'Write tooling/fleet-lead/order-handoff.ts, then prove it with the focused check the order names.',
                  agent: 'codex',
                  hostHint: 'vibe-linux',
                },
              ],
            }
            const preview = yield* cli(fleet, ['plans', 'preview-orders', '--input', JSON.stringify(request), '--json'])
            const packet = decodePacket(preview.stdout)
            assert.strictEqual(packet.count, 1)
            assert.strictEqual(packet.base, fleet.base)
            assert.strictEqual(packet.orders[0]?.hostHint, 'vibe-linux')
            const packetPath = path.join(fleet.root, 'packet.json')
            yield* fs.writeFileString(packetPath, preview.stdout)

            // 2. Dispatch: one typed backlog.start input, on the dedicated landing bookmark, never the immutable hash.
            const dispatched = yield* runTool([packetPath, 'pilot', fleet.project, 'dispatch'], fleet.project)
            const input = startInputOf(dispatched)
            assert.strictEqual(input['id'], item.id)
            assert.strictEqual(input['base'], fleet.landing)
            assert.strictEqual(input['project'], yield* jj(['root'], fleet.project))
            assert.isFalse('host' in input, 'the host hint never becomes a placement claim')

            // 3. backlog.start stays authoritative: it claims the item, makes the thread and its workspace, and runs the turn.
            const started = decodeStarted((yield* cli(fleet, ['backlog', 'start', '--input', JSON.stringify(input), '--json'])).stdout)
            assert.strictEqual(started.item.id, item.id)
            assert.strictEqual(started.item.status, 'doing')
            assert.isNotNull(started.workspace, 'backlog.start created the attempt workspace')
            const workspace = started.workspace ?? ''

            // 4. The run's actual worker, not the packet's hint: the fixture ran locally, on this machine.
            const run = decodeRun((yield* cli(fleet, ['runs', 'get', started.runId, '--json'])).stdout)
            assert.strictEqual(run.state, 'completed')
            assert.strictEqual(run.output?.ranOn, 'local', 'the attempt records where it ran')
            assert.notStrictEqual(run.output?.ranOn, packet.orders[0]?.hostHint, 'a matching hostHint is not proof of placement')

            // 5. Hand-back: the real inventory against the planned base, and only the order's own path may have changed.
            yield* write(workspace, 'tooling/fleet-lead/order-handoff.ts', 'export const pilot = true\n')
            yield* write(workspace, 'tooling/fleet-lead/stray.ts', 'not mine\n')
            const refusedReview = yield* runTool([packetPath, 'pilot', workspace, 'review'], workspace)
            assert.strictEqual(refusedReview.exitCode, 4, 'an unowned result path refuses the hand-back')
            assert.include(refusedReview.stdout, 'tooling/fleet-lead/stray.ts')
            yield* fs.remove(path.join(workspace, 'tooling/fleet-lead/stray.ts'))
            const reviewVerdict = yield* runTool([packetPath, 'pilot', workspace, 'review'], workspace)
            assert.strictEqual(reviewVerdict.exitCode, 0, `the reviewed hand-back was refused: ${reviewVerdict.stderr}`)
            assert.strictEqual(reviewVerdict.stdout.split('\n')[0], 'ALLOWED pilot 1')
            // A verdict, not an enqueue: nothing is queued until the operator asks.
            assert.deepStrictEqual(decodeEntries((yield* cli(fleet, ['integrations', 'list', '--thread', started.threadId, '--json'])).stdout), [])

            // 6. The operator's enqueue, then the landing on the dedicated bookmark, pumped by the long-lived runtime.
            yield* startServe(fleet)
            const receipt = decodeEntry((yield* cli(fleet, ['integrations', 'enqueue', started.threadId, '--json'])).stdout)
            assert.strictEqual(receipt.thread, started.threadId)
            assert.strictEqual(receipt.base, fleet.landing, 'the queue lands the bookmark the order was dispatched onto')
            assert.strictEqual(receipt.target, `${yield* jj(['root'], fleet.project)}#${fleet.landing}`)
            assert.include(['queued', 'running', 'landed'], receipt.status)

            const landed = yield* Effect.gen(function* () {
              for (let attempt = 0; attempt < 120; attempt++) {
                const entries = decodeEntries((yield* cli(fleet, ['integrations', 'list', '--thread', started.threadId, '--json'])).stdout)
                const entry = entries.find(candidate => candidate.id === receipt.id)
                if (entry !== undefined && ['landed', 'refused', 'failed', 'conflicted', 'cancelled', 'skipped'].includes(entry.status)) return entry
                // No sleep: each observation is a fresh one-shot boot against the installation, which paces the loop.
              }
              return yield* Effect.die(new Error('the scratch queue never settled the entry'))
            }).pipe(Effect.timeout('90 seconds'))
            assert.strictEqual(landed.status, 'landed', `the entry did not land: ${landed.note ?? ''}`)
            assert.isNotNull(landed.runId, 'the landing ran as a durable run')

            // 7. The temp origin moved on the landing bookmark only, and carries the reviewed file.
            const tip = yield* runProcess(['git', '--git-dir', fleet.origin, 'log', '-1', '--format=%H', fleet.landing], { cwd: fleet.root })
            assert.notStrictEqual(tip.stdout.trim(), fleet.base, 'the landing advanced the bookmark')
            const file = yield* runProcess(['git', '--git-dir', fleet.origin, 'show', `${fleet.landing}:tooling/fleet-lead/order-handoff.ts`], {
              cwd: fleet.root,
            })
            assert.strictEqual(file.stdout, 'export const pilot = true\n')
            const main = yield* runProcess(['git', '--git-dir', fleet.origin, 'log', '-1', '--format=%H', 'main'], { cwd: fleet.root })
            assert.strictEqual(main.stdout.trim(), fleet.base, 'main never moved: the order landed on its own named bookmark')
          }),
          Layer.merge(NodeServices.layer, Digest.layerWebCrypto),
        ),
      ),
    180_000,
  )
})
