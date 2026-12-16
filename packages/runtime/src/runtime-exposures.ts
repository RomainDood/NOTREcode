import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * What `notre trust status` and `notre trust revoke` lead with: the state as a word a person reads (`statusLabel`'s roles —
 * ok, warning, error), the project, and where the trust comes from in the reader's words. A source is a schema value
 * (`nothing-to-load`), never what a reader should see.
 */
const trustStateLine =
  '{status|map:trusted=✓ trusted,untrusted=✗ untrusted,changed=! changed}  {project}[[ · {source|map:store=a stored grant,default=config trust.default,environment=NOTRECODE_TRUST_ALL=1,nothing-to-load=nothing to load,none=no grant recorded}]]'

/** The harness catalog’s runtime and runtime-contracts rows, beside the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'operations.explain' },

  { _tag: 'Tool', operation: 'operations.contracts' },

  {
    _tag: 'Tool',
    operation: 'operations.list',
    render: {
      _tag: 'Text',
      lines: ['generation {generation}', { each: 'operations', lines: ['{id}\t{kind}\t{implementedBy|default:-}\t{contributions}[[\t{unresolved}]]'] }],
    },
  },

  { _tag: 'Tool', operation: 'config.resolve' },

  {
    _tag: 'Tool',
    operation: 'trust.status',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        // One line a person reads at a glance: the state with the glyph that repeats it, the project it is about, and
        // where that state comes from — `nothing to load` is the reason a project nobody granted is still trusted.
        trustStateLine,
        'fingerprint {fingerprint}',
        '[[config  {loads.config.path} ({loads.config.keys|join|default:no keys})]]',
        { each: 'loads.files', lines: ['file    .notrecode/{.}'] },
        { each: 'loads.large', lines: ['large   .notrecode/{.} (fingerprinted by size, mtime and its first and last 64 KiB)'] },
        { each: 'loads.plugins', lines: ['plugin  {.}'] },
        { each: 'loads.hooks', lines: ['hooks   {.} (each still needs notre hooks approve)'] },
        { each: 'loads.directories', lines: ['plugins {directory}{exists|no: (missing)}'] },
        // The fix rides on stderr, so stdout stays the report a script reads, and absent means there is nothing to do.
        { status: '[[next: {hint}]]' },
      ],
    },
  },

  { _tag: 'Tool', operation: 'trust.grant' },

  {
    _tag: 'Tool',
    operation: 'serve.restart',
    title: 'Restart the server',
    render: { _tag: 'Text', lines: ['restarted {url}: the new server serves it, the old one finishes its turns and exits', 'log: {log}'] },
  },

  {
    _tag: 'Tool',
    operation: 'trust.revoke',
    destructive: true,
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        trustStateLine,
        {
          when: '{status|map:trusted=yes,*=}',
          lines: [{ status: 'still trusted through {source}; that setting is not a grant `notre trust revoke` can remove.' }],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'server.ownerToken',
    render: { _tag: 'Text', lines: ['{minted|yes:minted}{minted|no:existing} owner token for {participant.id}\t{token}'] },
  },

  {
    _tag: 'View',
    operation: 'serve.restartFailure',
    reason: 'page-only: the web Update panel reads the last failed restart to show what the next server printed; serve.restart is the action',
  },

  {
    _tag: 'View',
    operation: 'http.streams',
    reason: 'page-only: the web app reads the plugin HTTP streams it mounts on its origin and their input fields; not an operator command',
  },

  { _tag: 'Internal', operation: 'notify.reconcile', reason: 'producer seam: plugins page a snapshot of their open notifications through Notify' },

  {
    _tag: 'Internal',
    operation: 'server.session',
    reason: 'shared server protocol: the CLI attach, detach and thin REPL clients subscribe to the daemon; not a tool',
  },

  { _tag: 'Internal', operation: 'server.bind', reason: 'shared server protocol: the CLI attach binds a thread to a terminal session' },

  { _tag: 'Internal', operation: 'server.detach', reason: 'shared server protocol: the CLI detach keeps its runs running after the terminal closes' },

  { _tag: 'Internal', operation: 'server.drain', reason: 'shared server protocol: `notre server stop` drains the daemon' },

  { _tag: 'Internal', operation: 'server.reload', reason: 'shared server protocol: `notre server reload` boots one project runtime again' },

  { _tag: 'Internal', operation: 'server.unload', reason: 'shared server protocol: `notre server unload` closes one project runtime' },

  { _tag: 'Internal', operation: 'server.info', reason: 'shared server protocol: `notre server status` and an attach read the daemon’s project list' },
]
