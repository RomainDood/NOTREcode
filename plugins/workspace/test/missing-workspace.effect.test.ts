import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { workspacesCreate, workspacesRemove, workspacesStatus } from '../src/contracts.ts'
import { Check, FixBase, Message, MissingWorkspaceNoDeps, Repair } from '../src/ui/missing-workspace.ts'
import { initRepo, services, workspaceKernel } from './harness.ts'

/**
 * Owner 2026-12-14: a cleanup deleted a thread's workspace folder, and every panel then failed its own way (Files on a
 * path that did not exist, the jj panel saying `git init`, Review, "Changes unavailable"). One notice reads the state
 * once and offers the two fixes.
 */
describe('a thread whose workspace folder is gone', () => {
  it.live("is reported as one state, and the notice's two fixes are a recreated workspace or the project folder", () =>
    Effect.gen(function* () {
      const kernel = yield* workspaceKernel()
      const fs = yield* FileSystem.FileSystem
      const { root } = yield* initRepo
      const created = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
      yield* fs.remove(created.path, { recursive: true, force: true })
      const status = yield* Effect.flip(kernel.invoke(workspacesStatus, { thread: 't1' }))
      assert.strictEqual(status._tag, 'WorkspaceMissingDirectory', 'the notice reads this error')
      // "Recreate workspace": forget the gone one, create a new one from the project.
      yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true })
      const recreated = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
      assert.isTrue(yield* fs.exists(recreated.path))
      assert.strictEqual((yield* kernel.invoke(workspacesStatus, { thread: 't1' })).workspace.path, recreated.path)
      // "Use the project folder": forget it, and the thread has no workspace of its own any more.
      yield* fs.remove(recreated.path, { recursive: true, force: true })
      yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesStatus, { thread: 't1' })))._tag, 'WorkspaceNotFound')
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.effect('scene: the notice names the gone folder and recreates the workspace in one press', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(MissingWorkspaceNoDeps, {})).resolve(Check, Message.Checked({ missing: '/threads/thread-t1' }))
      s.expect(Locator.attr('data-missing-workspace', 'shown')).toHaveText(/\/threads\/thread-t1/)
      s.click(Locator.attr('data-missing-workspace', 'recreate'))
      s.expectExact(Repair.make({ recreate: true }))
      s.resolve(Repair, Message.Fixed())
      s.resolve(Check, Message.Checked({ missing: null }))
      s.expect(Locator.attr('data-missing-workspace', 'shown')).toBeAbsent()
    }),
  )

  it.effect('scene: a thread whose folder is there shows nothing, and a failed fix keeps the notice with its reason', () =>
    Effect.gen(function* () {
      const fine = (yield* HtmlScene.make(MissingWorkspaceNoDeps, {})).resolve(Check, Message.Checked({ missing: null }))
      fine.expect(Locator.attr('data-missing-workspace', 'shown')).toBeAbsent()
      const s = (yield* HtmlScene.make(MissingWorkspaceNoDeps, {})).resolve(Check, Message.Checked({ missing: '/gone' }))
      s.click(Locator.attr('data-missing-workspace', 'project'))
      s.expectExact(Repair.make({ recreate: false }))
      s.resolve(Repair, Message.Failed({ message: 'jj workspace forget failed' }))
      s.expect(Locator.attr('data-missing-workspace', 'error')).toHaveText('jj workspace forget failed')
      s.expect(Locator.attr('data-missing-workspace', 'shown')).toExist()
    }),
  )

  it.effect('scene: a local main ahead of origin shows one calm notice and resetting it in one press clears it', () =>
    Effect.gen(function* () {
      const notice = { state: 'ahead' as const, project: '/p', base: 'main', remote: 'main@origin', startedFrom: 'main@origin', ahead: 1, behind: 0 }
      const s = (yield* HtmlScene.make(MissingWorkspaceNoDeps, {})).resolve(Check, Message.Checked({ missing: null, base: notice }))
      s.expect(Locator.attr('data-base-notice', 'shown')).toHaveText(/Local main has 1 unpushed commit\. This thread started from main@origin\./)
      s.expect(Locator.attr('data-missing-workspace', 'shown')).toBeAbsent()
      s.click(Locator.attr('data-base-notice', 'fix'))
      s.expectExact(FixBase.make({ project: '/p' }))
      s.resolve(FixBase, Message.BaseFixed())
      s.resolve(Check, Message.Checked({ missing: null, base: { ...notice, state: 'clean', ahead: 0 } }))
      s.expect(Locator.attr('data-base-notice', 'shown')).toBeAbsent()
    }),
  )

  it.effect('scene: keep local main hides the notice without touching the repository, and a failed reset keeps its reason', () =>
    Effect.gen(function* () {
      const notice = { state: 'conflicted' as const, project: '/p', base: 'main', remote: 'main@origin', startedFrom: 'main@origin', ahead: 0, behind: 0 }
      const kept = (yield* HtmlScene.make(MissingWorkspaceNoDeps, {})).resolve(Check, Message.Checked({ missing: null, base: notice }))
      kept.expect(Locator.attr('data-base-notice', 'shown')).toHaveText(/points at more than one revision/u)
      kept.click(Locator.attr('data-base-notice', 'keep'))
      kept.expect(Locator.attr('data-base-notice', 'shown')).toBeAbsent()
      const s = (yield* HtmlScene.make(MissingWorkspaceNoDeps, {})).resolve(Check, Message.Checked({ missing: null, base: notice }))
      s.click(Locator.attr('data-base-notice', 'fix'))
      s.expectExact(FixBase.make({ project: '/p' }))
      s.resolve(FixBase, Message.Failed({ message: 'jj bookmark set failed' }))
      s.expect(Locator.attr('data-base-notice', 'error')).toHaveText('jj bookmark set failed')
      s.expect(Locator.attr('data-base-notice', 'shown')).toExist()
    }),
  )
})
