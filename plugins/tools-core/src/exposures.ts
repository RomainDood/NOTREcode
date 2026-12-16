import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const threadArgument = (field: string) => ({ field, env: 'NOTRE_THREAD_ID' })

/** The harness catalog’s tools-core rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'approvals.getMode',
    // Every other thread command takes the thread positionally; a scope with no field of its own falls back to the
    // thread the command runs in.
    cli: { positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{mode} mode, from the {source}{@input.thread|missing:  (every thread of this project)}',
        '{mode|map:ask=every change asks; widen it with `notre approvals set-mode`,auto-edit=file edits run unasked; shell and network still ask,full-access=nothing asks: tools, processes and MCP writes run unasked,full-auto=nothing asks: tools, processes and MCP writes run unasked}',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'approvals.setMode',
    render: {
      _tag: 'Text',
      lines: ['{level} {id}  →  {mode|default:no explicit mode: it inherits again}', 'next: `notre config set approvals.mode <mode>` keeps it past this run'],
    },
  },

  { _tag: 'Internal', operation: 'workspace.root', reason: 'agent tool: the thread workspace every file and shell tool resolves against' },

  { _tag: 'Internal', operation: 'fs.read', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },

  { _tag: 'Internal', operation: 'fs.readImage', reason: 'the timeline image preview (base64 a page draws); agents read files with fs.read' },

  { _tag: 'Internal', operation: 'fs.write', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },

  { _tag: 'Internal', operation: 'fs.edit', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },

  { _tag: 'Internal', operation: 'fs.applyPatch', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },

  { _tag: 'Internal', operation: 'fs.glob', reason: 'agent tool scoped to a thread workspace; a person uses their shell' },

  { _tag: 'Internal', operation: 'fs.grep', reason: 'agent tool scoped to a thread workspace; a person uses their shell' },

  { _tag: 'Internal', operation: 'fs.mentions', reason: 'composer completion source; agents use fs.glob' },

  { _tag: 'Internal', operation: 'fs.list', reason: 'the Files panel tree (one folder a page draws); agents list with fs.glob' },

  { _tag: 'Internal', operation: 'fs.readText', reason: 'the Files panel viewer (one whole file a page shows); agents read with fs.read' },

  { _tag: 'Internal', operation: 'fs.watch', reason: 'the Files panel live refresh (a file or folder a page shows); agents re-read with fs.read' },

  {
    _tag: 'Tool',
    operation: 'fs.reveal',
    title: 'Show a workspace file in Finder',
    cli: { positional: ['path'], capabilities: [] },
    render: { _tag: 'Text', lines: [{ status: 'shown {path}' }] },
  },

  {
    _tag: 'Tool',
    operation: 'fs.browseRoots',
    render: { _tag: 'Text', lines: ['home\t{home}', { each: 'volumes', lines: ['{name}\t{path}'] }] },
  },

  {
    _tag: 'Tool',
    operation: 'fs.open',
    render: {
      _tag: 'Text',
      lines: [
        '{path}\t{kind}[[ · {bytes} bytes]]{truncated|yes: · truncated}',
        { each: 'entries', lines: ['  {name}\t{type}'] },
        { when: '{kind|map:file=1,text=1}', lines: ['{text|head:400}'] },
      ],
    },
  },

  { _tag: 'Tool', operation: 'workspace.readRoots', render: { _tag: 'Text', lines: ['{roots|join: }'] } },

  {
    _tag: 'Internal',
    operation: 'shell.environment',
    reason: 'shell seam: the shell tool and terminal sessions read their starting environment, which names unredacted variables; it stays in-process',
  },

  {
    _tag: 'Internal',
    operation: 'shell.run',
    reason: 'agent tool scoped to a thread workspace; a person uses their shell (`notre processes start` for long-running ones)',
  },

  { _tag: 'Internal', operation: 'shell.output', reason: 'agent tool: reads a background job shell.run started' },

  { _tag: 'Internal', operation: 'shell.kill', reason: 'agent tool: stops a background job shell.run started' },
]
