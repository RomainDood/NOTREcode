import { Component } from '@effect/ui'
import type { AddFlowView } from '@notrecode/web-plugin/add-flow'
import { pageAddFlow } from '@notrecode/web-plugin/add-flow'
import { KernelClient } from '@notrecode/web-plugin/client'
import type { PresenceReads } from '@notrecode/web-plugin/presence-reads'
import { presenceReads } from '@notrecode/web-plugin/presence-reads'
import type { ThreadViews } from '@notrecode/web-plugin/thread-views'
import { pageThreadViews } from '@notrecode/web-plugin/thread-views'
import { Effect, Stream } from 'effect'

/**
 * The page's views of the plugins that depend on `threads` itself, for the panel that now lives in `plugins/threads`: the
 * two add dialogs (`workspace`, `web-app`), the queue and the header's context view (`agent-loop`) and a presenter's
 * playhead (`presence`). Every one of those plugins lists `@notrecode/threads` as a dependency, so the panel may not name
 * them; the page is an app and may, and names these views here once at boot.
 *
 * A chunk of its own, fetched at boot before the shell mounts (`entry.ts`), never with the first paint: the views cost
 * what a plugin's UI costs, and the page's entry carries none of the contracts they read.
 *
 * The dialogs, the queue and the context view stay `Component.lazy`, as the panel drew them: each loads with its first
 * draw, never with this chunk.
 */
const loadCloneDialog = () => import('@notrecode/workspace/clone-dialog')
const loadAddMachineDialog = () => import('@notrecode/web-app/add-machine')
const loadQueue = () => import('../views/queue-component.ts')
const loadThreadContext = () => import('../views/thread-context-component.ts')
const loadContextColumn = () => import('../views/context-column-component.ts')
const CloneDialog = Component.lazy('CloneDialog', () => loadCloneDialog().then(module => module.CloneDialog))
const AddMachineDialog = Component.lazy('AddMachineDialog', () => loadAddMachineDialog().then(module => module.AddMachineDialog))
const Queue = Component.lazy('Queue', () => loadQueue().then(module => module.Queue))
const ThreadContext = Component.lazy('ThreadContext', () => loadThreadContext().then(module => module.ThreadContext))

const addFlow: AddFlowView = {
  clone: (h, input) => CloneDialog(h, input),
  machine: (h, input) => AddMachineDialog(h, input),
}

const threadViews: ThreadViews = {
  queue: (h, input) => Queue(h, input),
  context: (h, input) => ThreadContext(h, input),
  prefetch: () => {
    void Promise.all([loadQueue(), loadThreadContext(), loadContextColumn()].map(load => load().catch(() => undefined)))
  },
}

const presence: PresenceReads = {
  // The contract loads with the first follow of someone who replays, never with the page.
  moves: input =>
    Stream.unwrap(
      Effect.promise(() => import('@notrecode/presence/contracts')).pipe(
        Effect.map(contracts =>
          Stream.unwrap(
            KernelClient.use(client =>
              Effect.succeed(
                client.stream(contracts.presenceWhereabouts, { participant: input.participant }).pipe(
                  Stream.map(where => ({ thread: where.thread ?? '', anchor: where.focus?.panel === 'replay' ? (where.focus.anchor ?? '') : '' })),
                  Stream.filter(move => move.thread !== '' && move.anchor !== ''),
                  Stream.changesWith((left, right) => left.thread === right.thread && left.anchor === right.anchor),
                  Stream.catch(() => Stream.empty),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
}

/** Writes the page's views for every panel that reads them; awaited by the entry before the shell mounts. */
export const providePageViews = (): void => {
  pageAddFlow.provide(addFlow)
  pageThreadViews.provide(threadViews)
  presenceReads.provide(presence)
}
