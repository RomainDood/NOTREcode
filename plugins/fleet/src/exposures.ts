import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s fleet rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'fleet.workers' },

  { _tag: 'Tool', operation: 'fleet.enroll' },

  { _tag: 'Tool', operation: 'fleet.run' },

  { _tag: 'Tool', operation: 'tests.plan' },

  { _tag: 'Tool', operation: 'tests.run' },

  { _tag: 'Tool', operation: 'tests.history' },
]
