import type { Exposure } from '@notrecode/runtime-contracts/exposure'

const shareLine = '{capabilityId|head:8}\t{kind}\t{name}\t{grantee|head:24}…\t{operations|join:,}\t{expiresAt|time}{revoked|yes:\trevoked}'
const offerLine = '{kind}\t{resource}\t{operations|join:,}\tuntil {expiresAt|time}'

/** Every federation sharing operation on every channel: agent tool, MCP tool, generated `notre` command and palette action. */
export const federationExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'federation.agents.share',
    cli: { path: ['agents', 'share'], positional: ['agent'], flags: { ttlMs: 'ttl-ms' } },
    render: {
      _tag: 'Text',
      lines: [
        '{invitation|json}',
        { status: 'shared {resource} ({operations|join:, }) until {expiresAt|time}; the agent acts as {agentDid}' },
        { status: 'on the peer: `notre peers discover <this installation url> --accept`, or `notre accept` the JSON above' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'workers.share',
    cli: { positional: ['worker'], flags: { ttlMs: 'ttl-ms' } },
    render: {
      _tag: 'Text',
      lines: [
        '{invitation|json}',
        { status: 'shared {resource} ({operations|join:, }) until {expiresAt|time}' },
        { status: 'on the peer: `notre peers discover <this installation url> --accept`, then `notre workers remote run`' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'shares.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: [shareLine], empty: 'nothing shared yet; `notre agents share <agent> --with <did> --scope invoke` shares one.' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'shares.revoke',
    destructive: true,
    cli: { positional: ['capabilityId'], capabilities: [] },
    render: { _tag: 'Text', lines: [shareLine, { status: 'revoked; the host refuses the next call. Share again to reverse.' }] },
  },
  {
    _tag: 'Tool',
    operation: 'shares.audit',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: ['{at|time}\t{outcome}\t{operation}\t{resource}\t{participant|head:24}\t{detail|head:80}'], empty: 'no share activity yet.' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'peers.discover',
    cli: { positional: ['url'] },
    render: {
      _tag: 'Text',
      lines: [
        { status: '{installation} offers {offers|count} resource(s){accepted|unless:0|present: — accepted}' },
        { each: 'offers', lines: [offerLine], empty: 'nothing shared with you there; ask its owner to share an agent, worker or thread with your did.' },
      ],
    },
  },
  { _tag: 'Tool', operation: 'peers.operations', cli: { capabilities: [] } },
  { _tag: 'Tool', operation: 'peers.call' },
  {
    _tag: 'Internal',
    operation: 'peers.watch',
    reason: 'subscription: shared peer resources stream their changes to the views that follow them; the unary peers reads are the exposed tools',
  },
  { _tag: 'Internal', operation: 'peers.ask', reason: 'a signed resource-free peer call; discovery and pre-move probes use it, never people' },
  { _tag: 'Internal', operation: 'peers.offers', reason: 'served to peers; people and agents reach it through peers.discover' },
  {
    _tag: 'Internal',
    operation: 'hosting.probe',
    reason: "peers call it before a move; people see its effect as hosting.export's preview and unknownSettings",
  },
  { _tag: 'Internal', operation: 'peers.authorize', reason: 'the peer app’s gate after the envelope checks' },
  { _tag: 'Internal', operation: 'peers.redact', reason: 'the peer app applies the redaction rules to answers; redaction.preview is the exposed read' },
  {
    _tag: 'Internal',
    operation: 'peers.thread.read',
    reason: 'the host side of a shared thread’s runs; people call runs.list and runs.get on the remote run ids instead',
  },
  {
    _tag: 'Internal',
    operation: 'peers.thread.watch',
    reason: 'the host side of a shared thread’s live runs; people watch runs.watch and agent.events on the remote ids instead',
  },
  {
    _tag: 'Internal',
    operation: 'peers.thread.act',
    reason: 'the host side of a shared thread’s steer and interrupt; people call agent.steer and agent.interrupt on the remote run id instead',
  },
  {
    _tag: 'Internal',
    operation: 'peers.thread.approve',
    reason: 'the host side of a shared thread’s approvals; people call runs.approve and runs.reject on the remote run id instead, under their own grant',
  },
  {
    _tag: 'Internal',
    operation: 'peers.thread.manage',
    reason: 'the host side of a shared thread’s rename; people call threads.rename on the remote id instead, under their own grant',
  },
  {
    _tag: 'Tool',
    operation: 'federation.agents.remote.describe',
    cli: { path: ['agents', 'remote', 'describe'], positional: ['agent'] },
    render: { _tag: 'Text', lines: ['{agent}\t{model|default:-}\t{did}', '{description}'] },
  },
  {
    _tag: 'Tool',
    operation: 'federation.agents.remote.run',
    cli: { path: ['agents', 'remote', 'run'], positional: ['agent'] },
    render: { _tag: 'Text', lines: [{ status: 'run {runId} {state} on {thread}' }, '[[{reply}]]'] },
  },
  {
    _tag: 'Internal',
    operation: 'federation.agents.remote.events',
    reason: 'subscription: a remote agent run streams its events to the command that follows it; remote run reads are the exposed tools',
  },
  {
    _tag: 'Tool',
    operation: 'workers.remote.describe',
    cli: { positional: ['worker'] },
    render: { _tag: 'Text', lines: ['{worker}\t{platform}\t{slots} slots\t{tools|join:,}'] },
  },
  {
    _tag: 'Tool',
    operation: 'workers.remote.run',
    cli: { positional: ['worker', 'command'] },
    render: {
      _tag: 'Text',
      lines: [{ status: '{command} → {status} {exitCode|default:signal} on {ranOn} in {durationMs} ms' }, '[[{stdout|chomp}]]', '[[{stderr|chomp}]]'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'redaction.preview',
    cli: { positional: ['text'], capabilities: [] },
    render: { _tag: 'Text', lines: ['{text}', { status: '{redactions} redaction(s)[[: {rules|join:, }]]' }] },
  },
  {
    _tag: 'Tool',
    operation: 'federation.remoteThreads.cached',
    // The team is only a filter, so it is an optional argument: `notre federation threads cached` lists every cached row.
    cli: { path: ['federation', 'threads', 'cached'], positional: ['team'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{title}\t{resource}\t{owner|default:-}\t{fetchedAt|time}[[\t{team}]]', { when: '{run}', lines: ['  last run {run.id} {run.state}'] }],
          empty: 'nothing cached yet; `notre threads list --remote <peer>` (or a team feed) caches the threads an owner shared with you.',
        },
      ],
    },
  },
  {
    _tag: 'Internal',
    operation: 'federation.remoteThreads.record',
    reason: 'team.feed records what it showed; never a person',
  },
  {
    _tag: 'Tool',
    operation: 'federation.spread',
    render: {
      _tag: 'Text',
      lines: [
        { status: 'run {runId} {state}' },
        { when: '{output.results}', lines: [{ each: 'output.results', lines: ['{worker}\t{status} {exitCode|default:signal}\t{ranOn}'] }] },
        '[[passed: {output.passed|yes:yes|no:no}]]',
      ],
    },
  },
]

/** The harness catalog’s federation rows, moved next to the plugin that owns them (composition wave 6c). */
export const catalogEntries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'federation.installation.info', cli: { path: ['installation', 'info'] } },

  { _tag: 'Tool', operation: 'capabilities.list' },

  { _tag: 'Tool', operation: 'capabilities.grant' },

  { _tag: 'Tool', operation: 'capabilities.accept' },

  { _tag: 'Tool', operation: 'capabilities.revoke', destructive: true },

  { _tag: 'Tool', operation: 'hosting.export', destructive: true },

  { _tag: 'Tool', operation: 'hosting.import' },

  { _tag: 'Internal', operation: 'messages.watch', reason: 'subscription: the thread view and `notre threads tail` follow it; tools are unary calls' },

  { _tag: 'Internal', operation: 'identities.ensure', reason: 'key management step capabilities.grant and capabilities.accept run' },

  { _tag: 'Internal', operation: 'resources.announce', reason: 'federation peer protocol: the owner pushes host records' },

  { _tag: 'Internal', operation: 'resources.resolve', reason: 'federation peer routing lookup the remote thread client runs' },

  { _tag: 'Internal', operation: 'revocations.accept', reason: 'federation peer protocol: the owner pushes revocations to the host' },

  {
    _tag: 'Internal',
    operation: 'peers.thread.fork',
    reason: 'peer call under its own peers.thread.fork grant: forks a shared thread on its host; sharing a thread does not include it',
  },

  {
    _tag: 'Internal',
    operation: 'peers.thread.lineageRead',
    reason: 'peer call under its own peers.thread.lineageRead grant: reads a shared thread’s parent on its host',
  },

  {
    _tag: 'Internal',
    operation: 'peers.thread.lineageLink',
    reason: 'peer call under its own peers.thread.lineageLink grant: records a shared thread’s parent on its host',
  },

  {
    _tag: 'Internal',
    operation: 'peers.events.watch',
    reason: 'subscription: a peer’s subscription to one resource’s invalidations under its own peers.events.watch grant',
  },

  {
    _tag: 'Internal',
    operation: 'federation.events.watch',
    reason: 'subscription: a shared thread’s invalidations stream to the peers that hold it',
  },
]
