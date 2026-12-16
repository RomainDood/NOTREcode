import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import type { RenderSpec } from '@notrecode/runtime-contracts/render'
import {
  computeAdapterCreate,
  computeAdapterDestroy,
  computeAdapterFork,
  computeAdapterForkBatch,
  computeAdapterProbe,
  computeAdapterStart,
  computeFork,
  computeGet,
  computeList,
  computeProviders,
  computeProvision,
  computeRelease,
} from './contracts.ts'

const machineColumns: Exposure = {
  _tag: 'Tool',
  operation: computeList.id,
  render: {
    _tag: 'Table',
    columns: [
      { label: 'machine', value: '{id}' },
      { label: 'provider', value: '{provider}' },
      { label: 'state', value: '{state}' },
      { label: 'labels', value: '{spec.labels|join:,|default:-}' },
      { label: 'cost', value: '{costMicros|dollars}' },
    ],
    empty: 'no machines; `notre compute provision --provider local` starts one',
  },
}

const machineText = (title: string): RenderSpec => ({
  _tag: 'Text',
  lines: [
    `${title} {id} on {provider}: {state}`,
    '[[worker {workerId}]]',
    '[[reason: {reason}]]',
    '[[forked from {forkedFrom}]]',
    '[[isolation {isolation.kind} ({isolation.via})]]',
    '[[warning: {isolation.warning}]]',
    '[[labels {spec.labels|join:,}]]',
    'cost {costMicros|dollars} at {costMicrosPerHour|dollars}/h, idle TTL {idleTtlMs} ms',
    { status: '[[provisioning run {runId} (notre runs timeline {runId})]]' },
  ],
})

/** Every channel: agent tool, MCP tool, generated `notre` command and palette action, each with its text rendering. */
export const computeExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: computeProviders.id,
    render: {
      _tag: 'Table',
      columns: [
        { label: 'provider', value: '{provider}' },
        { label: 'ready', value: '{configured|map:true=yes,*=no}' },
        { label: 'per hour', value: '{costMicrosPerHour|dollars}' },
        { label: 'supports', value: '{supports|join:,|default:-}' },
        { label: 'can', value: '{capabilities|join:,|default:-}' },
        { label: 'hint', value: '{hint|default:}' },
      ],
      empty: 'no compute provider is enabled; `notre help compute` names the adapters',
    },
  },
  { _tag: 'Tool', operation: computeProvision.id, render: machineText('provisioned') },
  machineColumns,
  { _tag: 'Tool', operation: computeGet.id, render: machineText('machine') },
  { _tag: 'Tool', operation: computeRelease.id, destructive: true, render: machineText('released') },
  {
    _tag: 'Tool',
    operation: computeFork.id,
    render: {
      _tag: 'Table',
      columns: [
        { label: 'machine', value: '{id}' },
        { label: 'forked from', value: '{forkedFrom}' },
        { label: 'state', value: '{state}' },
        { label: 'isolation', value: '{isolation.kind|default:-}' },
        { label: 'worker', value: '{workerId|default:-}' },
      ],
      empty: 'no copies were made; `notre compute fork <machine>` makes one',
    },
  },
  { _tag: 'Internal', operation: computeAdapterCreate.id, reason: 'adapter seam: compute.provision calls it inside its durable run' },
  { _tag: 'Internal', operation: computeAdapterStart.id, reason: 'adapter seam: carries the one-time enrollment token, never offered as a tool' },
  { _tag: 'Internal', operation: computeAdapterDestroy.id, reason: 'adapter seam: compute.release is the user-facing path' },
  {
    _tag: 'Internal',
    operation: computeAdapterForkBatch.id,
    reason: "adapter seam: compute.fork calls it once before the copies' durable runs",
  },
  { _tag: 'Internal', operation: computeAdapterFork.id, reason: "adapter seam: compute.fork calls it inside each copy's durable run" },
  { _tag: 'Internal', operation: computeAdapterProbe.id, reason: 'adapter seam: the compute health probe asks whether a provisioned machine still responds' },
]

/** The text rendering a channel uses for a compute operation's output (the hand-written `notre compute` commands too). */
export const computeRender = (operation: string): RenderSpec | undefined => {
  const entry = computeExposures.find(exposure => exposure._tag === 'Tool' && exposure.operation === operation)
  return entry?._tag === 'Tool' ? entry.render : undefined
}
