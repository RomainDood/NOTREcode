import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog's agent-runtimes rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Internal',
    operation: 'agent.external.account',
    reason: 'agent runtimes report the account of a wrapped official CLI; accounts.status is the exposed read',
  },

  { _tag: 'Tool', operation: 'agent.external.sessions.unposted' },

  { _tag: 'Tool', operation: 'agent.external.sessions.wake' },

  {
    _tag: 'Internal',
    operation: 'agent.external.cli',
    reason: 'seam: the external runtime resolves the official CLI it wraps (binary and args) from configuration; reads no state',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.models',
    reason: 'seam: the external runtime answers the model ids an agent CLI offers its enabled accounts; the agents and models reads carry them',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.session.carry',
    reason: 'seam: the external runtime copies one CLI session between account profiles so the next turn resumes it',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.handover',
    reason: 'server handoff seam: the draining `notre serve` hands its kept external CLI turns to the successor',
  },
]
