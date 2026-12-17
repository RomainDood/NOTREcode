import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { landingDrop, landingEnqueue, landingFleetSetup, landingHistory, landingLog, landingQueue, landingReorder } from './contracts.ts'

/**
 * What `landing.*` offers each channel, as data: the agent tool, the MCP tool, the generated `notre landing …` command and
 * the palette action all read these renderings, so a line of the fleet queue reads the same in a terminal and a palette.
 * `landing.queue` is the one a person reads: a numbered line per entry, its bookmark, where it stands, and the lane and
 * lander when it runs. The two writes answer the queue they leave, so a refusal is visible in the same shape as a read.
 */

const queueEntryLine =
  '{position}. {bookmark}\t{status|map:queued=waiting,running=running,pushed=landed,refused=refused,host-failed=host-failed,cancelled=cancelled}[[\tlane {lane}]][[\t{lander}]][[\tsince {since}]]\t{id}'

const queueLines = {
  _tag: 'Text',
  lines: [
    {
      each: '',
      lines: [queueEntryLine, { when: '{detail}', lines: [{ status: '   {detail|firstLine|brief:160}' }] }],
      empty: 'the fleet landing queue is empty',
    },
  ],
} as const

const historyLine = '{at}\t{bookmark|pad:28}\t{verdict}[[\tgate {gateText}]][[\t{lander}]][[\tlane {lane}]]'

const historyLines = {
  _tag: 'Text',
  lines: [
    {
      when: '{total}',
      lines: [
        { each: 'rows', lines: [historyLine, { when: '{firstRed}', lines: [{ status: '   first red: {firstRed|brief:140}' }] }], empty: 'no verdicts yet' },
      ],
    },
  ],
} as const

export const landingExposureEntries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: landingQueue.id, render: queueLines },
  { _tag: 'Tool', operation: landingHistory.id, render: historyLines },
  { _tag: 'Tool', operation: landingEnqueue.id, cli: { positional: ['id', 'bookmark'] }, render: queueLines },
  { _tag: 'Tool', operation: landingReorder.id, cli: { positional: ['bookmark', 'before'] }, render: queueLines },
  { _tag: 'Tool', operation: landingDrop.id, cli: { positional: ['bookmark'] }, render: queueLines },
  {
    _tag: 'View',
    operation: landingFleetSetup.id,
    reason: 'page-only: the fleet landing setup form reads the queue and ledger paths it starts from; not a command of its own',
  },
  {
    _tag: 'View',
    operation: landingLog.id,
    reason: 'page-only: a refused line’s gate log panel reads the note and log files this host keeps; not a command of its own',
  },
]
