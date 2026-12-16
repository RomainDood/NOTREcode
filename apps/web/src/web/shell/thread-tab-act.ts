import { Schema } from 'effect'

/** The thread marks a tab's Change status › offers (the thread list's row marks, through `threads.mark`). */
export const ThreadMark = Schema.Literals(['pin', 'unpin', 'done', 'undone', 'unread', 'snooze-hour', 'snooze-tomorrow', 'wake'])

/** What a thread tab's menu does to its thread: Edit title, a Change status › mark, or a Copy › entry. */
export const ThreadAct = Schema.Union([
  Schema.TaggedStruct('Rename', { title: Schema.String }),
  Schema.TaggedStruct('Mark', { mark: ThreadMark }),
  Schema.TaggedStruct('Copy', { what: Schema.Literals(['id', 'link']) }),
])
export type ThreadAct = typeof ThreadAct.Type
