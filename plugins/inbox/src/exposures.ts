import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s inbox rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'inbox.list',
    render: {
      _tag: 'Table',
      rows: 'items',
      columns: [
        { label: 'ID', value: '{id}' },
        { label: 'KIND', value: '{kind|map:needsApproval=needs approval}' },
        // Who asks leads the row, as the web row's reason does (`codex asked you: Which style?`).
        { label: 'TITLE', value: '[[{reason}: ]]{title}' },
      ],
      empty: 'nothing unread; `notre inbox --status all` shows the items already read.',
      after: [
        // A row waiting on a tool whose plugin declares its answers (a question's Answer and Skip): one copyable line each.
        { each: 'items', lines: [{ each: 'answers', lines: ['[[{id|head:8}  {label}: {cli}]]'] }] },
        '[[{@count|unless:0} item(s) · `notre inbox read <id>` marks it read, `notre inbox read-all` all]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'inbox.counts',
    render: {
      _tag: 'Text',
      lines: ['unread        {unread}', 'needs you     {needsYou}', '[[unseen        {unseen}]]', '', { each: 'byKind', lines: ['{kind|pad:14}{unread}'] }],
    },
  },

  { _tag: 'Tool', operation: 'inbox.markRead', render: { _tag: 'Text', lines: ['marked {marked} read'] } },

  { _tag: 'Tool', operation: 'inbox.markAllRead', render: { _tag: 'Text', lines: ['marked {marked} read'] } },

  { _tag: 'Tool', operation: 'inbox.get' },

  { _tag: 'Tool', operation: 'inbox.act', cli: { positional: ['id', 'action'] }, render: { _tag: 'Text', lines: ['Action applied.'] } },

  { _tag: 'Tool', operation: 'inbox.markSeen' },

  { _tag: 'Tool', operation: 'inbox.markUnread' },

  { _tag: 'Tool', operation: 'inbox.archive' },

  { _tag: 'Tool', operation: 'inbox.unarchive' },

  { _tag: 'Tool', operation: 'inbox.snooze' },

  { _tag: 'Tool', operation: 'notifications.send' },

  {
    _tag: 'Tool',
    operation: 'notifications.categories',
    render: {
      _tag: 'Text',
      lines: [{ each: 'categories', lines: ['{id}\t{channels|join:,}\t{sound|default:(silent)}\t{title}'] }],
    },
  },

  { _tag: 'Tool', operation: 'notifications.route' },

  { _tag: 'Tool', operation: 'push.publicKey' },

  { _tag: 'Tool', operation: 'push.subscribe' },

  {
    _tag: 'Tool',
    operation: 'push.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'subscriptions',
          empty: 'no push subscription for this participant; turn push on in Settings → Notifications.',
          lines: ['{id}\t{origin}\t{label|default:-}\t{failures} failures'],
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'push.unsubscribe' },

  {
    _tag: 'Tool',
    operation: 'push.test',
    render: { _tag: 'Text', lines: ['{delivered}\tdelivered\t{gone}\tgone\t{failed}\tfailed'] },
  },

  { _tag: 'Internal', operation: 'inbox.watch', reason: 'subscription: the inbox views follow it; inbox.list is the exposed read' },

  {
    _tag: 'Internal',
    operation: 'inbox.threadCounts',
    reason: 'Internal to `threads.facts`: how many unread inbox rows the caller holds per thread, in one grouped read; not a tool of its own',
  },

  {
    _tag: 'Internal',
    operation: 'inbox.readCommitted',
    reason: 'internal to the inbox plugin: the reads it committed, settled by finalize taps; inbox.markRead is the exposed write',
  },

  { _tag: 'Internal', operation: 'notifications.deliver', reason: 'internal to the inbox plugin: delivery channels observe it' },

  { _tag: 'Internal', operation: 'notifications.terminal', reason: 'tool and process output carries terminal notifications into it' },

  { _tag: 'Internal', operation: 'notify.act', reason: 'delivery seam: applies a notification action as the local event recipient' },

  { _tag: 'Internal', operation: 'notify.publish', reason: 'producer seam: plugins publish their notification events through Notify.publish' },

  { _tag: 'Internal', operation: 'notify.resolve', reason: 'producer seam: plugins close the notifications they published through Notify' },
]
