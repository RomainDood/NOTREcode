import { threadsMark } from '@notrecode/threads/facts'
import { threadsRename } from '@notrecode/threads/contracts'
import { Clock, Effect, Match } from 'effect'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { threadPinMarks } from '@notrecode/web-plugin/shell-channel'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { describeError } from '../errors.ts'
import type { KernelClient } from '../kernel-client.ts'
import { toasts } from '@notrecode/web-plugin/toast'
import type { ThreadAct } from './thread-tab-act.ts'

/**
 * What a thread tab's menu does to its thread (`page.thread.rename`, `.mark`, `.copy`): the kernel call or the
 * clipboard. A chunk of its own, loaded with the first one, so the threads plugin's Schemas stay out of the entry.
 */

/** What a mark sends to `threads.mark`; a snooze's time is read here, where the clock is. */
const markInput = (mark: Extract<ThreadAct, { readonly _tag: 'Mark' }>['mark'], now: number) => {
  if (mark === 'pin' || mark === 'unpin') return { pinned: mark === 'pin' }
  if (mark === 'done' || mark === 'undone') return { done: mark === 'done' }
  if (mark === 'snooze-hour') return { snoozedUntil: now + 3_600_000 }
  if (mark === 'snooze-tomorrow') {
    const tomorrow = new Date(now)
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(9, 0, 0, 0)
    return { snoozedUntil: tomorrow.getTime() }
  }
  if (mark === 'wake') return { snoozedUntil: null }
  return { unread: true as const }
}

/** A line for the person: a failure with the way to try again, or what a copy put on the clipboard. */
const told = (message: string) => Effect.sync(() => toasts.show({ message }))

const copied = Effect.fn('thread copy')(function* (options: {
  readonly client: KernelClient['Service']
  readonly threadId: string
  readonly what: 'id' | 'link'
}) {
  const text =
    options.what === 'id'
      ? options.threadId
      : yield* loadChunk(() => import('@notrecode/web-plugin/page-address')).pipe(
          // The public URL a running tunnel opened, read now: a link copied here must open on a friend's machine.
          Effect.tap(address => address.PageAddress.refresh(options.client)),
          Effect.map(address => address.PageAddress.of(`/?view=thread&thread=${options.threadId}`)),
          Effect.orElseSucceed(() => null),
        )
  const done = text === null ? false : yield* copyText(text).pipe(Effect.orElseSucceed(() => false))
  yield* told(done ? `Copied the thread ${options.what === 'id' ? 'ID' : 'link'}.` : 'Could not copy: select the text and copy it by hand.')
})

/** Runs one act on a thread; a failure becomes a toast that names the way to try again, never a defect. */
export const runThreadAct = (options: {
  readonly client: KernelClient['Service']
  readonly threadId: string
  readonly act: ThreadAct
}): Effect.Effect<void> => {
  const act = options.act
  return Match.valueTags(act, {
    Rename: act =>
      options.client.invoke(threadsRename, { thread: options.threadId, title: act.title }).pipe(
        Effect.asVoid,
        Effect.catch(error => told(`Could not rename the thread: ${describeError(error)}. Try Edit title again from the tab's menu.`)),
      ),
    Mark: act =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap(now => options.client.invoke(threadsMark, { thread: options.threadId, ...markInput(act.mark, now) })),
        Effect.tap(() =>
          Effect.sync(() => {
            if (act.mark === 'pin' || act.mark === 'unpin') threadPinMarks.publish({ threadId: options.threadId, pinned: act.mark === 'pin' })
          }),
        ),
        Effect.asVoid,
        Effect.catch(error => told(`Could not change the thread's status: ${describeError(error)}. Try again from the tab's menu.`)),
      ),
    Copy: act => copied({ client: options.client, threadId: options.threadId, what: act.what }),
  })
}
