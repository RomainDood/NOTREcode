import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { integrationsCancel, integrationsEnqueue, integrationsList, integrationsMove, integrationsRetry, integrationsWatch } from './contracts.ts'
import { landingExposureEntries } from './landing-exposures.ts'

const entryLine = '{id|head:8}\t{status}\t{thread}\t{target}[[\t{note|firstLine|head:80}]]'

/** Every operation on every channel: agent tool, MCP tool, the generated `notre integrations …` and `notre landing …` commands, palette action. */
export const exposures = exposeTools({
  name: 'integration-queue',
  entries: [
    {
      _tag: 'Tool',
      operation: integrationsEnqueue.id,
      cli: { positional: ['thread'] },
      render: { _tag: 'Text', lines: [entryLine] },
    },
    {
      _tag: 'Tool',
      operation: integrationsCancel.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: [entryLine] },
    },
    {
      _tag: 'Tool',
      operation: integrationsRetry.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: [entryLine] },
    },
    {
      _tag: 'Tool',
      operation: integrationsMove.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: [{ each: '', lines: [entryLine], empty: 'nothing waiting in that line' }] },
    },
    {
      _tag: 'Tool',
      operation: integrationsList.id,
      render: {
        _tag: 'Text',
        lines: [{ each: '', lines: [entryLine], empty: 'queue empty; notre integrations enqueue <thread>' }],
      },
    },
    {
      _tag: 'Internal',
      operation: integrationsWatch.id,
      reason: 'subscription: `notre integrations watch` and the queue views follow the line as it changes; integrations.list is the exposed read',
    },
    ...landingExposureEntries,
  ],
})
