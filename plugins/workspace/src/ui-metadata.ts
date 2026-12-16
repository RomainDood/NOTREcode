import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The Pull request panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it
 * without loading a view. Typed by the layout's own contract (`satisfies`, a type-only import), so a field the contract
 * gains or renames is a type error here instead of a panel that silently draws nothing.
 *
 * The panel is one thread's view, so its `threadId` arrives as a parameter (`IslandParams`): the shell hands it the
 * focused thread when it opens the panel from a thread, and `PluginUrl` carries the same name in the address bar
 * (`p.pull-request.threadId`), so a link to a thread's pull request survives a reload.
 *
 * `multiple: true`: two Pull request panels are two threads' views, each with its own draft, which is what a second
 * panel of one kind means (writing plugins, rule 7).
 */

/** The thread pull request panel: its own `./ui/pull-request` export, loaded when a panel first draws it. */
export const pullRequestPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'pull-request',
  title: 'Pull request',
  icon: 'pullRequest',
  multiple: true,
  // One thread workspace's pull request: the palette opens it on the focused thread, the launcher leaves it to threads.
  params: ['threadId'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/pull-request' },
} satisfies UiContribution

/**
 * The header's Land (owner round 38): "↑ 2 to land" while the thread's workspace has revisions above its base, nothing
 * otherwise. One home per fact (round 44): the context column's Changes card has Land, so the bar keeps this one compact
 * chip only where that card is not on screen (the column folded, a narrow pane, a phone), never more than a click away.
 */
/**
 * The thread header's pull request chip (owner 2026-12-12, GitHub's `#412` beside the breadcrumb): the pull request of the
 * workspace's bookmark. Draws nothing without one.
 */
export const threadPrChip = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'thread.header.lead',
  id: 'workspace.thread-pr',
  rank: 64,
  title: 'Pull request',
  requires: ['thread.pullRequest.list', 'workspaces.changes'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/thread-pr-chip' },
} satisfies UiContribution

/**
 * One notice at the top of a thread for a missing workspace folder (with the two fixes: recreate it, or work in the
 * project folder) and for a repository whose local `main` needs attention after the thread started from the origin tip
 * (one press resets it, or keep local main for this visit), instead of each panel's raw VCS error.
 */
export const missingWorkspaceNotice = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'thread.body',
  id: 'workspace.missing',
  title: 'Workspace notice',
  before: ['core:timeline'],
  requires: ['workspaces.status', 'workspaces.create', 'workspaces.remove', 'workspaces.base', 'workspaces.repairBase'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/missing-workspace' },
} satisfies UiContribution

export const workspaceChip = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'thread.header.actions',
  id: 'workspace.chip',
  title: 'Land',
  placement: 'bar',
  before: ['invites.share'],
  when: [{ param: 'context', not: 'column' }],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/workspace-chip' },
} satisfies UiContribution

/**
 * VISION 5.18: the newest finished turn offers Land in its footer (dshfiles' turn-end land offer), drawn by the chip's
 * own component with its command and question. `when` keeps it off every older turn before its code loads.
 */
export const turnLand = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'timeline.turn.footer',
  id: 'workspace.turn-land',
  title: 'Land from the turn',
  when: [{ param: 'latest', equals: 'true' }],
  // What the turn did reads first, then what it left to land.
  after: ['turn-summary.footer'],
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/turn-land' },
} satisfies UiContribution

/**
 * Land, typed (golden rule 12): `page.workspace.land` integrates the focused thread's workspace through
 * `workspaces.integrate`, the same write the panel's Integrate and the header's Land button run. `destructive`: the
 * palette asks before running it, since it moves the base.
 */
export const landCommand = {
  _tag: 'PageCommand',
  plugin: 'workspace',
  id: 'page.workspace.land',
  title: 'Land into the base',
  description:
    "Land the focused thread's workspace: rebase its revisions onto its base, then move it (`workspaces.integrate`). Reports conflicts instead of forcing them, and never pushes. Runs only when the user asked.",
  input: PageCommands.input(Schema.Struct({})),
  authority: 'human',
  destructive: true,
  needsThread: true,
  run: { _tag: 'Operation', operation: 'workspaces.integrate', input: { thread: '{threadId}' } },
  palette: [{ label: 'Land this thread into its base', icon: 'merge', keywords: 'land integrate workspace merge ship', input: {} }],
} satisfies UiContribution

/**
 * DSH's revision reference (owner round 5, r5-img1): `jj:<change id>` in a message draws as the revision's chip, whose
 * card shows the graph around it. A slot item of the timeline's `markdown.inline:jj`: the token belongs to this plugin.
 */
