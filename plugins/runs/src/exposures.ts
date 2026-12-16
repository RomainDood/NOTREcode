import { type Exposure, exposeTools } from '@notrecode/runtime-contracts/exposure'

const runArgument = { field: 'runId', env: 'NOTRE_RUN_ID' }

/** Every runs operation on every channel, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'runs.kinds',
    render: {
      _tag: 'Table',
      columns: [
        { label: 'KIND', value: '{kind}' },
        // Prose: `brief` cuts it at a word, so every row stays one line a terminal does not have to wrap.
        { label: 'DESCRIPTION', value: '{description|brief:60}' },
      ],
      empty: 'no run kind is registered in this home',
      after: ['[[{@count|map:0=next: notre plugins enable agent-loop — a plugin adds its kind with `runKind`,*=}]]'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.list',
    cli: { capabilities: [], flags: { states: 'state', threadId: 'thread' } },
    // Ids short (a run id resolves from its first 8 characters everywhere) so a row fits 80 cells with the state it is in.
    render: {
      _tag: 'Table',
      columns: [
        { label: 'RUN', value: '{runId|head:8}' },
        { label: 'STATE', value: '{state}' },
        { label: 'KIND', value: '{kind}' },
        { label: 'THREAD', value: '{threadId|head:8|default:-}' },
        { label: 'UPDATED', value: '{updatedAt|time}' },
      ],
      empty: 'no run matches here',
      after: ['[[{@count|map:0=next: notre runs start --kind <kind> — `notre runs kinds` names the kinds this home registers,*=}]]'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.elsewhere',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'servers', lines: ['server {name} · notre servers list'] },
        { each: 'machines', lines: ['machine {peerId} ({kind}) · notre harness peers'] },
        {
          each: 'workers',
          lines: ['worker {id} {slots} {slots|map:1=slot,*=slots}, {outstanding} outstanding{draining|yes:, draining} · notre fleet workers'],
        },
        { each: 'unreachable', lines: ['unreachable {name}: {reason} · notre harness peers'] },
        { each: 'shared', lines: ['shared “{title|default:untitled}” {threadId|head:8} {state|default:unknown} · {owner} · notre threads remote list'] },
        { each: 'team', lines: ['team “{title|default:untitled}” {threadId|head:8} {state|default:unknown} · {owner} · notre team feed'] },
        { each: 'runs', lines: ['live “{title|default:untitled}” {threadId|head:8} {state|default:unknown} · {owner} · notre threads remote list'] },
        '[[{@input.probe|no:asked|guard}{runs|json|map:null=not probed: cached places only · notre runs elsewhere --probe,*=}]]',
        '[[{@input.probe|guard}{runs|json|map:null=probe unavailable: no live scan (notre ops describe runs.elsewhere),*=}]]',
        '{runs|json|map:[]=no active runs reported elsewhere,*=}',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.get',
    cli: { capabilities: [], path: ['runs', 'show'], aliases: [['runs', 'get']], positional: [runArgument] },
    // The report a person reads: what the run is, where it stands, and the input and output cut to one screen. The rest of
    // the detail (the pin's plugin list, the committed activities) is what `runs timeline` and `--json` are for.
    render: {
      _tag: 'Text',
      lines: [
        'run {runId} · {kind} · {state}[[: {reason}]][[ · thread {threadId|head:8}]]',
        '[[waiting for approval: {pendingApproval.key}]]',
        'input  {input|json|head:120}',
        '[[output {output|json|head:120}]]',
        // `fingerprint` is the word the parity recorder masks: the identity is a content hash of the plugins a run is
        // pinned to, so a baseline that spelled it out would move whenever any built-in's code changed.
        '[[plan fingerprint {pin.identity}]]',
        { status: 'next: notre runs timeline {runId}' },
      ],
    },
  },

  { _tag: 'Tool', operation: 'runs.start' },

  {
    _tag: 'Tool',
    operation: 'runs.approve',
    cli: { positional: [runArgument] },
    // One answer wins: the loser reads who answered instead of a bare "already answered" it cannot act on.
    render: {
      _tag: 'Text',
      lines: [
        { when: '{recorded|yes:won}', lines: ['approved\t{run.state}'] },
        {
          when: '{recorded|no:lost}',
          lines: ['already {decision.kind|map:approve=approved,reject=rejected} by {decision.by|default:someone} — nothing changed.\t{run.state}'],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.reject',
    cli: { positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{recorded|yes:won}', lines: ['rejected\t{run.state}'] },
        {
          when: '{recorded|no:lost}',
          lines: ['already {decision.kind|map:approve=approved,reject=rejected} by {decision.by|default:someone} — nothing changed.\t{run.state}'],
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'runs.cancel', cli: { positional: [runArgument] }, render: { _tag: 'Text', lines: ['cancelled\t{run.state}'] } },

  {
    _tag: 'Tool',
    operation: 'runs.pause',
    cli: { positional: [runArgument] },
    render: { _tag: 'Text', lines: ['{recorded|yes:pausing}{recorded|no:nothing to pause}\t{run.state}'] },
  },

  { _tag: 'Tool', operation: 'runs.resume', cli: { positional: [runArgument] }, render: { _tag: 'Text', lines: ['resumed\t{state}'] } },

  {
    _tag: 'Tool',
    operation: 'runs.retry',
    cli: {
      positional: [runArgument],
      verdict: {
        field: 'state',
        fail: ['failed'],
        hint: 'The retry did not get the run past its failure: the line above says why and what to run instead (`notre runs show <run-id>` has the rest).',
      },
    },
    render: { _tag: 'Text', lines: ['retrying\t{state}', { when: '{reason}', lines: [{ status: '{reason}' }] }] },
  },

  { _tag: 'Tool', operation: 'runs.signal' },

  {
    _tag: 'Tool',
    operation: 'runs.timeline',
    cli: { capabilities: [], positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        'run {run.runId} · {run.kind} · {run.state}[[: {run.reason}]] · {duration}[[ · saga {run.compensation.state}]][[ · parent {run.parentRunId}]]',
        {
          each: 'entries',
          lines: [
            '{offset|padStart:8}  {kind|pad:12} {name|head:40}\t{status}[[\t{duration}]][[\t×{attempts|unless:1}]][[\t{detail|firstLine|head:80}]][[\t→ {childRunId}]]',
          ],
          empty: 'nothing journaled yet.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.children',
    cli: { capabilities: [], positional: [runArgument] },
    // The tree's shape is the indent: each depth shifts the id two cells, so a child sits under the run that started it.
    render: {
      _tag: 'Table',
      columns: [
        { label: 'RUN', value: '{depth|map:1=,2=  ,3=    ,4=      ,*=        }{runId|head:8}' },
        { label: 'STATE', value: '{state}' },
        { label: 'KIND', value: '{kind}' },
        { label: 'UPDATED', value: '{updatedAt|time}' },
      ],
      empty: 'no child runs under this run',
      after: ['[[{@count|map:0=next: notre runs show <id> — a run started with runChild appears here,*=}]]'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.compensate',
    destructive: true,
    cli: { positional: [runArgument] },
    render: { _tag: 'Text', lines: ['{runId}\t{state}\tsaga {compensation.state|default:none}[[: {compensation.error}]]'] },
  },

  { _tag: 'Tool', operation: 'runs.skip', cli: { positional: [runArgument] }, render: { _tag: 'Text', lines: ['{runId}\t{state}[[: {reason}]]'] } },

  {
    _tag: 'Tool',
    operation: 'runs.record',
    cli: { capabilities: [], positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        'run {runId} · {kind} · input {inputHash} · pin {pin.identity}{recorded|no: · records off}',
        { each: 'plugins', lines: ['plugin  {id}@{version}\t#{hash}'] },
        {
          each: 'entries',
          lines: [
            'step    {name}\t{data.model|default:-}\tsystem {data.system.hash|default:-}\ttools {data.tools.fingerprint|default:-}[[\tws {data.workspace.changeId|head:12}]]',
          ],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.replay',
    // Not `capabilities: []`: the replay runs the run kind's body, so the plugin that registers it must load.
    cli: { positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        '{outcome}\t{runId} · {kind} · {state} · {replayed|count} of {journaled} steps',
        '{message}',
        '[[drift   {planDrift.pinned} → {planDrift.current}]]',
        { each: 'planDrift.changed', lines: ['        {.}'] },
        '[[diverged at step {divergence.position} ({divergence.kind}): asked {divergence.activity|default:-}, journal {divergence.expected|default:-}]]',
        { each: 'divergence.fields', lines: ['  {path}\t{explanation}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.simulate',
    // `capabilities: []`: the simulator is pure, so nothing but the core profile is needed to answer it.
    cli: { capabilities: [], positional: ['workflow', 'seed'] },
    render: {
      _tag: 'Text',
      lines: [
        '{workflow}\tseed {seed}\t{faults}\t{state}\t{virtualMillis} ms virtual',
        '[[reason: {reason}]]',
        '{trace|count} step(s)\t{journal|count} journal write(s)\t{crashes|count} crash(es)\t{signals|count} signal(s)',
        { each: 'crashes', lines: ['crash   lifetime {lifetime}, before {before}, at {at} ms'] },
        { each: 'signals', lines: ['signal  {data}\tat {at} ms{delivered|no:\trefused}'] },
        '[[output: {output|json}]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.diffRecords',
    render: {
      _tag: 'Text',
      lines: [
        '{a} vs {b}: {identical|yes:identical}{identical|no:different}',
        { each: 'differences', lines: ['  {path}\t{explanation}'], empty: '  nothing differs.' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.fork',
    // The branch runs the kind's body live, so the plugin that registers it must load (full profile).
    cli: { positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: ['forked {from} through step {through} → {run.runId} · {run.state}[[: {run.reason}]]', '[[thread {threadId}]]'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.prune',
    destructive: true,
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: [{ each: 'pruned', lines: ['pruned  {.}'], empty: 'nothing to prune.' }] },
  },

  {
    _tag: 'Tool',
    operation: 'runs.storage',
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: ['runs {runs} ({settled} settled, prunable) · held artifacts {heldArtifacts} ({heldBytes} bytes)'] },
  },

  {
    _tag: 'Tool',
    operation: 'runs.decideMany',
    render: {
      _tag: 'Text',
      lines: [{ each: 'outcomes', lines: ['{runId}\t{_tag|default:-}\t{kind|default:-}'], empty: 'no approval was decided.' }],
    },
  },

  { _tag: 'Internal', operation: 'runs.watch', reason: 'subscription: `notre runs watch` and the run views follow it; tools are unary calls' },

  { _tag: 'Internal', operation: 'runs.driving', reason: 'runtime seam: the shared server’s handoff and project listing read which runs this process drives' },

  { _tag: 'Internal', operation: 'runs.fence', reason: 'run claim seam: a plugin keeping its own state for a run fences each write on the lease epoch' },

  {
    _tag: 'Internal',
    operation: 'runs.lease',
    reason: 'run claim seam: the driver’s claim epoch and lease end, read by plugins that fence writes through runs.fence',
  },

  {
    _tag: 'Internal',
    operation: 'runs.handover',
    reason: 'server handoff seam: the draining `notre serve` asks every run it drives to stop at its next step with its lease released',
  },

  {
    _tag: 'Internal',
    operation: 'runs.reconcile',
    reason: 'queue seam: a queue that owns runs it started resumes one stranded run, respecting a live lease; never a command',
  },

  { _tag: 'Internal', operation: 'runs.recover', reason: 'boot step: the runtime resumes stranded runs at start' },

  {
    _tag: 'Internal',
    operation: 'runs.statusLines',
    reason: 'status rows: `notre status` and the status line read them through ui.statusItems; runs.list is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'runs.elsewhereLines',
    reason: 'status rows: `notre status` reads them through ui.statusItems; runs.elsewhere is the exposed read',
  },

  { _tag: 'Internal', operation: 'runs.drive', reason: 'the durable run engine drives a run step by step' },

  { _tag: 'Internal', operation: 'runs.forkInput', reason: 'registry: runs.fork asks the run kind for the forked input; callers use runs.fork' },

  { _tag: 'Internal', operation: 'runs.body', reason: 'the seam each run kind implements' },
]

export const exposures = exposeTools({ name: 'runs', defaults: true, entries })
