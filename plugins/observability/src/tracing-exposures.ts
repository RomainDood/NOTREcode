import type { Exposure } from '@notrecode/runtime-contracts/exposure'

const runArgument = { field: 'runId', env: 'NOTRE_RUN_ID' }

/** The harness catalog's tracing rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'traces.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Table',
      rows: 'traces',
      columns: [
        { label: 'STARTED', value: '{startedAt|time}' },
        { label: 'MS', value: '{durationMs|fixed:1}' },
        { label: 'SPANS', value: '{spans}' },
        { label: 'ERR', value: '{errors|unless:0}' },
        { label: 'ROOT', value: '{name}' },
        { label: 'RUN', value: '{runId|default:-}' },
        { label: 'TRACE', value: '{traceId}' },
      ],
      empty: 'no stored traces; turn tracing on with `notre plugins enable tracing`, then run something.',
      after: [{ status: '[[{@count|unless:0} trace(s); open one with `notre traces get <trace>`]]' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'traces.get',
    cli: { capabilities: [], positional: ['traceId'] },
    render: {
      _tag: 'Text',
      lines: [
        'trace {traceId} · {name} · {durationMs|fixed:1} ms · {spans} span(s)[[ · {errors|unless:0} failed]][[ · run {runId}]][[ · plan {planIdentity}]]',
        { each: 'tree', lines: ['{offsetMs|fixed:1|padStart:9} {durationMs|fixed:1|padStart:9} ms  {indent}{name}{status|map:error= ✗,*=}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'analytics.operations',
    cli: {},
    render: {
      _tag: 'Table',
      rows: 'operations',
      columns: [
        { label: 'OPERATION', value: '{operationId}' },
        { label: 'PLUGIN', value: '{plugin|default:(none)}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'FAIL', value: '{failures|unless:0}' },
        { label: 'RATE', value: '{failureRate|fixed:3}' },
        { label: 'P50 MS', value: '{p50Ms|fixed:1}' },
        { label: 'P95 MS', value: '{p95Ms|fixed:1}' },
      ],
      empty: 'no stored spans; turn tracing on with `notre plugins enable tracing`, then run something.',
      after: [{ status: '[[{@count|unless:0} operation(s) totalled; --since, --plugin and --limit narrow the same rows]]' }],
    },
  },

  { _tag: 'Tool', operation: 'analytics.skills' },

  {
    _tag: 'Tool',
    operation: 'runs.inspect',
    cli: { capabilities: [], positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        'run {run.runId} · {run.kind} · {run.state}[[: {run.reason}]][[ · {duration}]][[ · thread {run.threadId}]][[ · plan {run.planIdentity}]]',
        '',
        'timeline',
        {
          each: 'timeline',
          empty: '  (no journal entries)',
          lines: ['  {offset|padStart:8}  {kind|pad:12} {name}  {status}[[ · {duration}]][[ · {attempts|unless:1} attempts]][[  {detail}]]'],
        },
        '',
        'spans',
        {
          each: 'traces',
          empty: '  (no stored traces: enable the tracing plugin before the run)',
          lines: [{ each: 'tree', lines: ['  {offsetMs|fixed:1|padStart:9} {durationMs|fixed:1|padStart:9} ms  {indent}{name}{status|map:error= ✗,*=}'] }],
        },
        '',
        'decisions',
        {
          each: 'decisions',
          empty: '  (no guard verdicts recorded)',
          lines: ['  {at|time}  {verdict._tag|pad:6} {contribution} on {operationId}[[: {verdict.reason}]][[ (approved by {approvedBy})]]'],
        },
        '',
        'usage',
        {
          each: 'usage',
          empty: '  (no usage recorded in the run thread)',
          lines: ['  {key|default:-}  {calls} call(s)  in {inputTokens} out {outputTokens}  {costMicros|dollars}'],
        },
        { each: 'missing', lines: [{ status: 'not joined: {.}' }] },
      ],
    },
  },
]
