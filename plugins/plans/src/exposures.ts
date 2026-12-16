import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import {
  plansApprove,
  plansCancel,
  plansExtend,
  plansFromTodos,
  plansGet,
  plansList,
  plansPause,
  plansPreviewOrders,
  plansReject,
  plansResume,
  plansStart,
  plansWatch,
} from './contracts.ts'

const planLine = '{id|head:8}\t{state}\t{steps} steps\t{title|firstLine|head:60}[[\t{currentStep}]]'

/** One plan in full: the CLI's `notre plans show`, the TUI header and the palette print the same lines. */
const detail = (at = '') => [
  `plan {${at}id} · {${at}state} · {${at}steps} steps[[ · step {${at}currentStep}]]`,
  `thread {${at}threadId} · run {${at}runId}`,
  `{${at}title}`,
  { each: 'steps', lines: ['  {key}\t{state}\t{rounds} rounds\t{condition._tag}[[\t{title}]]'] },
]

const threadArgument = [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }]

/**
 * Every plan operation on every channel (agent tool, MCP tool, `notre plans …`, the web palette) from this one
 * declaration. A run that changes the plan prints the plan; `plans.get` prints its steps and their conditions.
 */
export const planExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: plansGet.id,
    cli: { path: ['plans', 'show'], aliases: [['plans', 'get']], positional: threadArgument, capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{plan|missing:none}', lines: ['no plan on this thread; `notre plans start <thread>` starts one from its todos.'] },
        { when: '{plan.plan.id}', lines: detail('plan.plan.') },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: plansList.id,
    cli: { capabilities: [], flags: { threadId: 'thread' } },
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: [planLine], empty: 'no plans yet; `notre plans start {@input.threadId|default:<thread>}` starts one.' }],
    },
  },
  {
    _tag: 'Tool',
    operation: plansStart.id,
    cli: { positional: threadArgument, capabilities: [] },
    render: { _tag: 'Text', lines: [planLine] },
  },
  {
    _tag: 'Tool',
    operation: plansFromTodos.id,
    cli: { positional: threadArgument, capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        'draft · {title} · {steps|count} steps',
        { each: 'steps', lines: ['  {key}\t{condition._tag}[[\t{title}]]'] },
        'start it with: notre plans start, passing this draft as the plan',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: plansPreviewOrders.id,
    cli: { path: ['plans', 'preview-orders'], flags: { version: 'orders-version' }, capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        '{count} orders onto {landing} at {base|head:12}',
        { each: 'orders', lines: ['  {key}\t{itemId}\t{agent}[[ · {model}]][[\t{title}]]', '    own: {own|join:, }', '[[    host hint: {hostHint}]]'] },
        'packet {digest}',
      ],
    },
  },
  { _tag: 'Tool', operation: plansPause.id, cli: { positional: ['id'], capabilities: [] }, render: { _tag: 'Text', lines: [planLine] } },
  { _tag: 'Tool', operation: plansResume.id, cli: { positional: ['id'] }, render: { _tag: 'Text', lines: [planLine] } },
  { _tag: 'Tool', operation: plansCancel.id, cli: { positional: ['id'], capabilities: [] }, render: { _tag: 'Text', lines: [planLine] } },
  { _tag: 'Tool', operation: plansExtend.id, cli: { positional: ['id'] }, render: { _tag: 'Text', lines: [planLine] } },
  { _tag: 'Tool', operation: plansApprove.id, cli: { positional: ['id'], capabilities: [] }, render: { _tag: 'Text', lines: [planLine] } },
  { _tag: 'Tool', operation: plansReject.id, cli: { positional: ['id'], capabilities: [] }, render: { _tag: 'Text', lines: [planLine] } },
  {
    _tag: 'Internal',
    operation: plansWatch.id,
    reason: 'subscription: an open plan follows its runs live; plans.get and plans.list are the exposed reads',
  },
]
