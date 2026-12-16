import { Schema } from 'effect'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { Pending } from '@notrecode/threads/web/attachments'
import { DraftCaret } from '@notrecode/threads/web/image-draft'

/**
 * What the thread view tells its composer (`composer-component.ts`) on every draw: the thread view keeps the draft, the
 * files and the run, because the page's commands (`page.composer.type`, `page.composer.send`) and its readback act on
 * that Model, while the composer owns the typing and the keys.
 */
export const ComposerFacts = Schema.Struct({
  /** The panel's id scope (`id-scope.ts`): empty for the focused thread tab, the panel id for every other. */
  scope: Schema.String,
  threadId: Schema.String,
  draft: Schema.String,
  draftCaret: Schema.optionalKey(Schema.NullOr(DraftCaret)),
  /** The draft is an earlier message ↑ recalled, unedited: ↑ and ↓ walk the recall (`composer-recall.ts`). */
  recalling: Schema.Boolean,
  busy: Schema.Boolean,
  /** The CLI subagent this thread mirrors works, while no turn of the thread's own runs: a reply starts one beside it. */
  subagentWorking: Schema.Boolean,
  /** The turn waits on a question it asked: the card above answers it, and nothing runs to stop or steer. */
  answerWait: Schema.Boolean,
  runId: Schema.String,
  pending: Schema.Array(Pending),
  /** Files still being read into the composer: a Send or Queue pressed now waits for them (`thread-view-part.ts` `held`). */
  preparing: Schema.Number,
  /** What Enter does while a turn runs (`web.busyEnter`): queue the draft, or steer the turn. */
  busyEnter: Schema.Literals(['queue', 'steer']),
})
export type ComposerFacts = typeof ComposerFacts.Type

const emptyFacts: ComposerFacts = {
  scope: '',
  threadId: '',
  draft: '',
  recalling: false,
  busy: false,
  subagentWorking: false,
  answerWait: false,
  runId: '',
  pending: [],
  preparing: 0,
  busyEnter: 'queue',
}

const sameOtherFacts = (left: ComposerFacts, right: ComposerFacts): boolean =>
  left.scope === right.scope &&
  left.threadId === right.threadId &&
  left.draftCaret === right.draftCaret &&
  left.recalling === right.recalling &&
  left.busy === right.busy &&
  left.subagentWorking === right.subagentWorking &&
  left.answerWait === right.answerWait &&
  left.runId === right.runId &&
  left.pending === right.pending &&
  left.preparing === right.preparing &&
  left.busyEnter === right.busyEnter

const sameFacts = (left: ComposerFacts, right: ComposerFacts): boolean => left.draft === right.draft && sameOtherFacts(left, right)

/** Whether two facts draw the same composer when only their draft differs (a composer-originated keystroke echoes). */
export const sameComposerFactsBesidesDraft = sameOtherFacts

/** One channel per thread tab, by the layout's panel id. */
export const composerChannels = makePanelChannels({ empty: emptyFacts, same: sameFacts })
