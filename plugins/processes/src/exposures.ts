import type { Exposure } from '@notrecode/runtime-contracts/exposure'

const processLine = '{name}\t{status}\t{pid|default:-}\t{updatedAt|time}\t{command}[[\t{note}]]'

/** The harness catalog’s processes rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'processes.list',
    cli: { capabilities: ['tools', 'processes'], aliases: [['ps']] },
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: [processLine], empty: 'no processes yet; `notre processes start <name> "<command>"` starts one.' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'processes.count',
    cli: { capabilities: ['tools', 'processes'] },
    render: { _tag: 'Text', lines: ['running  {running}', 'failed   {failed}'] },
  },

  { _tag: 'Tool', operation: 'processes.logs' },

  {
    _tag: 'Tool',
    operation: 'processes.limits',
    cli: { capabilities: ['tools', 'processes'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'limits',
          lines: ['{command|pad:16} max {max}  {mode}[[  wait {waitMs} ms]]'],
          empty: 'no per-command limits configured (plugins.builtin.processes.config.limits)',
        },
      ],
    },
  },

  {
    _tag: 'Internal',
    operation: 'processes.guardAcquire',
    reason: 'spawn guard seam: shell, code-intel and supervised starts claim a slot through it; no tool',
  },
  { _tag: 'Internal', operation: 'processes.guardRelease', reason: 'spawn guard seam: releases a slot when the spawned process ends; no tool' },

  {
    _tag: 'Tool',
    operation: 'processes.probe',
    cli: { capabilities: ['tools', 'processes'], positional: ['url'] },
    render: { _tag: 'Text', lines: ['{verdict}  {url}', { status: '{detail}' }] },
  },

  {
    _tag: 'Tool',
    operation: 'processes.start',
    cli: { capabilities: ['tools', 'processes'], positional: ['name', 'command'] },
    render: {
      _tag: 'Text',
      lines: [processLine, { status: 'logs: notre processes logs {name} -f' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'processes.stop',
    cli: { capabilities: ['tools', 'processes'], positional: ['name'] },
    render: { _tag: 'Text', lines: [processLine] },
  },

  {
    _tag: 'Tool',
    operation: 'processes.restart',
    cli: { capabilities: ['tools', 'processes'], positional: ['name'] },
    render: { _tag: 'Text', lines: [processLine] },
  },

  {
    _tag: 'Tool',
    operation: 'processes.input',
    cli: { capabilities: ['tools', 'processes'], positional: ['name', 'data'] },
  },

  {
    _tag: 'Tool',
    operation: 'processes.resize',
    cli: { capabilities: ['tools', 'processes'], positional: ['name'] },
  },

  { _tag: 'Internal', operation: 'processes.follow', reason: 'subscription: `notre processes logs --follow` streams it; processes.logs is the exposed read' },

  {
    _tag: 'Internal',
    operation: 'processes.statusLines',
    reason: 'status rows: `notre status` reads them through ui.statusItems; processes.list is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'processes.scratchDeclare',
    reason: 'portal move seam: a managed process declares how its own state follows it to another machine',
  },

  {
    _tag: 'Internal',
    operation: 'processes.scratchPark',
    reason: 'portal move seam: the portals plugin parks a process’s declared data before moving its route',
  },

  {
    _tag: 'Internal',
    operation: 'processes.scratchRestore',
    reason: 'portal move seam: the portals plugin restores a parked process under a new move epoch before moving its route',
  },

  { _tag: 'Internal', operation: 'processes.scratchList', reason: 'portal move seam: what a portal move trusts before it moves a route' },
]

/**
 * The supervisor's own row: it stops the supervisor while `processes` is disabled (`processes-supervisor` stays loaded),
 * so the command cannot live in the processes catalog that turns off with it.
 */
export const supervisorEntries: ReadonlyArray<Exposure> = [{ _tag: 'Tool', operation: 'processes.shutdown', destructive: true }]
