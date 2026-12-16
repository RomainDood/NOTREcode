import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { withInvocation } from '@notrecode/kernel/invocation'
import { ModelsConfig } from '@notrecode/models'
import { messagesSend, threadsCreate, threadsList, threadsTree } from '@notrecode/threads/contracts'
import { Effect, Exit, FileSystem, Layer } from 'effect'
import { workspacesGet, workspacesStartDefault, workspacesStartOptions, workspacesStartThread } from '../src/contracts.ts'
import { agentWorkspaceKernel, autoWorkspaceKernel, conflictMain, initGitRepo, initRepo, publishOrigin, services } from './harness.ts'

describe.concurrent('new-thread start options', () => {
  it.live(
    'a jj project offers its bookmarks, defaults to the folder and remembers a new workspace',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        yield* jj.text(['bookmark', 'create', 'feature', '-r', '@-'], { cwd: root })
        const kernel = yield* autoWorkspaceKernel()
        const first = yield* kernel.invoke(workspacesStartOptions, { project: root })
        assert.strictEqual(first.vcs, 'jj')
        assert.strictEqual(first.mode, 'folder')
        assert.strictEqual(first.base, 'main')
        assert.deepStrictEqual(first.bases.map(entry => entry.base).sort(), ['feature', 'main'])
        assert.strictEqual(first.bases[0]?.base, 'main', 'the default base leads the list')
        yield* kernel.invoke(workspacesStartDefault, { project: root, mode: 'workspace', base: 'feature' })
        const remembered = yield* kernel.invoke(workspacesStartOptions, { project: root })
        assert.strictEqual(remembered.mode, 'workspace')
        assert.strictEqual(remembered.base, 'feature')
        assert.strictEqual(remembered.bases[0]?.base, 'feature')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a git project lists its branches; a plain folder can only run in place',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-git-' })
        yield* initGitRepo(gitRoot)
        const plain = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-plain-' })
        const kernel = yield* autoWorkspaceKernel()
        const git = yield* kernel.invoke(workspacesStartOptions, { project: gitRoot })
        assert.strictEqual(git.vcs, 'git')
        assert.deepStrictEqual(
          git.bases.map(entry => entry.base),
          ['main'],
        )
        const folder = yield* kernel.invoke(workspacesStartOptions, { project: plain })
        assert.deepStrictEqual(
          { vcs: folder.vcs, bases: folder.bases, workspaces: folder.workspaces, mode: folder.mode },
          { vcs: null, bases: [], workspaces: [], mode: 'folder' },
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    "a jj project names each bookmark's last revision, its remote bookmarks and its other workspaces",
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-remote-' })
        const { git } = yield* initGitRepo(`${remote}/seed`)
        yield* git.text(['init', '--bare', `${remote}/origin.git`], { cwd: remote })
        yield* jj.text(['git', 'remote', 'add', 'origin', `${remote}/origin.git`], { cwd: root })
        yield* jj.text(['git', 'push', '--bookmark', 'main'], { cwd: root })
        const other = `${root}-threads/other`
        yield* fs.makeDirectory(`${root}-threads`, { recursive: true })
        yield* jj.text(['workspace', 'add', other, '--name', 'other', '-r', 'main'], { cwd: root })
        yield* jj.text(['workspace', 'add', `${root}-threads/thread-t1`, '--name', 'thread-t1', '-r', 'main'], { cwd: root })
        const kernel = yield* autoWorkspaceKernel()
        const options = yield* kernel.invoke(workspacesStartOptions, { project: root })
        const main = options.bases.find(entry => entry.base === 'main')
        assert.deepStrictEqual(
          { name: main?.name, remote: main?.remote, description: main?.description, dated: typeof main?.date },
          { name: 'main', remote: null, description: 'base', dated: 'number' },
        )
        assert.isAbove(main?.author.length ?? 0, 0, 'a bookmark names who wrote its revision')
        const remotes = options.bases.filter(entry => entry.remote !== null)
        assert.deepStrictEqual(
          remotes.map(entry => ({ base: entry.base, name: entry.name, remote: entry.remote })),
          [{ base: 'main@origin', name: 'main', remote: 'origin' }],
          'a remote bookmark is offered as its revset; the colocated git remote is not',
        )
        assert.deepStrictEqual(
          options.workspaces.map(entry => ({ name: entry.name, path: entry.path, description: entry.description })),
          [{ name: 'other', path: yield* fs.realPath(other), description: '' }],
          'the project checkout itself is "In the folder", not one of its workspaces; another thread\'s own workspace is no place to start',
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a git project names its remote branches and its other worktrees',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-git-' })
        const { git } = yield* initGitRepo(gitRoot)
        yield* git.text(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: gitRoot })
        const tree = `${gitRoot}-trees/fix`
        yield* Effect.addFinalizer(() => fs.remove(`${gitRoot}-trees`, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* git.text(['worktree', 'add', '-b', 'fix', tree], { cwd: gitRoot })
        yield* git.text(['worktree', 'add', '-b', 'thread-t1', `${gitRoot}-trees/thread-t1`], { cwd: gitRoot })
        const kernel = yield* autoWorkspaceKernel()
        const options = yield* kernel.invoke(workspacesStartOptions, { project: gitRoot })
        assert.deepStrictEqual(
          options.bases.map(entry => ({ base: entry.base, name: entry.name, remote: entry.remote, description: entry.description })),
          [
            { base: 'main', name: 'main', remote: null, description: 'base' },
            { base: 'fix', name: 'fix', remote: null, description: 'base' },
            { base: 'origin/main', name: 'main', remote: 'origin', description: 'base' },
          ],
        )
        assert.deepStrictEqual(
          options.workspaces.map(entry => ({ name: entry.name, path: entry.path, description: entry.description })),
          [{ name: 'fix', path: yield* fs.realPath(tree), description: 'base' }],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'starts a thread in a fresh workspace of the project, from the picked base',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        yield* jj.text(['bookmark', 'create', 'feature', '-r', '@-'], { cwd: root })
        const fs = yield* FileSystem.FileSystem
        const kernel = yield* autoWorkspaceKernel()
        const started = yield* kernel.invoke(workspacesStartThread, { title: 'Fix the login', project: root, base: 'feature' })
        assert.strictEqual(started.thread.project, root)
        assert.strictEqual(started.workspace.thread, started.thread.id)
        assert.strictEqual(started.workspace.base, 'feature')
        assert.notStrictEqual(started.workspace.path, root)
        assert.isTrue(yield* fs.exists(`${started.workspace.path}/README.md`), 'the workspace is a checkout of the project')
        // A git thread branch is the thread's own, never a base the next thread is offered.
        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-git-' })
        yield* initGitRepo(gitRoot)
        yield* Effect.addFinalizer(() => fs.remove(`${gitRoot}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* kernel.invoke(workspacesStartThread, { title: 'In git', project: gitRoot })
        assert.deepStrictEqual(
          (yield* kernel.invoke(workspacesStartOptions, { project: gitRoot })).bases.map(entry => entry.base),
          ['main'],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a named parent nests the started thread under it; a missing parent starts nothing',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* autoWorkspaceKernel()
        const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
        const started = yield* kernel.invoke(workspacesStartThread, { title: 'Fix (r3)', project: root, parent: lead.id })
        const tree = yield* kernel.invoke(threadsTree, { threadId: started.thread.id })
        assert.strictEqual(tree.nodes.find(node => node.thread.id === started.thread.id)?.parent?.threadId, lead.id)
        const refused = yield* Effect.flip(kernel.invoke(workspacesStartThread, { title: 'Orphan', project: root, parent: 'f'.repeat(36) }))
        assert.strictEqual(refused._tag, 'ThreadNotFound')
        const all = yield* kernel.invoke(threadsList, { project: root, includeArchived: true })
        assert.deepStrictEqual(
          all.threads.map(thread => thread.id),
          [started.thread.id],
          'a refused parent creates no thread, archived or not',
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'starts a thread in the requested project when the caller runs in another repository',
    () =>
      Effect.gen(function* () {
        const caller = yield* initRepo
        const requested = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        // autoWorkspace names the caller's repository: the server's own project is another repo's workspace.
        const kernel = yield* autoWorkspaceKernel(caller.root)
        const started = yield* kernel.invoke(workspacesStartThread, { title: 'In another repo', project: requested.root, base: 'main' })
        assert.strictEqual(started.thread.project, requested.root)
        assert.strictEqual(started.workspace.project, requested.root, 'the workspace belongs to the requested project')
        assert.strictEqual(started.workspace.path, `${requested.root}-threads/thread-${started.thread.id}`)
        assert.isTrue(yield* fs.exists(`${started.workspace.path}/README.md`), 'the workspace is a checkout of the requested repo')
        const names = yield* caller.jj.text(['workspace', 'list', '-T', 'name ++ "\\n"'], { cwd: caller.root })
        assert.notInclude(names, started.workspace.name, 'the caller repository holds no workspace for this thread')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    "a subagent sub-thread gets its workspace in its parent thread's project, not the caller's repository",
    () =>
      Effect.gen(function* () {
        const caller = yield* initRepo
        const parentProject = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const kernel = yield* agentWorkspaceKernel(caller.root)
        const parent = yield* kernel.invoke(threadsCreate, { title: 'Parent', project: parentProject.root })
        // What agent-runtimes does for a CLI subagent: a thread created from the parent's scope, in the parent's project.
        const child = yield* kernel.invoke(threadsCreate, { title: 'Subagent', project: parentProject.root }).pipe(
          withInvocation({
            participant: { id: 'agent:claude-code', kind: 'agent' },
            scope: { thread: parent.id },
            correlationId: 'subagent',
          }),
        )
        // The workspace is made before the sub-thread's first turn runs, in the project the thread records.
        yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'Report back.' }] })
        const run = yield* kernel.invoke(agentRun, { threadId: child.id, wait: true })
        assert.strictEqual(run.state, 'completed')
        const workspace = yield* kernel.invoke(workspacesGet, { thread: child.id })
        assert.strictEqual(workspace.project, parentProject.root, "the workspace belongs to the parent thread's project")
        assert.strictEqual(workspace.path, `${parentProject.root}-threads/thread-${child.id}`)
        assert.isTrue(yield* fs.exists(`${workspace.path}/README.md`), 'the workspace is a checkout of the parent project repo')
        const names = yield* caller.jj.text(['workspace', 'list', '-T', 'name ++ "\\n"'], { cwd: caller.root })
        assert.notInclude(names, workspace.name, "the caller's repository holds no workspace for the sub-thread")
      }).pipe(Effect.provide(Layer.mergeAll(services, Layer.succeed(ModelsConfig, {})))),
    30_000,
  )

  it.live(
    'a new thread first send runs when local main is conflicted across lines, starting from main@origin',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const originCommit = yield* publishOrigin({ root, jj })
        yield* conflictMain(root, jj, true)
        const kernel = yield* agentWorkspaceKernel(root)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'First send', project: root })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Go.' }] })
        const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        assert.strictEqual(run.state, 'completed')
        const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })
        assert.strictEqual(workspace.base, 'main@origin')
        assert.strictEqual(yield* jj.text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: workspace.path }), originCommit)
      }).pipe(Effect.provide(Layer.mergeAll(services, Layer.succeed(ModelsConfig, {})))),
    30_000,
  )

  it.live(
    'a folder no workspace can come from archives the thread it created and says why',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const plain = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-plain-' })
        const kernel = yield* autoWorkspaceKernel()
        const exit = yield* Effect.exit(kernel.invoke(workspacesStartThread, { title: 'Nowhere', project: plain }))
        assert.isTrue(Exit.isFailure(exit))
        const open = yield* kernel.invoke(threadsList, { project: plain })
        assert.deepStrictEqual(open.threads, [], 'no open thread claims to be isolated')
        const all = yield* kernel.invoke(threadsList, { project: plain, includeArchived: true })
        assert.strictEqual(all.threads.length, 1)
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
