import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Path } from 'effect'
import {
  vcsAbandon,
  vcsBookmarkSet,
  vcsDescribe,
  vcsDuplicate,
  vcsEdit,
  vcsNew,
  vcsRebase,
  vcsRevert,
  vcsTagSet,
  vcsDiff,
  vcsFetch,
  vcsLog,
  vcsPush,
  vcsShow,
  vcsUndo,
  type VcsRevision,
} from '../src/vcs-contracts.ts'
import { initGitRepo, initRepo, services, testGit, workspaceKernel } from './harness.ts'

/**
 * `vcs.log`, `vcs.show` and the History panel's writes against real repositories: a jj repository with a fork, a merge
 * and a second workspace, and a git repository with a branch, a merge, a tag, a remote branch and a second worktree.
 * Every repository is made in a temporary folder by the installed `jj` and `git`, so the parsing is checked against what
 * the CLIs print today, not against a recorded string.
 */

const byDescription = (revisions: ReadonlyArray<VcsRevision>, description: string): VcsRevision => {
  const found = revisions.find(revision => revision.description === description)
  assert.isDefined(found, `a revision described ${description}`)
  // SAFETY: the assertion above fails the test when it is undefined.
  return found as VcsRevision
}

/** Every revision is listed above its listed parents: the order a graph draws top to bottom. */
const assertTopological = (revisions: ReadonlyArray<VcsRevision>) => {
  const row = new Map(revisions.map((revision, index) => [revision.commitId, index]))
  for (const [index, revision] of revisions.entries()) {
    for (const parent of revision.parents) {
      const parentRow = row.get(parent)
      if (parentRow !== undefined) assert.isAbove(parentRow, index, `${revision.description} is above its parent`)
    }
  }
}

