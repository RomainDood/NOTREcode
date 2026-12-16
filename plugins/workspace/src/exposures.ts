import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const threadArgument = (field: string) => ({ field, env: 'NOTRE_THREAD_ID' })

/** The harness catalog’s workspace rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'projects.clone',
    cli: { capabilities: ['tools', 'workspace'], positional: ['source', 'destination'] },
    render: { _tag: 'Text', lines: ['cloned {url} into {project.path}; next: notre threads new --project {project.path}'] },
  },

  {
    _tag: 'Tool',
    operation: 'projects.cloneProgress',
    cli: { capabilities: ['tools', 'workspace'], positional: ['destination'] },
    render: { _tag: 'Text', lines: ['{progress|missing:no clone runs there}{progress.stage}[[ {progress.percent}%]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{thread}\t{base}\t{path}'],
          empty: 'no thread workspaces yet; `notre chat new "<text>" --workspace` creates one with its thread.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.project',
    cli: { capabilities: ['tools', 'workspace'], positional: ['project'] },
    render: {
      _tag: 'Text',
      lines: [
        '{kind}\t{source}\t{root}',
        { each: 'repos', lines: ['{name}\t{vcs}\t{role}\t{project}[[\tbase {base}]]'], empty: 'no repository found.' },
        { each: 'skipped', lines: [{ status: 'skipped {.} (not a repository)' }] },
      ],
    },
  },

  { _tag: 'Tool', operation: 'workspaces.create' },

  {
    _tag: 'Tool',
    operation: 'workspaces.get',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'path'], aliases: [['workspaces', 'get']], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['{path}'] },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.status',
    cli: { capabilities: ['tools', 'workspace'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{workspace.path} · base {workspace.base}',
        '{status|chomp}',
        { when: '{revisions|count|unless:0}', lines: ['revisions above {workspace.base}:'] },
        { when: '{repos}', lines: [{ each: 'repos', lines: ['## {name}\t{vcs}\t{path}'] }] },
        {
          each: 'revisions',
          lines: ['{changeId}\t{description|firstLine|default:(no description)}{conflicted|yes:\tconflicted}{empty|yes:\tempty}'],
          empty: 'no revisions above the base.',
        },
      ],
    },
  },

  {
    _tag: 'Internal',
    operation: 'workspaces.base',
    reason: 'thread notice read: whether local main needs attention before the first send; workspaces.status is the exposed status read',
  },

  {
    _tag: 'Internal',
    operation: 'workspaces.repairBase',
    reason: 'one-press base repair from the thread notice; the exposed landing write is workspaces.integrate',
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.startOptions',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'start-options'], flags: { project: 'project' } },
    render: {
      _tag: 'Text',
      lines: [
        '{project|default:(no workspace root)}\t{vcs|default:not a repository}\tnew threads: {mode}\tdefault base {base|default:none}',
        { each: 'bases', lines: ['{base}\t[[{date|time}\t]]{author}\t{description|brief:72}'], empty: 'no bases: threads work in the folder' },
        { each: 'workspaces', lines: ['workspace {name}\t{path}\t{description|brief:72}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.startDefault',
    cli: {
      capabilities: ['tools', 'workspace'],
      path: ['workspaces', 'start-default'],
      positional: [{ field: 'mode' }],
      flags: { project: 'project', base: 'base' },
    },
    render: { _tag: 'Text', lines: [{ status: 'new threads in {project}: {mode}[[ from {base}]].' }] },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.startThread',
    cli: {
      capabilities: ['tools', 'workspace'],
      path: ['workspaces', 'start'],
      positional: [{ field: 'title' }],
      flags: { project: 'project', base: 'base' },
    },
    render: { _tag: 'Text', lines: ['{thread.id}\t{thread.title}', 'workspace {workspace.path} · base {workspace.base}'] },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.forgeInspection',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'forge'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          when: '{supported|yes:1}',
          lines: ['{owner}/{repo}\tbranch {branch|default:(no single bookmark)}\t{clean|yes:clean,no:uncommitted changes}\tbase {base}'],
        },
        {
          when: '{supported|no:1}',
          lines: [{ status: 'this workspace spans several repositories: there is no single branch to publish.' }],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'thread.pullRequest.list',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'pr', 'list'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'pullRequests',
          lines: ['#{number}\t{state}\t{head} → {base}\t{title}\t{url}'],
          empty: 'no pull request matches; `notre workspaces pr open <thread> --title "<title>"` opens one.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'thread.pullRequest.open',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'pr', 'open'], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['#{number}\t{state}\t{head} → {base}\t{title}\t{url}'] },
  },

  { _tag: 'Tool', operation: 'workspaces.diff' },

  {
    _tag: 'Tool',
    operation: 'workspaces.snapshot',
    cli: { capabilities: ['tools', 'workspace'], flags: { message: { name: 'message', aliases: ['m'] } }, positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['{changeId}\t{description}'] },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.integrate',
    cli: { capabilities: ['tools', 'workspace'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          when: '{baseAdvanced|yes:1}',
          lines: [
            'integrated {revisions|count} revision(s) of thread {thread}[[ across {repos|count|unless:0} repositories]]: {base} → {revisions|first|pick:changeId|head:12}',
          ],
        },
        {
          when: '{upToDate|yes:1}',
          lines: [{ when: '{baseAdvanced|no:1}', lines: ['thread {thread}: nothing to integrate into {base}[[ across {repos|count|unless:0} repositories]]'] }],
        },
        {
          when: '{baseAdvanced|no:1}',
          lines: [
            {
              when: '{upToDate|no:1}',
              lines: [
                'rebased {revisions|count} revision(s) of thread {thread} onto {base}[[ across {repos|count|unless:0} repositories]]; {base} was not moved',
              ],
            },
          ],
        },
        {
          each: 'repos',
          lines: [
            { when: '{baseAdvanced|yes:1}', lines: ['{name}\t{vcs}\tintegrated'] },
            { when: '{upToDate|yes:1}', lines: [{ when: '{baseAdvanced|no:1}', lines: ['{name}\t{vcs}\tup to date'] }] },
            { when: '{upToDate|no:1}', lines: [{ when: '{baseAdvanced|no:1}', lines: ['{name}\t{vcs}\tnot moved'] }] },
          ],
        },
        // The caller's own working copy stays where it was: say how to build on the result.
        { when: '{baseAdvanced|yes:1}', lines: [{ status: '`jj new {base}` starts on it; `notre workspaces remove {thread}` drops the workspace.' }] },
        { status: '{note}' },
        {
          when: '{conflicts|count|unless:0}',
          lines: [{ status: '{conflicts|count} conflicted revision(s); resolve them in the workspace, then run this again.' }],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.remove',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: ['removed {name}\t{path}', { status: '`notre workspaces create {thread}` makes a fresh one.' }],
    },
  },

  { _tag: 'Tool', operation: 'workspaces.recipe' },

  {
    _tag: 'Tool',
    operation: 'vcs.log',
    cli: { capabilities: ['tools', 'workspace'] },
    render: {
      _tag: 'Text',
      lines: [
        '{vcs}  {root}  ({revset})',
        {
          each: 'revisions',
          lines: ['{shortId}\t{timestamp|time}\t{description|default:(no description)}{empty|yes:\t(empty)}{workingCopy|yes:\t@}{conflict|yes:\tconflicted}'],
          empty: 'no revision in this view; `notre vcs log --revset <revset>` reads another.',
        },
        { when: '{truncated|yes:1}', lines: [{ status: 'more revisions match; raise --limit or narrow --revset.' }] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.show',
    cli: { capabilities: ['tools', 'workspace'], positional: ['revision'] },
    render: {
      _tag: 'Text',
      lines: [
        '{changeId}  {commitId}',
        '{description|chomp|default:(no description)}',
        {
          each: 'files',
          lines: ['{status|map:added=A,modified=M,deleted=D,renamed=R,copied=C}  {path}[[  +{additions} -{deletions}]]'],
          empty: 'no file changed.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.diff',
    cli: { capabilities: ['tools', 'workspace'], positional: ['revision'] },
    render: {
      _tag: 'Text',
      lines: ['{patch|chomp|default:no change.}', { when: '{truncated|yes:1}', lines: [{ status: 'cut at 512 KB; pass --path to read one file.' }] }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.fetch',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:fetched.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.push',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:pushed.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.describe',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },

  { _tag: 'Tool', operation: 'vcs.edit', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },

  { _tag: 'Tool', operation: 'vcs.new', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },

  {
    _tag: 'Tool',
    operation: 'vcs.duplicate',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.revert',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.rebase',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.bookmark.set',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.tag.set',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.abandon',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.undo',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:undone.}'] },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.file',
    render: {
      _tag: 'Text',
      lines: ['{vcs}\t{changeId}\t{path}{binary|yes:\t(binary)}{truncated|yes:\t(truncated)}', '{text|head:800}'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'vcs.paths',
    render: {
      _tag: 'Text',
      lines: ['{vcs}\t{changeId}\t{present|count} present', { each: 'present', lines: ['  {.}'], empty: 'none of the paths existed at that revision.' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.autoLand',
    render: { _tag: 'Text', lines: ['{project}\tAuto {enabled|yes:on}{enabled|no:off}'] },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.changes',
    render: { _tag: 'Text', lines: ['{workspace}\tbase {base}\t{ahead} ahead\t{conflicted} conflicted'] },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.landAll',
    destructive: true,
    render: {
      _tag: 'Text',
      lines: ['{project}\t{outcomes|count} outcome(s)', { each: 'outcomes', lines: ['  {thread}\t{outcome}\t{note}'] }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.landing',
    render: { _tag: 'Text', lines: [{ each: 'projects', lines: ['{name}\t{project}'], empty: 'no project has thread workspaces yet.' }] },
  },

  { _tag: 'Tool', operation: 'workspaces.landReady', render: { _tag: 'Text', lines: ['{outcome}\t{note}'] } },

  {
    _tag: 'Tool',
    operation: 'workspaces.paths',
    render: {
      _tag: 'Text',
      lines: [
        '{thread}\tbase {base}\t{paths|count} path(s)',
        { each: 'paths', lines: ['  {path}[[ (was {previousPath})]]'], empty: 'nothing changed against the base.' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'workspaces.revision',
    render: {
      _tag: 'Text',
      lines: ['{changeId}\t{commitId}', { each: 'repos', lines: ['  {name}\t{vcs}\t{changeId|default:-}'] }],
    },
  },

  {
    _tag: 'Internal',
    operation: 'workspaces.stack',
    reason: 'landing gate primitive: the land queue stacks revisions on one scratch bookmark so a single gate run sees them all',
  },

  {
    _tag: 'Internal',
    operation: 'workspaces.stackDrop',
    reason: 'landing gate primitive: a gate batch deletes the scratch bookmark a stack was built on, success or failure',
  },

  {
    _tag: 'Internal',
    operation: 'workspaces.stackLand',
    reason: 'landing gate primitive: the land queue advances the base bookmark to the one revision its gate proved',
  },
]
