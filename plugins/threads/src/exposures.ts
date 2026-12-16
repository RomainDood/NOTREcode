import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const threadArgument = (field: string) => ({ field, env: 'NOTRE_THREAD_ID' })

/** One tree node, indented by depth, with how it left its parent (`fork@3`, `delegation`, `handoff@12`). */
const treeLine =
  '{depth|map:0=,1=└ ,2=  └ ,3=    └ ,4=      └ ,*=        └ }{thread.id}  {thread.title}[[  ({parent.kind}[[@{parent.seq}]])]]  {messages} msg{thread.archivedAt|present:  archived}'

/** One message after the fork point: who wrote it, then its first text line (tool calls and results have none). */
const diffMessage = {
  each: 'parts',
  where: { field: '_tag', equals: 'Text' },
  take: 1,
  lines: ['  [{seq}] {author.id}: {text|firstLine|head:100}'],
  empty: '  [{seq}] {author.id}: (tool activity)',
}

/** The harness catalog’s threads rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'threads.list',
    cli: { capabilities: [], flags: { includeArchived: 'all' } },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{id}\t{updatedAt|time}\t{title}'],
          empty: 'no threads yet; create one with `notre threads new "<title>"`, and `notre threads list --all` shows the archived ones.',
        },
        { status: '[[more threads: notre threads list --cursor {next}]]' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.search',
    cli: { capabilities: [], positional: ['query'], flags: { includeArchived: 'all' } },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'hits',
          lines: ['{thread.id}\t{thread.title}\t{matches} match(es)\t{snippet}[[\tarchived {thread.archivedAt|time}]]'],
          empty: 'no thread matched.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.rename',
    cli: { capabilities: [], positional: [threadArgument('thread'), 'title'] },
    render: { _tag: 'Text', lines: ['{id}\t{title}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.setProject',
    cli: { capabilities: [], path: ['threads', 'set-project'], positional: [threadArgument('thread'), 'project'] },
    render: { _tag: 'Text', lines: ['{id}\t{project}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.archive',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['archived {id}[[ since {archivedAt|time}]]\t{title}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.unarchive',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['unarchived {id}\t{title}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.mark',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: ['{thread}\tpinned {pinned|yes:yes}{pinned|no:no}\tdone {done|yes:yes}{done|no:no}[[\tsnoozed until {snoozedUntil|time}]]'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.facts',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'facts',
          lines: ['{thread}\t{state}{pinned|yes:\tpinned}{done|yes:\tdone}{unread|yes:\tunread}[[\t{snoozedUntil|time}]]'],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.counts',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: ['all {all} · archived {archived} · pinned {pinned} · done {done} · unread {unread} · working {working} · attention {attention}'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.seen',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['{thread}\t{seq}[[\t{at|time}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.seenMany',
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: [{ each: 'seen', lines: ['{thread}\t{seq}[[\t{at|time}]]'] }] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.see',
    cli: { capabilities: [], positional: [threadArgument('thread'), 'seq'] },
    render: { _tag: 'Text', lines: ['{thread}\t{seq}[[\t{at|time}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.purgeable',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{thread.id}\t{thread.archivedAt|time}\t{messages} msg\t{thread.title}'],
          empty: 'nothing archived long enough; archive first with notre threads archive',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.purge',
    cli: { capabilities: [], positional: ['threads'] },
    render: { _tag: 'Text', lines: ['purged {purged|count}[[, skipped {skipped|count}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.housekeeping',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{thread.id}\tarchives {archivesAt|time}[[\tkept: {kept}]]\t{thread.title}', { each: 'holds', lines: ['  held by {by}: {reason} → {hint}'] }],
          empty: 'no thread has settled yet.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.archiveHolds',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'holds', lines: ['{by}: {reason} → {hint}'], empty: 'nothing holds this thread; auto-archive may archive it once idle.' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'projects.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'projects', lines: ['{path}\t{threads} open\t{lastUsedAt|time}'], empty: 'no projects yet; next: notre projects add <dir>' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'projects.browse',
    cli: { capabilities: [], positional: ['path'] },
    render: {
      _tag: 'Text',
      lines: [
        '{directory}',
        { each: 'folders', lines: ['{name}/{repository|yes:\trepository}'], empty: 'no folders here; type another path.' },
        { status: '{truncated|yes:more folders match; type more of the name.}' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'projects.add',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['added {path}; next: notre threads new --project {path}'] },
  },

  {
    _tag: 'Tool',
    operation: 'projects.remove',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['{removed|yes:removed}{removed|no:not a project:} {path}'] },
  },

  {
    _tag: 'Tool',
    operation: 'projects.move',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['moved {path}; the rail shows the new order'] },
  },

  { _tag: 'Tool', operation: 'threads.export', cli: { capabilities: [], flags: { threadId: 'thread' }, positional: [threadArgument('threadId')] } },

  { _tag: 'Tool', operation: 'threads.import' },

  {
    _tag: 'Tool',
    operation: 'threads.fork',
    cli: { capabilities: [], flags: { threadId: 'thread' }, positional: [threadArgument('threadId'), 'atSeq'] },
    render: { _tag: 'Text', lines: ['{id}', '{title}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.tree',
    cli: { capabilities: [], flags: { threadId: 'thread' }, positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'nodes', lines: [treeLine] }, { status: '{truncated|yes:more threads belong to this tree; raise --limit.}' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.model',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{thread}\t{current.model|default:no answer yet}[[ · {current.effort}]][[ · {current.provider}]]',
        '[[parent {parent.threadId} ({parent.kind}) on {parent.model.model} · {origin}]]',
        {
          each: 'changes',
          lines: ['{at|time}\t#{seq}\t{reason}\t[[{from.model} → ]]{to.model}[[ · {to.effort}]][[\tby {by}]][[\t{detail}]]'],
          empty: 'no model has answered on this thread yet.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.replay',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{thread}\tthrough seq {through}[[\t{truncated|yes:older messages left out}]]',
        {
          each: 'markers',
          lines: ['{at|time}\t#{seq}\t{kind}\t{actor}\t{label}[[\t{failed|yes:failed}]]'],
          empty: 'nothing has happened in this thread yet.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.diff',
    cli: { capabilities: [], flags: { threadId: 'thread', otherThreadId: 'other' }, positional: [threadArgument('threadId'), 'otherThreadId'] },
    render: {
      _tag: 'Text',
      lines: [
        '{relation}\t{common} common message(s) through seq {commonSeq}',
        ...(['left', 'right'] as const).flatMap(side => [
          `── {${side}.thread.id}  {${side}.thread.title}  +{${side}.after}`,
          { each: `${side}.messages`, lines: [diffMessage], empty: '  (nothing after the fork point)' },
        ]),
      ],
    },
  },

  { _tag: 'Internal', operation: 'threads.link', reason: 'lineage seam: delegation and handoff record a thread’s parent; threads.tree is the exposed read' },

  {
    _tag: 'Internal',
    operation: 'threads.placementFacts',
    reason:
      'Internal to `threads.counts`: every unarchived thread’s placement facts in one read per plugin; threads.counts and threads.facts are the exposed reads',
  },

  {
    _tag: 'Internal',
    operation: 'presence.get',
    reason: 'process-local subset the inbox reads; presence.list (presence plugin) is the public answer and merges it',
  },

  { _tag: 'Internal', operation: 'threads.watch', reason: 'subscription: the thread list and `notre threads tail` follow it; tools are unary calls' },
]
