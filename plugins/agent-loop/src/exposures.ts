import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { agentContext } from './context-contracts.ts'
import { agentContextInject } from './context-injection-contracts.ts'
import { agentMode, agentPlanApprove } from './mode-contracts.ts'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const thread = (field: string) => ({ field, env: 'NOTRE_THREAD_ID' })

/**
 * Every command boots the full profile: the prompt needs the tools, instructions and memory plugins, approving a plan
 * starts a turn.
 *
 * The context inspector, plan mode and plan approval on every channel: agent tools, MCP tools, `notre context`,
 * `notre mode`, `notre plan approve` and web palette actions, from these entries. `agent.context` keeps its harness entry; the
 * fields here win.
 */
export const agentLoopExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: agentContext.id,
    title: 'Context inspector',
    cli: { path: ['context'], aliases: [['agent', 'context']], positional: [thread('threadId')] },
    render: {
      _tag: 'Text',
      lines: [
        '{agent} · {model} · {mode} mode',
        'window  {window.used}/{window.size} tokens ({window.percent}%) · compacts at {window.compactAt}',
        'prefix  {prefix.tokens} tokens frozen · hash {prefix.hash}',
        '[[cache   {cache.hitPercent}% of {cache.inputTokens} prompt tokens served from the provider cache over {cache.calls} calls]]',
        '{cache|missing:cache   no model calls recorded on this thread yet}',
        '[[miss    step {cacheBreak.step} of run {cacheBreak.runId}: the {cacheBreak.section} changed]]',
        '',
        { each: 'breakdown', lines: ['{section|pad:13}{tokens|padStart:8} tokens{percent|padStart:7}%  {prefix|yes:frozen}{prefix|no:grows}'] },
        '',
        '{compaction.wouldRun|yes:compaction runs before the next model call}{compaction.wouldRun|no:compaction not needed yet}{compaction.enabled|no: (disabled)}',
        '[[  would prune {compaction.prune.results|unless:0} old tool results (~{compaction.prune.tokens} tokens)]]',
        '[[  would summarize {compaction.summarize.messages|unless:0} messages through seq {compaction.summarize.throughSeq} (~{compaction.summarize.tokens} tokens)]]',
        { when: '{instructions|count|unless:0}', lines: ['', { each: 'instructions', lines: ['instructions {.}'] }] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: agentMode.id,
    title: 'Plan or build mode',
    cli: { path: ['mode'], positional: [thread('threadId'), 'mode'] },
    render: {
      _tag: 'Text',
      lines: [
        '{threadId}\t{mode} mode (was {previous})',
        '{mode|map:plan=read-only: the agent explores and answers with a plan; approve it with `notre plan approve`,*=}',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: agentPlanApprove.id,
    title: 'Approve plan',
    cli: { path: ['plan', 'approve'], positional: [thread('threadId')] },
    render: {
      _tag: 'Text',
      lines: ['{threadId}\tbuild mode · plan from seq {planSeq} posted as seq {messageSeq}', '[[started run {runId}]]'],
    },
  },
  {
    _tag: 'Internal',
    operation: agentContextInject.id,
    reason: 'only the agent loop invokes it, once per model step; plugins add to it through its finalize phase',
  },
]

/** The harness catalog’s agent-loop rows, moved next to the plugin that owns them (composition wave 6c). */
export const catalogEntries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'agents.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{id}\t{model|default:(no model)}\t{approvalMode}\t{tools|count:available}/{tools|count} tools\t{description}{isDefault|yes:\t(default)}'],
          empty: 'no agents configured; the default agent is always available.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'agents.get',
    cli: { capabilities: ['agent-loop'], path: ['agents', 'show'], aliases: [['agents', 'get']] },
    render: {
      _tag: 'Text',
      lines: [
        '{id}\t{description}{isDefault|yes:\t(default)}',
        'model     {model|default:(no model)}',
        // An agent with no configured cap says so instead of hiding the line (owner decision 2026-12-06: unset means no cap).
        'approvals {approvalMode} · maxSteps {maxSteps|default:no cap}',
        'system    {systemPrompt}',
        { each: 'tools', lines: ['tool      {operationId} ({toolName}){available|no: — not loaded}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'agent.tools',
    // Reading a tool set is two questions — what every call carries, and what a search can still find — so it answers
    // as those two lists with their counts, not as the operation's JSON.
    cli: { flags: { threadId: 'thread' } },
    render: {
      _tag: 'Text',
      lines: [
        'agent {agent}  ·  {mode|map:none=no tool catalog,eager=the whole catalog in every call,deferred=deferred catalog (tools.search)}',
        'offers {offered.tools} tools (~{offered.estimatedTokens} tokens per call)',
        '',
        'ALWAYS LOADED ({alwaysLoaded|count})',
        { each: 'alwaysLoaded', lines: ['  {toolName|pad:22}{operationId}'] },
        { when: '{mode|map:none=1,*=}', lines: ['', 'no catalog: this agent only ever sees the tools above'] },
        {
          when: '{mode|map:deferred=1,*=}',
          lines: [
            '',
            'DEFERRED (search with tools.search)',
            '{catalog.size} more tools (~{catalog.estimatedTokens} tokens), found one search at a time',
            { each: 'loaded', lines: ['  loaded  {toolName|pad:22}{operationId}'], empty: '  none found on this thread yet' },
          ],
        },
        { when: '{mode|map:eager=1,*=}', lines: ['', 'CATALOG  {catalog.size} tools (~{catalog.estimatedTokens} tokens) in every call'] },
      ],
    },
  },

  { _tag: 'Tool', operation: 'agent.context' },

  { _tag: 'Tool', operation: 'agents.ofThread', render: { _tag: 'Text', lines: ['{id}\t{name|default:(unnamed)}'] } },

  { _tag: 'Tool', operation: 'agent.steer' },

  { _tag: 'Tool', operation: 'agent.interrupt' },

  {
    _tag: 'Tool',
    operation: 'agent.queue.list',
    render: {
      _tag: 'Text',
      lines: ['paused: {paused|yes:yes}{paused|no:no}', { each: 'messages', lines: ['{id}\t{state}\t{text|firstLine|head:80}'], empty: 'nothing is queued.' }],
    },
  },

  { _tag: 'Tool', operation: 'agent.queue.add', render: { _tag: 'Text', lines: ['queued {queued.id}\t{queued.state}\t{queued.text|firstLine|head:80}'] } },

  { _tag: 'Tool', operation: 'agent.queue.remove', render: { _tag: 'Text', lines: ['{removed.id|default:nothing}\tremoved {removed.text|default:}'] } },

  {
    _tag: 'Tool',
    operation: 'agent.queue.move',
    render: {
      _tag: 'Text',
      lines: ['moved: {moved|yes:yes}{moved|no:no}', { each: 'messages', lines: ['  {id}\t{state}\t{text|firstLine|head:80}'] }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'agent.queue.transfer',
    render: { _tag: 'Text', lines: ['moved {moved.id|default:nothing}[[ into the composer draft]]\t{drafted|yes:yes}{drafted|no:no}'] },
  },

  { _tag: 'Tool', operation: 'agent.queue.send', render: { _tag: 'Text', lines: ['sent {sent.runId|default:nothing}'] } },

  { _tag: 'Tool', operation: 'agent.queue.pause', render: { _tag: 'Text', lines: ['paused: {paused|yes:yes}{paused|no:no}'] } },

  { _tag: 'Tool', operation: 'agent.queue.resume', render: { _tag: 'Text', lines: ['paused: {paused|yes:yes}{paused|no:no}[[; sent {sent.runId}]]'] } },

  {
    _tag: 'Tool',
    operation: 'agent.threadRoute',
    render: { _tag: 'Text', lines: ['{source}\t{route.model|default:(none)}[[ · {route.account}]][[ · {route.effort}]]'] },
  },

  { _tag: 'Tool', operation: 'context.compact' },

  { _tag: 'Internal', operation: 'agent.events', reason: 'subscription: turn progress the REPL, TUI and web views draw; runs.get is the exposed read' },

  {
    _tag: 'Internal',
    operation: 'agent.stopCheck',
    reason: 'seam: the agent loop asks it before a turn stops; Stop hooks and policies answer it with a finalize',
  },

  {
    _tag: 'Internal',
    operation: 'agent.run',
    reason: 'starts a model turn on pending messages: chat, -p, the REPL and the web composer call it after messages.send',
  },
]