describe('vcs history', () => {
  it.live(
    'jj: revisions, bookmarks, workspace @, empty flags and the lanes of a fork and its merge',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // main ← a (feat-a) and main ← b, merged; a fresh working copy on the merge; a second workspace on main.
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'a\n')
        yield* jj.text(['describe', '-m', 'a'], { cwd: root })
        yield* jj.text(['bookmark', 'create', 'feat-a', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'b'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'b.txt'), 'b\n')
        yield* jj.text(['new', 'feat-a', '@', '-m', 'merge'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const second = `${root}-second`
        yield* Effect.addFinalizer(() => fs.remove(second, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'second', '-r', 'main', second], { cwd: root })

        const log = yield* kernel.invoke(vcsLog, { root })
        // The root is the one jj names: the canonical path (macOS's temporary folders sit behind /private).
        const canonical = yield* fs.realPath(root)
        assert.strictEqual(log.vcs, 'jj')
        assert.strictEqual(log.root, canonical)
        assert.isFalse(log.truncated)
        assertTopological(log.revisions)

        const main = byDescription(log.revisions, 'base')
        const a = byDescription(log.revisions, 'a')
        const b = byDescription(log.revisions, 'b')
        const merge = byDescription(log.revisions, 'merge')
        const workingCopy = log.revisions.find(revision => revision.workingCopy)
        const secondHead = log.revisions.find(revision => revision.workspaces.some(workspace => workspace.name === 'second'))
        assert.isDefined(workingCopy)
        assert.isDefined(secondHead)

        // `jj git init` colocates the repository, so every bookmark also has its git ref as a `@git` remote, as DSH shows.
        assert.deepStrictEqual(main.bookmarks, [
          { name: 'main', remote: null },
          { name: 'main', remote: 'git' },
        ])
        assert.deepStrictEqual(a.bookmarks, [
          { name: 'feat-a', remote: null },
          { name: 'feat-a', remote: 'git' },
        ])
        assert.deepStrictEqual(workingCopy?.workspaces, [{ name: 'default', label: 'default', thread: null }])
        assert.deepStrictEqual(workingCopy?.parents, [merge.commitId])
        assert.deepStrictEqual(secondHead?.parents, [main.commitId])
        assert.isFalse(secondHead?.workingCopy)
        // A fresh working copy and a merge with no change of its own are empty; a revision that added a file is not.
        assert.isTrue(workingCopy?.empty)
        assert.isTrue(merge.empty)
        assert.isFalse(a.empty)
        assert.isFalse(b.empty)
        assert.strictEqual(a.author, 'Notrecode Test')
        assert.isAbove(a.timestamp, 0)
        assert.notStrictEqual(a.changeId, a.commitId)
        assert.isTrue(a.changeId.startsWith(a.shortId))

        // The trunk stays straight in lane 0; the fork's two sides take two lanes, and the merge leaves towards both.
        assert.strictEqual(main.graph.lane, 0)
        assert.strictEqual(main.graph.color, 0)
        assert.notStrictEqual(a.graph.lane, b.graph.lane)
        assert.strictEqual(merge.parents.length, 2)
        assert.sameMembers(
          merge.graph.outgoing.map(link => link.to),
          [a.graph.lane, b.graph.lane],
        )
        assert.isTrue(log.revisions.every(revision => revision.graph.laneCount > revision.graph.lane))
        // jj's virtual root commit is left out of the view, so the oldest revision's parent is outside the log: a stub,
        // never a lane into nothing.
        assert.strictEqual(log.revisions.at(-1)?.commitId, main.commitId)
        assert.isTrue(main.graph.outgoing[0]?.terminal)
        assert.isFalse(log.revisions.some(revision => /^0+$/.test(revision.commitId)))

        assert.deepStrictEqual(
          log.landmarks.map(landmark => [landmark.id, landmark.label, landmark.changeId]),
          [
            ['current', 'Current', workingCopy?.changeId ?? null],
            ['trunk-remote', 'main@origin', null],
            ['trunk', 'main', main.changeId],
            ['default', 'Default', workingCopy?.changeId ?? null],
          ],
        )

        const limited = yield* kernel.invoke(vcsLog, { root, limit: 2 })
        assert.strictEqual(limited.revisions.length, 2)
        assert.isTrue(limited.truncated)

        // Owner round 8: hiding empty revisions drops the merge and the second workspace's fresh head, keeps the current
        // one, and lays the lanes out over what is shown.
        const filled = yield* kernel.invoke(vcsLog, { root, hideEmpty: true })
        assert.sameMembers(
          filled.revisions.map(revision => revision.description),
          ['', 'a', 'b', 'base'],
        )
        assert.isTrue(filled.revisions.find(revision => revision.workingCopy)?.empty)
        assert.isTrue(filled.revisions.every(revision => revision.graph.laneCount > revision.graph.lane))

        const onlyA = yield* kernel.invoke(vcsLog, { root, revset: 'feat-a' })
        assert.deepStrictEqual(
          onlyA.revisions.map(revision => revision.description),
          ['a'],
        )
        assert.isTrue(onlyA.revisions[0]?.graph.outgoing[0]?.terminal)

        const shown = yield* kernel.invoke(vcsShow, { root, revision: a.changeId })
        assert.strictEqual(shown.commitId, a.commitId)
        assert.strictEqual(shown.description.trim(), 'a')
        assert.deepStrictEqual(shown.files, [{ path: 'a.txt', status: 'added', additions: 1, deletions: 0 }])
        // DSH's lazy patch: one file's diff, read when a person opens it.
        const patched = yield* kernel.invoke(vcsDiff, { root, revision: a.changeId, path: 'a.txt' })
        assert.include(patched.patch, '+++ b/a.txt')
        assert.include(patched.patch, '+a')
        assert.isFalse(patched.truncated)

        // A folder inside the repository finds it too.
        yield* fs.makeDirectory(path.join(root, 'nested', 'deeper'), { recursive: true })
        const nested = yield* kernel.invoke(vcsLog, { root: path.join(root, 'nested', 'deeper'), limit: 1 })
        assert.strictEqual(nested.root, canonical)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: the menu and drop writes describe, start, duplicate, rebase, bookmark, tag and abandon revisions; git refuses them',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'a\n')
        yield* jj.text(['describe', '-m', 'a'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'b'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'b.txt'), 'b\n')
        // Every revision but jj's root: a head no bookmark names is outside the default view.
        const read = () => kernel.invoke(vcsLog, { root, revset: '~root()' })
        const a = byDescription((yield* read()).revisions, 'a')
        const b = byDescription((yield* read()).revisions, 'b')

        yield* kernel.invoke(vcsDescribe, { root, revision: a.changeId, message: 'a, described' })
        assert.strictEqual(byDescription((yield* read()).revisions, 'a, described').changeId, a.changeId)

        // Rebase moves b (with its descendants) onto a.
        yield* kernel.invoke(vcsRebase, { root, revision: b.changeId, onto: a.changeId })
        const rebased = yield* read()
        assert.deepStrictEqual(byDescription(rebased.revisions, 'b').parents, [byDescription(rebased.revisions, 'a, described').commitId])

        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: b.changeId })
        yield* kernel.invoke(vcsTagSet, { root, name: 'v1', revision: a.changeId })
        const marked = yield* read()
        assert.deepInclude(byDescription(marked.revisions, 'b').bookmarks, { name: 'feature', remote: null })
        assert.include(byDescription(marked.revisions, 'a, described').tags, 'v1')
        // A bookmark moves backwards too, as a drop onto an older revision asks.
        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: a.changeId })
        assert.deepInclude(byDescription((yield* read()).revisions, 'a, described').bookmarks, { name: 'feature', remote: null })

        yield* kernel.invoke(vcsDuplicate, { root, revision: b.changeId })
        assert.strictEqual((yield* read()).revisions.filter(revision => revision.description === 'b').length, 2)
        yield* kernel.invoke(vcsNew, { root, revision: a.changeId })
        const started = (yield* read()).revisions.find(revision => revision.workingCopy)
        assert.deepStrictEqual(started?.parents, [byDescription((yield* read()).revisions, 'a, described').commitId])
        yield* kernel.invoke(vcsEdit, { root, revision: b.changeId })
        assert.strictEqual((yield* read()).revisions.find(revision => revision.workingCopy)?.changeId, b.changeId)
        yield* kernel.invoke(vcsRevert, { root, revision: b.changeId })
        assert.isDefined((yield* read()).revisions.find(revision => revision.description.startsWith('Revert')))

        // A tag makes a revision immutable in jj: abandoning it is refused with jj's reason; a plain copy goes.
        const protectedOne = yield* kernel.invoke(vcsAbandon, { root, revision: a.changeId, confirm: true }).pipe(Effect.exit)
        assert.include(JSON.stringify(protectedOne), 'immutable')
        const copy = (yield* read()).revisions.find(revision => revision.description === 'b' && revision.changeId !== b.changeId)
        assert.isDefined(copy)
        yield* kernel.invoke(vcsAbandon, { root, revision: copy?.changeId ?? '', confirm: true })
        assert.strictEqual((yield* read()).revisions.filter(revision => revision.description === 'b').length, 1)

        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-' })
        yield* initGitRepo(gitRoot)
        const refused = yield* kernel.invoke(vcsEdit, { root: gitRoot, revision: 'HEAD' }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'VcsUnsupported')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: push and fetch against a remote, then undo the last operation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const git = yield* testGit
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-remote-' })
        yield* git.text(['init', '--bare', '-b', 'main', remote], { cwd: remote })
        yield* jj.text(['git', 'remote', 'add', 'origin', remote], { cwd: root })

        const pushed = yield* kernel.invoke(vcsPush, { root, bookmark: 'main', confirm: true })
        assert.include(pushed.output, 'main')
        assert.strictEqual(yield* git.text(['log', '-1', '--format=%s', 'main'], { cwd: remote }), 'base')

        const fetched = yield* kernel.invoke(vcsFetch, { root })
        assert.strictEqual(fetched.vcs, 'jj')
        const log = yield* kernel.invoke(vcsLog, { root })
        const main = byDescription(log.revisions, 'base')
        assert.sameDeepMembers(
          [...main.bookmarks],
          [
            { name: 'main', remote: null },
            { name: 'main', remote: 'git' },
            { name: 'main', remote: 'origin' },
          ],
        )
        assert.strictEqual(log.landmarks.find(landmark => landmark.id === 'trunk-remote')?.changeId, main.changeId)

        // Undo the description below: the log reads it back as it was.
        yield* jj.text(['describe', '-m', 'described'], { cwd: root })
        assert.isDefined((yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.description === 'described'))
        const undone = yield* kernel.invoke(vcsUndo, { root })
        assert.include(undone.output, 'Undid operation')
        assert.isUndefined((yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.description === 'described'))

        // A repository that is not one: the one next step names the root to pass.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-not-a-repo-' })
        const refused = yield* kernel.invoke(vcsLog, { root: path.join(outside) }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'VcsRepositoryNotFound')
        assert.include(JSON.stringify(refused), '--root <path>')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: branches, remote branches, tags, worktrees, empty commits and the lanes of a merge; undo refuses',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-history-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        const commit = (message: string) => git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-m', message], { cwd: root })
        yield* git.text(['tag', 'v1'], { cwd: root })
        yield* git.text(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: root })
        yield* git.text(['checkout', '-b', 'feature'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'feature.txt'), 'feature\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* commit('feature work')
        yield* git.text(['checkout', 'main'], { cwd: root })
        yield* commit('main empty')
        yield* git.text(['-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '-m', 'merge feature', 'feature'], { cwd: root })
        yield* git.text(['worktree', 'add', '-b', 'side', path.join(parent, 'side-tree'), 'v1'], { cwd: root })

        const log = yield* kernel.invoke(vcsLog, { root })
        assert.strictEqual(log.vcs, 'git')
        assertTopological(log.revisions)
        const base = byDescription(log.revisions, 'base')
        const feature = byDescription(log.revisions, 'feature work')
        const empty = byDescription(log.revisions, 'main empty')
        const merge = byDescription(log.revisions, 'merge feature')

        assert.sameDeepMembers(
          [...base.bookmarks],
          [
            { name: 'side', remote: null },
            { name: 'main', remote: 'origin' },
          ],
        )
        assert.deepStrictEqual(base.tags, ['v1'])
        assert.deepStrictEqual(base.workspaces, [{ name: 'side-tree', label: 'side-tree', thread: null }])
        assert.deepStrictEqual(merge.bookmarks, [{ name: 'main', remote: null }])
        assert.deepStrictEqual(merge.workspaces, [{ name: 'app', label: 'app', thread: null }])
        assert.isTrue(merge.workingCopy)
        assert.isFalse(base.workingCopy)
        assert.deepStrictEqual(feature.bookmarks, [{ name: 'feature', remote: null }])
        assert.isTrue(empty.empty)
        assert.isFalse(feature.empty)
        assert.strictEqual(merge.changeId, merge.commitId)

        assert.strictEqual(merge.graph.lane, 0)
        assert.strictEqual(merge.graph.outgoing.length, 2)
        assert.notStrictEqual(feature.graph.lane, empty.graph.lane)

        assert.deepStrictEqual(
          log.landmarks.map(landmark => [landmark.id, landmark.label, landmark.changeId]),
          [
            ['current', 'Current', merge.changeId],
            ['trunk-remote', 'main@origin', base.changeId],
            ['trunk', 'main', merge.changeId],
            ['default', 'Default', merge.changeId],
          ],
        )

        const range = yield* kernel.invoke(vcsLog, { root, revset: 'main..feature' })
        assert.deepStrictEqual(
          range.revisions.map(revision => revision.description),
          [],
        )
        const featureOnly = yield* kernel.invoke(vcsLog, { root, revset: 'v1..feature' })
        assert.deepStrictEqual(
          featureOnly.revisions.map(revision => revision.description),
          ['feature work'],
        )

        const shown = yield* kernel.invoke(vcsShow, { root, revision: feature.commitId })
        assert.strictEqual(shown.description, 'feature work')
        assert.deepStrictEqual(shown.files, [{ path: 'feature.txt', status: 'added', additions: 1, deletions: 0 }])
        assert.include((yield* kernel.invoke(vcsDiff, { root, revision: feature.commitId })).patch, '+++ b/feature.txt')

        const refused = yield* kernel.invoke(vcsUndo, { root }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'VcsUnsupported')
        assert.include(JSON.stringify(refused), 'git reflog')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: uncommitted changes are the top row @ with their files and patches; branch, tag and revert write, jj-only rewrites refuse',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-graph-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'one\ntwo\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'add a'], { cwd: root })

        // A clean tree: HEAD is the working copy and no `@` row is listed.
        const clean = yield* kernel.invoke(vcsLog, { root })
        assert.isUndefined(clean.revisions.find(revision => revision.changeId === '@'))
        assert.strictEqual(byDescription(clean.revisions, 'add a').workingCopy, true)

        // Staged, unstaged and untracked changes: one `@` row on top of HEAD, the working copy. `hideLanded: false` keeps the
        // trunk's ancestors in the list, which this case reads below (the next test reads the default view without them).
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'one\nTWO\nthree\n')
        yield* fs.writeFileString(path.join(root, 'staged.txt'), 'staged\n')
        yield* git.text(['add', 'staged.txt'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'new.txt'), 'new\n')
        const dirty = yield* kernel.invoke(vcsLog, { root, hideLanded: false, limit: 2 })
        const head = byDescription(dirty.revisions, 'add a')
        const uncommitted = dirty.revisions[0]
        assert.strictEqual(uncommitted?.changeId, '@')
        assert.strictEqual(uncommitted?.description, 'Uncommitted changes')
        assert.deepStrictEqual(uncommitted?.parents, [head.commitId])
        assert.isTrue(uncommitted?.workingCopy)
        assert.isFalse(head.workingCopy)
        // The row comes on top of the limit: two commits still listed.
        assert.strictEqual(dirty.revisions.length, 3)
        assert.strictEqual(dirty.landmarks.find(landmark => landmark.id === 'current')?.changeId, '@')
        assertTopological(dirty.revisions)

        const shown = yield* kernel.invoke(vcsShow, { root, revision: '@' })
        assert.sameDeepMembers(
          [...shown.files],
          [
            { path: 'a.txt', status: 'modified', additions: 2, deletions: 1 },
            { path: 'staged.txt', status: 'added', additions: 1, deletions: 0 },
            { path: 'new.txt', status: 'added', additions: 1, deletions: 0 },
          ],
        )
        const untrackedPatch = yield* kernel.invoke(vcsDiff, { root, revision: '@', path: 'new.txt' })
        assert.include(untrackedPatch.patch, '+new')
        assert.notInclude(untrackedPatch.patch, 'a.txt')
        assert.include((yield* kernel.invoke(vcsDiff, { root, revision: '@', path: 'a.txt' })).patch, '+TWO')

        // Branch and tag: created, then moved backwards; a ref on `@` is refused with the next step.
        const base = byDescription(dirty.revisions, 'base')
        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: head.commitId })
        yield* kernel.invoke(vcsTagSet, { root, name: 'v1', revision: head.commitId })
        const marked = yield* kernel.invoke(vcsLog, { root })
        assert.deepInclude(byDescription(marked.revisions, 'add a').bookmarks, { name: 'feature', remote: null })
        assert.include(byDescription(marked.revisions, 'add a').tags, 'v1')
        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: base.commitId })
        yield* kernel.invoke(vcsTagSet, { root, name: 'v1', revision: base.commitId })
        const moved = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.deepInclude(byDescription(moved.revisions, 'base').bookmarks, { name: 'feature', remote: null })
        assert.include(byDescription(moved.revisions, 'base').tags, 'v1')
        const onUncommitted = yield* kernel.invoke(vcsBookmarkSet, { root, name: 'nope', revision: '@' }).pipe(Effect.exit)
        assert.include(JSON.stringify(onUncommitted), 'git commit')

        // Revert needs a clean tree: commit the rest, then revert that commit as a new one on HEAD.
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'more'], { cwd: root })
        const more = byDescription((yield* kernel.invoke(vcsLog, { root })).revisions, 'more')
        yield* kernel.invoke(vcsRevert, { root, revision: more.commitId })
        const reverted = yield* kernel.invoke(vcsLog, { root, limit: 1 })
        assert.match(reverted.revisions[0]?.description ?? '', /^Revert "more"/)
        assert.isUndefined(reverted.revisions.find(revision => revision.changeId === '@'))

        for (const refused of [
          kernel.invoke(vcsRebase, { root, revision: head.commitId, onto: base.commitId }),
          kernel.invoke(vcsAbandon, { root, revision: head.commitId, confirm: true }),
          kernel.invoke(vcsDescribe, { root, revision: head.commitId, message: 'x' }),
        ]) {
          const exit = yield* Effect.exit(refused)
          assert.isTrue(Exit.isFailure(exit))
          assert.include(JSON.stringify(exit), 'VcsUnsupported')
        }
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: the revisions the trunk already holds are hidden by default, and `hideLanded: false` lists them again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // base (main) ← mid, main moves onto it, and the working copy sits on top: base is land last shipped.
        yield* jj.text(['new', 'main', '-m', 'mid'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'mid.txt'), 'mid\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', '-m', 'top'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'top.txt'), 'top\n')

        const hidden = yield* kernel.invoke(vcsLog, { root })
        assert.deepStrictEqual(
          hidden.revisions.map(revision => revision.description),
          ['top', 'mid'],
        )
        // The trunk's own head stays, so the side branches have a line to join; the base it already holds is gone.
        assert.strictEqual(hidden.revisions.at(-1)?.description, 'mid')
        assert.strictEqual(hidden.landmarks.find(landmark => landmark.id === 'trunk')?.changeId, hidden.revisions.at(-1)?.changeId)
        assert.strictEqual(hidden.landmarks.find(landmark => landmark.id === 'current')?.changeId, hidden.revisions[0]?.changeId)
        assert.include(hidden.revset, 'bookmarks("main")')
        // The panel says what it left out: base, the one revision Show landed adds.
        assert.strictEqual(hidden.landedHidden, 1)

        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.deepStrictEqual(
          shown.revisions.map(revision => revision.description),
          ['top', 'mid', 'base'],
        )
        assert.strictEqual(shown.landedHidden, 0)
        // A revset a caller names is the view, whatever `hideLanded` says.
        const named = yield* kernel.invoke(vcsLog, { root, revset: '::main ~ root()' })
        assert.deepStrictEqual(
          named.revisions.map(revision => revision.description),
          ['mid', 'base'],
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: work the trunk landed under new commit ids is hidden by default, unless unlanded work is stacked on it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const commitOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), id => id.trim())
        // alone and under, each on its own bookmark; stacked (never landed) on under; an idle workspace parked on alone.
        yield* jj.text(['new', 'main', '-m', 'alone'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'alone.txt'), 'alone\n')
        yield* jj.text(['bookmark', 'create', 'alone', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'under'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'under.txt'), 'under\n')
        yield* jj.text(['new', '-m', 'stacked'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'stacked.txt'), 'stacked\n')
        yield* jj.text(['bookmark', 'create', 'stack', '-r', '@'], { cwd: root })
        const idle = `${root}-idle`
        yield* Effect.addFinalizer(() => fs.remove(idle, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'idle', '-r', 'alone', idle], { cwd: root })
        // The land queue lands copies: the same descriptions on main under new commit ids, then main edits alone.txt again.
        yield* jj.text(['new', 'main', '-m', 'alone'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'alone.txt'), 'alone\n')
        yield* jj.text(['new', '-m', 'under'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'under.txt'), 'under\n')
        yield* jj.text(['new', '-m', 'later'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'alone.txt'), 'alone, edited later\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })
        const alone = yield* commitOf('alone')
        const under = yield* commitOf('stack-')
        const stacked = yield* commitOf('stack')
        const idleHead = yield* commitOf('idle@')
        const trunkHead = yield* commitOf('main')
        const current = yield* commitOf('@')

        const hidden = yield* kernel.invoke(vcsLog, { root })
        const hiddenIds = hidden.revisions.map(revision => revision.commitId)
        // The landed copy and the empty workspace parked on it leave; under stays, because stacked builds on it.
        assert.sameMembers(hiddenIds, [current, stacked, under, trunkHead])
        assertTopological(hidden.revisions)
        // base and main's own alone and under copies (the trunk's ancestors), plus alone and the idle workspace's head.
        assert.strictEqual(hidden.landedHidden, 5)
        // The copies leave after the read, which reads on until `limit` revisions are left to list.
        const limited = yield* kernel.invoke(vcsLog, { root, limit: 3 })
        assert.lengthOf(limited.revisions, 3)
        assert.isTrue(limited.truncated)
        assert.includeMembers(
          hiddenIds,
          limited.revisions.map(revision => revision.commitId),
        )

        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        const shownIds = shown.revisions.map(revision => revision.commitId)
        assert.includeMembers(shownIds, [current, stacked, under, trunkHead, alone, idleHead])
        assert.strictEqual(shown.landedHidden, 0)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: work whose title the trunk holds with a different change stays listed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const commitOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), id => id.trim())
        yield* jj.text(['new', 'main', '-m', 'same title'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'work\n')
        yield* jj.text(['bookmark', 'create', 'work', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'same title'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'another change\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })
        const work = yield* commitOf('work')

        const view = yield* kernel.invoke(vcsLog, { root })
        assert.include(
          view.revisions.map(revision => revision.commitId),
          work,
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: a landed copy that folded regenerated paths and a copy-only edit is hidden, while a different source edit stays',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const commitOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), id => id.trim())
        const write = (file: string, text: string) =>
          Effect.gen(function* () {
            const full = path.join(root, file)
            yield* fs.makeDirectory(path.dirname(full), { recursive: true })
            yield* fs.writeFileString(full, text)
          })

        // Candidate work only edits src/app.ts; the copy on main also folds a regenerated page and a VISION edit.
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'one\n')
        yield* jj.text(['bookmark', 'create', 'work', '-r', '@'], { cwd: root })
        const work = yield* commitOf('work')
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'one\n')
        yield* write('docs/reference/commands.md', 'generated copy\n')
        yield* write('VISION.md', 'vision copy\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })

        // A second candidate edits a source path differently from the copy that shares its title: it stays to land.
        yield* jj.text(['new', 'main', '-m', 'fix: other change'], { cwd: root })
        yield* write('src/app.ts', 'two\n')
        yield* jj.text(['bookmark', 'create', 'other', '-r', '@'], { cwd: root })
        const other = yield* commitOf('other')
        yield* jj.text(['new', 'main', '-m', 'fix: other change'], { cwd: root })
        yield* write('src/app.ts', 'three\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const hidden = yield* kernel.invoke(vcsLog, { root })
        const hiddenIds = hidden.revisions.map(revision => revision.commitId)
        assert.notInclude(hiddenIds, work)
        assert.include(hiddenIds, other)
        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.include(
          shown.revisions.map(revision => revision.commitId),
          work,
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: the commits the remote trunk already holds are hidden by default, and `hideLanded: false` lists them again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-landed-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        const commit = (message: string) => git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-m', message], { cwd: root })
        // base ← mid, the remote trunk sits on mid, and top lands locally on top of it: base is shipped.
        yield* commit('mid')
        yield* git.text(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: root })
        yield* commit('top')

        const hidden = yield* kernel.invoke(vcsLog, { root })
        assert.deepStrictEqual(
          hidden.revisions.map(revision => revision.description),
          ['top', 'mid'],
        )
        assert.include(hidden.revset, '--not refs/remotes/origin/main^@')
        assert.strictEqual(hidden.landedHidden, 1)
        assert.strictEqual(hidden.landmarks.find(landmark => landmark.id === 'trunk-remote')?.changeId, hidden.revisions.at(-1)?.changeId)

        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.deepStrictEqual(
          shown.revisions.map(revision => revision.description),
          ['top', 'mid', 'base'],
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj backend off: a colocated checkout reads through git',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel({ vcsJj: false })
        const log = yield* kernel.invoke(vcsLog, { root })
        assert.strictEqual(log.vcs, 'git')
        assert.isDefined(log.revisions.find(revision => revision.description === 'base'))
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
