import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { commentsAdd, commentsList, commentsResolve, commentsWatch } from './contracts.ts'

const comments = {
  _tag: 'Text',
  lines: [
    {
      each: 'comments',
      lines: ['{id|head:8}\t{anchor.id|head:8}\t[[{author.name}]]\t{text|firstLine|head:60}'],
      empty: 'no comments on {thread}',
    },
  ],
} as const

const one = { _tag: 'Text', lines: ['{id|head:8}\t{anchor.id|head:8}\t{text|firstLine|head:60}'] } as const

const threadArgument = [{ field: 'thread', env: 'NOTRE_THREAD_ID' }]

/** The comments on every channel: agent tools, MCP tools, `notre comments list|add|resolve` and the web palette. */
export const exposures = whenLoaded(
  exposeTools({
    name: 'comments',
    entries: [
      { _tag: 'Tool', operation: commentsList.id, cli: { positional: threadArgument, capabilities: [] }, render: comments },
      { _tag: 'Tool', operation: commentsAdd.id, cli: { positional: threadArgument }, render: one },
      { _tag: 'Tool', operation: commentsResolve.id, cli: { positional: threadArgument }, render: one },
      {
        _tag: 'Internal',
        operation: commentsWatch.id,
        reason: 'subscription: a thread’s message discussion follows its comments as they change; comments.list is the exposed read',
      },
    ],
  }),
)