export const revisionChip = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'markdown.inline:jj',
  id: 'workspace.revision',
  title: 'Revision',
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/revision-chip' },
} satisfies UiContribution

/**
 * The same chip for a revision an answer writes as bare inline code (`a8c03454`, `kxqpmzvw`), DSH's revision-shaped token
 * (dshfiles jujutsu `chat-reference.ts`): jj change ids use the letters k–z, commit ids hex with a digit and a letter, so
 * ordinary words and numbers never ask. The chip reads it with `vcs.show`; one no revision answers stays code.
 */
export const revisionCodeChip = {
  ...revisionChip,
  slot: 'markdown.inline:code',
  id: 'workspace.revision-code',
  when: [{ param: 'value', matches: '^(?:[k-z]{8,64}|(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{7,64})$' }],
} satisfies UiContribution

/**
 * Workspaces, the landing board: every project's thread workspaces, what each needs to land and the project's Land all
 * ready (DSH's Workspaces page). Two panels keep their own filter and folded projects, so it opens more than once.
 */
export const workspacesPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'workspaces',
  title: 'Workspaces',
  description: 'Every project’s thread workspaces: what is ready to land, stale, blocked or waiting on you.',
  keywords: 'land landing merge ready stale blocked needs you projects jj',
  icon: 'folder',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/workspaces' },
} satisfies UiContribution

/**
 * The VCS graph: a git or jj repository's revision graph, its landmarks and its writes. Named for no one tool (owner
 * round 12): a header badge says which reads the repository. Its repository is the one picked in its picker, else its
 * own thread's (`threadId`), else the focused thread's, followed as focus moves; with none, nothing. `rail: true` gives it a tab in the left
 * rail once per device, like DSH's Jujutsu page; two panels keep their own selection and filter.
 */
export const vcsHistoryPanel = {
  _tag: 'PanelKind',
  plugin: 'workspace',
  id: 'vcs-history',
  title: 'VCS',
  description: 'Version control graph: the commits, branches and tags of the project.',
  // The words a person searches by are the tools' and their nouns, not the panel's name (dogfood 2026-12-04 #10).
  keywords: 'graph jj jujutsu git revisions commits changes history log branches bookmarks',
  icon: 'graph',
  multiple: true,
  rail: true,
  threadLauncher: true,
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/vcs-history' },
} satisfies UiContribution

/**
 * The context column's Changes card (owner round 39: t3code's branch, Commit and Changes rows; the header decision of
 * round 38 moves the workspace and what it has to land here): the bookmark, the base, the revisions to land and the files
 * changed, with Land and Review. It needs the person while a revision is conflicted: Land refuses until it is resolved.
 */
export const changesCard = {
  _tag: 'ContextCard',
  plugin: 'workspace',
  id: 'changes',
  title: 'Changes',
  icon: 'branch',
  rank: 700,
  query: { operation: 'workspaces.changes', input: { thread: '{threadId}' } },
  has: { field: 'workspace' },
  needs: { field: 'conflicted', reason: ['A revision has conflicts: resolve them before landing'] },
  summary: ['{branch} · {ahead} to land', '{ahead} to land'],
  // A narrow pane's header shows its own "↑ 2 to land" beside the strip; a phone folds that chip into its ⋯, so only a
  // phone's strip says it too (round 44 council: once per screen).
  strip: 'phone',
  facts: [
    { label: 'Branch', value: ['{branch}'], icon: 'branch' },
    {
      label: 'To land',
      value: ['{ahead} into {base}'],
      icon: 'merge',
      open: { command: 'page.panel.open', input: { kind: 'vcs-history', params: { threadId: '{threadId}' } } },
    },
    { label: 'Files', value: ['{files}'], icon: 'file', open: { command: 'page.panel.open', input: { kind: 'review', params: { threadId: '{threadId}' } } } },
  ],
  actions: [
    { id: 'land', title: 'Land', icon: 'arrowUp', command: 'page.workspace.land', input: {}, when: { field: 'ahead' }, primary: true },
    {
      id: 'review',
      title: 'Review',
      icon: 'diff',
      command: 'page.panel.open',
      input: { kind: 'review', params: { threadId: '{threadId}' } },
      when: { field: 'files' },
    },
    { id: 'graph', title: 'VCS graph', icon: 'branch', command: 'page.panel.open', input: { kind: 'vcs-history', params: { threadId: '{threadId}' } } },
  ],
} satisfies UiContribution
