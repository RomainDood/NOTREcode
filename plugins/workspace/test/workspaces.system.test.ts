import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Fiber, FileSystem, Path } from 'effect'
import {
  workspacesBase,
  workspacesChanges,
  workspacesCreate,
  workspacesGet,
  workspacesForgeInspection,
  workspacesIntegrate,
  workspacesList,
  workspacesRemove,
  workspacesRepairBase,
  workspacesSnapshot,
  workspacesStack,
  workspacesStackLand,
  workspacesStatus,
} from '../src/contracts.ts'
import { asThread, autoWorkspaceKernel, conflictMain, executable, initRepo, installationRoot, publishOrigin, services, workspaceKernel } from './harness.ts'
import { threadsArchiveHolds } from '@notrecode/threads/contracts'

describe.concurrent('jj thread workspaces', () => {
  it.live(
    'an interrupted first creation leaves no stray registration, so the next create succeeds',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped()
        const target = path.join(`${root}-threads`, 'thread-cut')
        const marker = path.join(scratch, 'added')
        const wrapper = path.join(scratch, 'jj-wrapper')
        const jj = yield* executable('jj')
        // Holds after `jj workspace add` committed, so the test interrupts between the worktree and its record.
        yield* fs.writeFileString(
          wrapper,
          `#!/bin/sh\n"${jj}" "$@"\nstatus=$?\nif [ "$status" -eq 0 ]; then\n  case " $* " in\n    *" workspace add "*) touch "${marker}"; sleep 1 ;;\n  esac\nfi\nexit $status\n`,
        )
        yield* fs.chmod(wrapper, 0o755)
        const kernel = yield* workspaceKernel({ command: wrapper })
        const creating = yield* kernel.invoke(workspacesCreate, { thread: 'cut', project: root }).pipe(Effect.forkChild)
        while (!(yield* fs.exists(marker))) yield* Effect.yieldNow
        assert.isTrue(yield* fs.exists(target), 'the jj workspace directory exists when the request is interrupted')
        yield* Fiber.interrupt(creating)

        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'cut', project: root })
        assert.strictEqual(workspace.path, target)
        assert.lengthOf(yield* kernel.invoke(workspacesList, { project: root }), 1)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a clean stray jj workspace with no record is reclaimed, then the workspace is created',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const target = path.join(`${root}-threads`, 'thread-stray')
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* jj.text(['workspace', 'add', target, '--name', 'thread-stray'], { cwd: root })

        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'stray', project: root })
        assert.strictEqual(workspace.path, target)
        assert.lengthOf(yield* kernel.invoke(workspacesList, { project: root }), 1)
        const listed = yield* jj.text(['workspace', 'list', '-T', 'name ++ "\\t" ++ root ++ "\\n"'], { cwd: root })
        const matches = listed.split('\n').filter(line => line.startsWith('thread-stray\t'))
        assert.lengthOf(matches, 1, 'the stray registration is replaced by the recorded workspace')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a stray jj workspace that holds changes is refused with the folder named and nothing is deleted',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const target = path.join(`${root}-threads`, 'thread-dirty')
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* jj.text(['workspace', 'add', target, '--name', 'thread-dirty'], { cwd: root })
        yield* fs.writeFileString(path.join(target, 'README.md'), 'stray work\n')

        const error = yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 'dirty', project: root }))
        assert.strictEqual(error._tag, 'WorkspaceExists')
        if (error._tag === 'WorkspaceExists') {
          assert.strictEqual(error.path, target)
          assert.include(error.hint, target)
          assert.match(error.hint, /inspect/iu)
          assert.match(error.hint, /remove/iu)
        }
        assert.isTrue(yield* fs.exists(path.join(target, 'README.md')), 'the stray work is left in place')
        assert.lengthOf(yield* kernel.invoke(workspacesList, { project: root }), 0)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a base bookmark conflicted along one line is settled forward and the workspace is created',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const newest = yield* conflictMain(root, jj, false)
        const kernel = yield* workspaceKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'ff', project: root })
        assert.strictEqual(workspace.base, 'main')
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root }), newest)
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: workspace.path }), newest)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a base bookmark conflicted across lines with no remote settles to its newest head and creates the workspace',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        yield* conflictMain(root, jj, true)
        const kernel = yield* workspaceKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'sideways', project: root })
        assert.strictEqual(workspace.base, 'main')
        const head = yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root })
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: workspace.path }), head)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a base bookmark conflicted across lines with origin starts from origin, leaves local main alone, and one press repairs it',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const originCommit = yield* publishOrigin({ root, jj })
        yield* conflictMain(root, jj, true)
        const kernel = yield* workspaceKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'origin-conflict', project: root })
        assert.strictEqual(workspace.base, 'main@origin')
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: workspace.path }), originCommit)
        assert.include(yield* jj.text(['bookmark', 'list', 'main'], { cwd: root }), 'conflicted', 'creating a workspace leaves local main untouched')
        const notice = yield* kernel.invoke(workspacesBase, { thread: 'origin-conflict' })
        assert.strictEqual(notice.state, 'conflicted')
        assert.strictEqual(notice.base, 'main')
        assert.strictEqual(notice.remote, 'main@origin')
        assert.strictEqual(notice.startedFrom, 'main@origin')
        const repaired = yield* kernel.invoke(workspacesRepairBase, { thread: 'origin-conflict', project: root })
        assert.isTrue(repaired.repaired)
        assert.isAbove(repaired.backedUp.length, 0, 'local-only commits are preserved under keep/ bookmarks')
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root }), originCommit)
        assert.strictEqual((yield* kernel.invoke(workspacesBase, { thread: 'origin-conflict' })).state, 'clean')
        assert.include(yield* jj.text(['bookmark', 'list'], { cwd: root }), 'keep/main-')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a local main ahead of origin starts the workspace from origin, reports it, and repairs with a backup',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const originCommit = yield* publishOrigin({ root, jj })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.writeFileString(path.join(root, 'local.txt'), 'local work\n')
        yield* jj.text(['describe', '-m', 'local unpushed'], { cwd: root })
        const localCommit = yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const kernel = yield* workspaceKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'ahead', project: root })
        assert.strictEqual(workspace.base, 'main@origin')
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: workspace.path }), originCommit)
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root }), localCommit)
        const notice = yield* kernel.invoke(workspacesBase, { thread: 'ahead' })
        assert.strictEqual(notice.state, 'ahead')
        assert.strictEqual(notice.base, 'main')
        assert.strictEqual(notice.remote, 'main@origin')
        assert.strictEqual(notice.startedFrom, 'main@origin')
        assert.strictEqual(notice.ahead, 1)
        const repaired = yield* kernel.invoke(workspacesRepairBase, { thread: 'ahead', project: root })
        assert.isTrue(repaired.repaired)
        assert.deepStrictEqual(repaired.backedUp, [`keep/main-${localCommit.slice(0, 12)}`])
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root }), originCommit)
        assert.strictEqual(
          yield* jj.text(['log', '--no-graph', '-r', repaired.backedUp[0] ?? '', '-T', 'commit_id'], { cwd: root }),
          localCommit,
          'the backup keeps the unpushed commit',
        )
        assert.strictEqual((yield* kernel.invoke(workspacesBase, { thread: 'ahead' })).state, 'clean')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a workspace started from main@origin integrates and stacks onto local main',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        yield* publishOrigin({ root, jj })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.writeFileString(path.join(root, 'local.txt'), 'local work\n')
        yield* jj.text(['describe', '-m', 'local unpushed'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const kernel = yield* workspaceKernel()
        const first = yield* kernel.invoke(workspacesCreate, { thread: 'fallback', project: root })
        assert.strictEqual(first.base, 'main@origin')
        yield* fs.writeFileString(path.join(first.path, 'work.txt'), 'work\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'fallback', message: 'fallback work' })
        const integrated = yield* kernel.invoke(workspacesIntegrate, { thread: 'fallback' })
        assert.lengthOf(integrated.conflicts, 0)
        assert.isTrue(integrated.baseAdvanced)
        assert.strictEqual(integrated.base, 'main')
        assert.isAbove((yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root })).length, 0)

        const second = yield* kernel.invoke(workspacesCreate, { thread: 'fallback-stack', project: root })
        assert.strictEqual(second.base, 'main@origin')
        yield* fs.writeFileString(path.join(second.path, 'stack.txt'), 'stack\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'fallback-stack', message: 'stack work' })
        const stacked = yield* kernel.invoke(workspacesStack, { bookmark: 'scratch-fallback', units: [{ thread: 'fallback-stack' }] })
        assert.strictEqual(stacked.base, 'main')
        assert.isNotNull(stacked.topChangeId)
        const landed = yield* kernel.invoke(workspacesStackLand, {
          thread: 'fallback-stack',
          revision: stacked.topChangeId ?? '',
        })
        assert.isTrue(landed.baseAdvanced)
        assert.strictEqual(landed.base, 'main')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'work the land queue rewrote into main is landed: no hold, and remove needs no force; unlanded work stays pending',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* autoWorkspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const landed = yield* kernel.invoke(workspacesCreate, { thread: 'landed', project: root })
        const unlanded = yield* kernel.invoke(workspacesCreate, { thread: 'unlanded', project: root })
        yield* fs.writeFileString(path.join(landed.path, 'feature.txt'), 'work\n')
        yield* fs.writeFileString(path.join(landed.path, 'README.md'), 'thread readme\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'landed', message: 'feature work' })
        yield* fs.writeFileString(path.join(unlanded.path, 'other.txt'), 'other\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'unlanded', message: 'other work' })

        // The queue lands a squashed copy under a new commit id, beside an unrelated change, and main moves to it.
        yield* fs.writeFileString(path.join(root, 'feature.txt'), 'work\n')
        yield* fs.writeFileString(path.join(root, 'README.md'), 'thread readme\n')
        yield* fs.writeFileString(path.join(root, 'unrelated.txt'), 'unrelated\n')
        yield* jj.text(['describe', '-m', 'feat: feature work (#1)'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const stillAbove = yield* jj.log('main..@', { cwd: landed.path })
        assert.isTrue(
          stillAbove.some(revision => revision.description.includes('feature work')),
          'the landed revision is still not an ancestor of main',
        )

        assert.deepStrictEqual((yield* kernel.invoke(threadsArchiveHolds, { thread: 'landed' })).holds, [], 'landed content releases the thread')
        assert.deepStrictEqual(
          (yield* kernel.invoke(threadsArchiveHolds, { thread: 'unlanded' })).holds.map(hold => hold.by),
          ['workspace'],
        )
        const blocked = yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 'unlanded', confirm: true }))
        assert.strictEqual(blocked._tag, 'WorkspaceHasChanges')

        // An edit after the landing is pending again.
        yield* fs.writeFileString(path.join(landed.path, 'feature.txt'), 'more work\n')
        assert.deepStrictEqual(
          (yield* kernel.invoke(threadsArchiveHolds, { thread: 'landed' })).holds.map(hold => hold.by),
          ['workspace'],
        )
        yield* fs.writeFileString(path.join(landed.path, 'feature.txt'), 'work\n')
        yield* kernel.invoke(workspacesRemove, { thread: 'landed', confirm: true })
        assert.isFalse(yield* fs.exists(landed.path))
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'unlanded revisions hold the thread out of auto-archive until they are integrated',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* autoWorkspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'held', project: root })
        assert.deepStrictEqual((yield* kernel.invoke(threadsArchiveHolds, { thread: 'held' })).holds, [], 'an empty workspace holds nothing')
        yield* fs.writeFileString(path.join(workspace.path, 'feature.txt'), 'work\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 'held', message: 'feature work' })
        const held = (yield* kernel.invoke(threadsArchiveHolds, { thread: 'held' })).holds
        assert.deepStrictEqual(
          held.map(hold => hold.by),
          ['workspace'],
        )
        assert.include(held[0]?.hint ?? '', 'workspaces.integrate')
        yield* kernel.invoke(workspacesIntegrate, { thread: 'held' })
        assert.deepStrictEqual((yield* kernel.invoke(threadsArchiveHolds, { thread: 'held' })).holds, [], 'landed work releases the thread')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'inspects JJ origin and working copy without publishing',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* jj.text(['git', 'remote', 'add', 'origin', 'git@github.com:example/project.git'], { cwd: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'forge', project: root })
        const clean = yield* kernel.invoke(workspacesForgeInspection, { thread: 'forge' })
        assert.isTrue(clean.supported)
        assert.isTrue(clean.clean)
        assert.strictEqual(clean.owner, 'example')
        assert.strictEqual(clean.repo, 'project')
        yield* fs.writeFileString(path.join(workspace.path, 'dirty.txt'), 'dirty')
        assert.isFalse((yield* kernel.invoke(workspacesForgeInspection, { thread: 'forge' })).clean)
      }).pipe(Effect.provide(services)),
    30_000,
  )
  it.live(
    'a thread workspace lives beside the project; snapshot and status report its revision, and workspace.root points at it',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root }).pipe(withInvocation(asThread('t1')))
        assert.strictEqual(workspace.project, root)
        assert.strictEqual(workspace.name, 'thread-t1')
        assert.strictEqual(workspace.base, 'main')
        assert.strictEqual(workspace.path, path.join(path.dirname(root), `${path.basename(root)}-threads`, 'thread-t1'))
        assert.isTrue(yield* fs.exists(workspace.path))

        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'thread work\n')
        const snapshot = yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'thread work' }).pipe(withInvocation(asThread('t1')))
        assert.strictEqual(snapshot.description, 'thread work')

        const status = yield* kernel.invoke(workspacesStatus, { thread: 't1' })
        assert.deepInclude(
          status.revisions.find(revision => revision.changeId === snapshot.changeId),
          {
            description: 'thread work',
            empty: false,
            conflicted: false,
          },
        )
        assert.match(status.status, /Working copy/u)
        // VS Code's Changes list: every file the workspace changed against its base, by status.
        assert.deepStrictEqual(status.files, [{ path: 'work.txt', status: 'added', additions: null, deletions: null }])

        assert.deepStrictEqual(yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(asThread('t1'))), { root: workspace.path })
        assert.deepStrictEqual(yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(asThread('t2'))), { root: installationRoot })
        assert.strictEqual((yield* kernel.invoke(workspacesGet, { thread: 't1' })).path, workspace.path)
        assert.deepStrictEqual(
          (yield* kernel.invoke(workspacesList, { project: root })).map(entry => entry.thread),
          ['t1'],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'integrate rebases the workspace onto main, advances main and is up to date afterwards',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'thread work\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'thread work' })

        const integrated = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isFalse(integrated.upToDate)
        assert.lengthOf(integrated.conflicts, 0)
        assert.isTrue(integrated.baseAdvanced)
        assert.isNull(integrated.note)
        const head = integrated.revisions.at(0)?.changeId
        assert.isString(head)
        assert.strictEqual(yield* jj.changeId('main', { cwd: root }), head)

        const again = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isTrue(again.upToDate)
        assert.isFalse(again.baseAdvanced)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'revisions main already holds under new commit ids are not counted or landed again; work stacked on them still is',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'a.txt'), 'a\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: a' })
        yield* fs.writeFileString(path.join(workspace.path, 'b.txt'), 'b\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: b' })
        // The land queue lands copies: the same descriptions and changes on main, under new commit ids.
        yield* jj.text(['new', 'main', '-m', 'feat: a'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'a\n')
        yield* jj.text(['new', '-m', 'feat: b'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'b.txt'), 'b\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const mainCommit = yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root })

        const landed = yield* kernel.invoke(workspacesStatus, { thread: 't1' })
        assert.deepStrictEqual(
          landed.revisions.filter(revision => !revision.empty),
          [],
          'landed copies are not left to land',
        )
        assert.strictEqual((yield* kernel.invoke(workspacesChanges, { thread: 't1' })).ahead, 0)
        const integrated = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isTrue(integrated.upToDate)
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root }), mainCommit, 'main is not moved')

        yield* fs.writeFileString(path.join(workspace.path, 'c.txt'), 'c\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: c' })
        const stacked = yield* kernel.invoke(workspacesStatus, { thread: 't1' })
        assert.deepStrictEqual(
          stacked.revisions.filter(revision => !revision.empty).map(revision => revision.description),
          ['feat: c'],
        )
        const landedC = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isTrue(landedC.baseAdvanced)
        assert.deepStrictEqual(
          (yield* jj.text(['log', '--no-graph', '-r', '::main ~ root()', '-T', 'description.first_line() ++ "\\n"'], { cwd: root })).split('\n'),
          ['feat: c', 'feat: b', 'feat: a', 'base'],
          'the copies are not landed a second time',
        )
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'a revision whose title main holds with a different change is still left to land',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'a.txt'), 'thread\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: a' })
        // main lands another change under the same title: the thread's work is not on main.
        yield* jj.text(['new', 'main', '-m', 'feat: a'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'main\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })

        const status = yield* kernel.invoke(workspacesStatus, { thread: 't1' })
        assert.deepStrictEqual(
          status.revisions.filter(revision => !revision.empty).map(revision => revision.description),
          ['feat: a'],
        )
        assert.strictEqual((yield* kernel.invoke(workspacesChanges, { thread: 't1' })).ahead, 1)
        assert.isFalse((yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })).upToDate)
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    "stack lands threads whose repository makes other workspaces' working copies immutable",
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* jj.text(['config', 'set', '--repo', 'revset-aliases."immutable_heads()"', 'builtin_immutable_heads() | (working_copies() ~ @)'], { cwd: root })
        const snapshots = yield* Effect.forEach(
          ['s1', 's2'],
          thread =>
            Effect.gen(function* () {
              const workspace = yield* kernel.invoke(workspacesCreate, { thread, project: root })
              yield* fs.writeFileString(path.join(workspace.path, `${thread}.txt`), `${thread}\n`)
              return yield* kernel.invoke(workspacesSnapshot, { thread, message: `feat: ${thread}` })
            }),
          { concurrency: 1 },
        )

        const stacked = yield* kernel.invoke(workspacesStack, { bookmark: 'stack/immutable', units: [{ thread: 's1' }, { thread: 's2' }] })
        assert.deepStrictEqual(
          stacked.units.map(unit => unit.conflicts.length),
          [0, 0],
        )
        assert.strictEqual(stacked.topChangeId, snapshots[1]?.changeId)
        assert.strictEqual(yield* jj.changeId('stack/immutable-', { cwd: root }), snapshots[0]?.changeId)
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    "a failed integrate says jj's own first error line and the one step that fixes it",
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The owner's repository: another workspace's working copy is immutable, so a revision one is parked on cannot move.
        yield* jj.text(['config', 'set', '--repo', 'revset-aliases."immutable_heads()"', 'builtin_immutable_heads() | (working_copies() ~ @)'], { cwd: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'work\n')
        const snapshot = yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: work' })
        const parked = `${root}-parked`
        yield* Effect.addFinalizer(() => fs.remove(parked, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'parked', '-r', snapshot.changeId, parked], { cwd: root })

        const failed = yield* Effect.flip(kernel.invoke(workspacesIntegrate, { thread: 't1' }))
        assert.strictEqual(failed._tag, 'JjCommandFailed')
        if (failed._tag !== 'JjCommandFailed') return
        assert.strictEqual(failed.kind, 'immutable')
        assert.match(failed.message ?? '', /^Commit [0-9a-f]+ is immutable/u)
        assert.include(failed.hint, 'jj workspace list')
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    "integrate lands a thread whose repository makes other workspaces' working copies immutable",
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* jj.text(['config', 'set', '--repo', 'revset-aliases."immutable_heads()"', 'builtin_immutable_heads() | (working_copies() ~ @)'], { cwd: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'work\n')
        const snapshot = yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: work' })

        const integrated = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isTrue(integrated.baseAdvanced)
        assert.strictEqual(yield* jj.changeId('main-', { cwd: root }), snapshot.changeId)
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'a conflicting change is reported and leaves main alone; remove needs confirm and refuses unintegrated work',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'README.md'), 'thread\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'thread edit' })

        // main moves ahead with its own edit to the same file, so the rebase cannot be clean.
        yield* fs.writeFileString(path.join(root, 'README.md'), 'main\n')
        yield* jj.text(['describe', '-m', 'main edit'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        const mainChangeId = yield* jj.changeId('main', { cwd: root })
        yield* jj.text(['new'], { cwd: root })

        const integrated = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isAtLeast(integrated.conflicts.length, 1)
        assert.isFalse(integrated.baseAdvanced)
        assert.isNotNull(integrated.note)
        assert.strictEqual(yield* jj.changeId('main', { cwd: root }), mainChangeId)

        assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded(workspacesRemove.id, { thread: 't1', confirm: false })))._tag, 'InvalidInput')
        const blocked = yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true }))
        assert.strictEqual(blocked._tag, 'WorkspaceHasChanges')
        if (blocked._tag === 'WorkspaceHasChanges') assert.isTrue(blocked.changed.some(line => line.includes('thread edit')))
        assert.isTrue(yield* fs.exists(workspace.path))

        const removed = yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true })
        assert.strictEqual(removed.path, workspace.path)
        assert.isFalse(yield* fs.exists(workspace.path))
        assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: 't1' })))._tag, 'WorkspaceNotFound')
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    "integrate reports only the conflicts the thread's own revisions left, not another thread's",
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const first = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        const second = yield* kernel.invoke(workspacesCreate, { thread: 't2', project: root })
        const third = yield* kernel.invoke(workspacesCreate, { thread: 't3', project: root })
        yield* fs.writeFileString(path.join(first.path, 'README.md'), 'first\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'first edit' })
        yield* fs.writeFileString(path.join(second.path, 'README.md'), 'second\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't2', message: 'second edit' })
        yield* fs.writeFileString(path.join(third.path, 'c.txt'), 'clean\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't3', message: 'clean edit' })

        const landed = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isTrue(landed.baseAdvanced)

        // t2 edits the file t1 landed: its own rebase conflicts.
        const conflicted = yield* kernel.invoke(workspacesIntegrate, { thread: 't2' })
        assert.isAtLeast(conflicted.conflicts.length, 1)
        assert.isFalse(conflicted.baseAdvanced)

        // t3 only adds a file: t2's conflict is not its own and must not be reported, nor park it.
        const clean = yield* kernel.invoke(workspacesIntegrate, { thread: 't3' })
        assert.deepStrictEqual(clean.conflicts, [])
        assert.isTrue(clean.baseAdvanced)
        assert.strictEqual(yield* jj.changeId('main', { cwd: root }), clean.revisions.at(0)?.changeId)
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'integrate with land false rebases and stops, then lands with expectedBaseCommits or refuses a base that moved',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const first = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        const second = yield* kernel.invoke(workspacesCreate, { thread: 't2', project: root })
        yield* fs.writeFileString(path.join(first.path, 'a.txt'), 'landed\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'land a.txt' })
        yield* fs.writeFileString(path.join(second.path, 'b.txt'), 'pending\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't2', message: 'add b.txt' })
        const landed = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
        assert.isTrue(landed.baseAdvanced)
        const mainAfterFirst = yield* jj.changeId('main', { cwd: root })
        assert.strictEqual(mainAfterFirst, landed.revisions.at(0)?.changeId)

        const rebasedOnly = yield* kernel.invoke(workspacesIntegrate, { thread: 't2', land: false })
        assert.isFalse(rebasedOnly.baseAdvanced)
        assert.isFalse(rebasedOnly.upToDate)
        assert.deepStrictEqual(rebasedOnly.conflicts, [])
        assert.isNull(rebasedOnly.note)
        // The base stayed where it was, and the thread's files were refreshed so checks read the rebased tree.
        assert.strictEqual(yield* jj.changeId('main', { cwd: root }), mainAfterFirst)
        assert.isTrue(yield* fs.exists(path.join(second.path, 'a.txt')), 'workspace update-stale refreshed the thread workspace')
        assert.deepStrictEqual(Object.keys(rebasedOnly.baseCommits), [path.basename(root)])
        assert.strictEqual(rebasedOnly.baseCommits[path.basename(root)], yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root }))

        const expectedBaseCommits = rebasedOnly.baseCommits
        const landedSecond = yield* kernel.invoke(workspacesIntegrate, { thread: 't2', expectedBaseCommits })
        assert.isTrue(landedSecond.baseAdvanced)
        assert.isFalse(landedSecond.baseMoved)

        // A third thread read its base, then main moved by hand.
        const third = yield* kernel.invoke(workspacesCreate, { thread: 't3', project: root })
        yield* fs.writeFileString(path.join(third.path, 'c.txt'), 'stale\n')
        yield* kernel.invoke(workspacesSnapshot, { thread: 't3', message: 'add c.txt' })
        const staleBaseCommit = yield* jj.text(['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], { cwd: root })
        // A new change directly on top of main, so moving the bookmark is a forward move.
        yield* jj.text(['new', 'main'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'moved.txt'), 'moved\n')
        yield* jj.text(['describe', '-m', 'main moved by hand'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        const movedMain = yield* jj.changeId('main', { cwd: root })
        yield* jj.text(['new'], { cwd: root })

        const refused = yield* kernel.invoke(workspacesIntegrate, { thread: 't3', expectedBaseCommits: { [path.basename(root)]: staleBaseCommit } })
        assert.isTrue(refused.baseMoved)
        assert.isFalse(refused.baseAdvanced)
        assert.strictEqual(yield* jj.changeId('main', { cwd: root }), movedMain)
        assert.match(refused.note ?? '', /moved since the rebase/u)
      }).pipe(Effect.provide(services)),
    45_000,
  )

  it.live(
    'snapshot and integrate stamp the same trailer once, however many times they run',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const trailers = [{ key: 'Notrecode-Thread', value: 'notre://k/thread/t' }]
        const count = (description: string) => description.split('\n').filter(line => line === 'Notrecode-Thread: notre://k/thread/t').length
        const descriptionOf = (revset: string) => jj.text(['log', '--no-graph', '-r', revset, '-T', 'description'], { cwd: root })

        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'thread work\n')
        const snapshot = yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: thread work', trailers })
        assert.strictEqual(snapshot.description, 'feat: thread work\n\nNotrecode-Thread: notre://k/thread/t')
        assert.strictEqual(count(yield* descriptionOf(snapshot.changeId)), 1)

        const integrated = yield* kernel.invoke(workspacesIntegrate, { thread: 't1', trailers })
        assert.isTrue(integrated.baseAdvanced)
        assert.include(
          integrated.revisions.map(revision => revision.changeId),
          snapshot.changeId,
        )
        assert.strictEqual(count(yield* descriptionOf(snapshot.changeId)), 1)

        const again = yield* kernel.invoke(workspacesIntegrate, { thread: 't1', trailers })
        assert.isTrue(again.upToDate)
        assert.strictEqual(count(yield* descriptionOf(snapshot.changeId)), 1)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'integrate stamps a snapshot that carried no trailer, and a second integrate keeps exactly one line',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const trailers = [{ key: 'Notrecode-Thread', value: 'notre://k/thread/t' }]
        const count = (description: string) => description.split('\n').filter(line => line === 'Notrecode-Thread: notre://k/thread/t').length
        const descriptionOf = (revset: string) => jj.text(['log', '--no-graph', '-r', revset, '-T', 'description'], { cwd: root })

        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'thread work\n')
        const snapshot = yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'feat: thread work' })
        assert.strictEqual(count(yield* descriptionOf(snapshot.changeId)), 0)

        const rebased = yield* kernel.invoke(workspacesIntegrate, { thread: 't1', land: false, trailers })
        assert.isFalse(rebased.baseAdvanced)
        assert.include(
          rebased.revisions.map(revision => revision.changeId),
          snapshot.changeId,
        )
        assert.strictEqual(count(yield* descriptionOf(snapshot.changeId)), 1)

        yield* kernel.invoke(workspacesIntegrate, { thread: 't1', land: false, trailers })
        assert.strictEqual(count(yield* descriptionOf(snapshot.changeId)), 1)

        const landed = yield* kernel.invoke(workspacesIntegrate, { thread: 't1', trailers })
        assert.isTrue(landed.baseAdvanced)
        assert.strictEqual(count(yield* descriptionOf(snapshot.changeId)), 1)
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
