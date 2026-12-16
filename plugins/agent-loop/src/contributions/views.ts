import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { contextStatusItem, contextUpdatedRow, liveWorkItem, runningToolItem, turnWorkItem } from '../ui-metadata.ts'
import type { ContributionDomain } from './sources.ts'

/** The loop's own web islands: the reminder row, the Working row with the tool it runs, and the context status item. */
export const viewsDomain: ContributionDomain = {
  file: 'views.ts',
  order: 2,
  build: () =>
    Effect.succeed([
      // The reminder the loop posts when its runtime context changed, drawn as one quiet row in the timeline.
      contributeUi({ plugin: 'agent-loop', part: 'timeline', entries: [contextUpdatedRow, turnWorkItem] }),
      // The running turn above and beside the composer: the Working row and the tool it runs now.
      contributeUi({ plugin: 'agent-loop', part: 'composer', entries: [liveWorkItem, runningToolItem] }),
      contributeUi({ plugin: 'agent-loop', part: 'status', entries: [contextStatusItem] }),
    ]),
}
