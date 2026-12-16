import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { annotationsAdd, annotationsList, annotationsRemove, annotationsReveal, annotationsSend, annotationsUpdate, annotationsWatch } from './contracts.ts'

const drafts = {
  _tag: 'Text',
  lines: [
    {
      each: 'annotations',
      lines: ['{index}\t{id|head:8}\t{text|firstLine|head:60}[[\t— {comment|firstLine|head:60}]]'],
      empty: 'no draft annotations on {threadId}',
    },
  ],
} as const

const threadArgument = [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }]

/**
 * The drafts on every channel: agent tools, MCP tools, `notre annotations list|add|update|remove|reveal|send` and the web
 * palette. Deleting is destructive (it takes `confirm: true`); every write prints the drafts it leaves.
 */
export const exposures = whenLoaded(
  exposeTools({
    name: 'annotations',
    entries: [
      { _tag: 'Tool', operation: annotationsList.id, cli: { positional: threadArgument, capabilities: [] }, render: drafts },
      { _tag: 'Tool', operation: annotationsAdd.id, cli: { positional: threadArgument }, render: drafts },
      { _tag: 'Tool', operation: annotationsUpdate.id, cli: { positional: threadArgument }, render: drafts },
      { _tag: 'Tool', operation: annotationsRemove.id, destructive: true, cli: { positional: threadArgument }, render: drafts },
      {
        _tag: 'Tool',
        operation: annotationsReveal.id,
        cli: { positional: threadArgument },
        render: { _tag: 'Text', lines: ['showing {index}\t{text|firstLine|head:60}'] },
      },
      {
        _tag: 'Tool',
        operation: annotationsSend.id,
        cli: { positional: threadArgument },
        render: { _tag: 'Text', lines: ['sent to {threadId}\tmessage {messageId|head:8}'] },
      },
      {
        _tag: 'Internal',
        operation: annotationsWatch.id,
        reason: 'subscription: the annotations panel and thread chips follow drafts and reveals as they change; annotations.list is the exposed read',
      },
    ],
  }),
)
