# Panel reachability audit (2026-12-16)

Owner report: Branch map was reachable only through Cmd+K; a search for “branch” in the rail `+` and the new tab
“Choose a view” launcher showed only JJ (VCS), Landing queue and Update. Audit of every `PanelKind` a built-in plugin
contributes (`ui-metadata.ts`), with the surfaces that reached it before this change and after it.

- **Before**: the rail `+` filtered out any kind with `params`, `instanceKey` or `opensIn: main` (unless `rail: true`);
  the launcher filtered out any kind whose `params` named `threadId` or whose `needs` was non-empty.
- **After**: both menus read the same `panelOffers` policy (`packages/web-plugin/src/panel-offers.ts`): every kind
  except the picker itself (`newTab`) and kinds needing a named value (`needs: ['plugin']`), with a thread view
  offered while a thread is focused and opening on that thread.
- **Cmd+K** is the palette `panel.open` fallback (`apps/web/src/web/shell-actions.ts`), which lists a thread view only
  while a thread is focused and hides kinds with `needs`.
- **Settings** is the `Open <view>` row at the foot of a plugin’s Settings section (`settings-panel-link`: its first
  zero-param view, one per plugin) plus rows that declare `opens`.

| Plugin            | Panel kind                | Title               | Params / needs                                                                    | Rail `+` before → after           | Launcher before → after | Cmd+K                | Settings           |
| ----------------- | ------------------------- | ------------------- | --------------------------------------------------------------------------------- | --------------------------------- | ----------------------- | -------------------- | ------------------ |
| activity          | `activity`                | Activity            | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| agent-browser     | `agent-browser`           | Thread browser      | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| agent-loop        | `questions.questions`     | Questions           | params ['thread', 'item'], key thread                                             | no → yes                          | yes → yes               | yes                  | —                  |
| agent-mail        | `agent-mail.messages`     | Agent messages      | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| agent-toolkit     | `agent-toolkit`           | Agent toolkit       | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| agents            | `agents`                  | Agents              | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (Settings row) |
| ai-accounts       | `ai-accounts`             | AI accounts         | params ['account']                                                                | no → yes                          | yes → yes               | yes                  | —                  |
| annotations       | `annotations`             | Annotations         | params ['threadId'], opens beside                                                 | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| artifacts         | `deliverables`            | Deliverables        | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| artifacts         | `media`                   | Media               | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| backlog           | `backlog.ready`           | Ready work          | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| backlog           | `backlog.board`           | Board               | params ['item', 'capture']                                                        | no → yes                          | yes → yes               | yes                  | —                  |
| best-of           | `best-of`                 | Best of             | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| branch-map        | `branch-map`              | Branch map          | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| checkpoints       | `checkpoints`             | Checkpoints         | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| code-intel        | `problems`                | Problems            | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| compositions      | `compositions.operations` | Operations          | params ['operation']                                                              | no → yes                          | yes → yes               | yes                  | —                  |
| compositions      | `compositions`            | Compositions        | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| delegation        | `subagents`               | Subagents           | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| disk              | `disk`                    | Storage             | params [], rail                                                                   | yes (rail tab) → yes              | yes → yes               | yes                  | yes (plugin link)  |
| drop              | `drop`                    | Drops               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| evals             | `evals`                   | Evals               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| fleet             | `fleet.hosts`             | Fleet               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| goals             | `goals`                   | Goals               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| host-monitor      | `host`                    | Host                | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| inbox             | `notification-inbox`      | Notifications       | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| inspect           | `inspect`                 | Inspect             | params ['regionId', 'itemId', 'nth'], opens right                                 | no → yes                          | yes → yes               | yes                  | —                  |
| integration-queue | `integration-queue`       | Landing queue       | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| integration-queue | `integration-queue-fleet` | Fleet landing queue | —                                                                                 | yes → yes                         | yes → yes               | yes                  | —                  |
| launcher          | `launcher`                | New tab             | newTab                                                                            | — (picker) → — (picker)           | — (picker) → — (picker) | yes                  | —                  |
| leftovers         | `leftovers`               | Leftovers           | params ['path']                                                                   | no → yes                          | yes → yes               | yes                  | —                  |
| members           | `thread-approvals`        | Who needs approval  | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| usage             | `usage`                   | Usage               | opens main, rail                                                                  | yes (rail tab) → yes              | yes → yes               | yes                  | yes (plugin link)  |
| tracing           | `traces`                  | Traces              | opens main, rail                                                                  | yes (rail tab) → yes              | yes → yes               | yes                  | yes (plugin link)  |
| plans             | `plans`                   | Plans               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| plugin-manager    | `packs`                   | Packs               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| plugin-manager    | `discover`                | Discover            | params ['plugin']                                                                 | no → yes                          | yes → yes               | yes                  | —                  |
| plugin-manager    | `whats-new`               | "What's new"        | —                                                                                 | yes → yes                         | yes → yes               | yes                  | —                  |
| plugin-manager    | `plugin`                  | Plugin              | params ['plugin'], needs ['plugin']                                               | — (needs value) → — (needs value) | no → — (needs value)    | — (plugin row)       | —                  |
| plugin-manager    | `notrecode-update`        | Update NOTREcode    | —                                                                                 | yes → yes                         | yes → yes               | yes                  | —                  |
| policies          | `policies`                | Policies            | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| pools             | `pools`                   | Pools               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| portals           | `portals`                 | Portals             | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| processes         | `processes`               | Processes           | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| processes         | `preview`                 | Preview             | params ['threadId'], opens beside                                                 | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| prompt-stash      | `prompts`                 | Prompts             | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| reviews           | `reviews`                 | Reviews             | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| reviews           | `review`                  | Review              | params ['threadId'], threadLauncher                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| runs              | `runs`                    | Runs                | params ['runId']                                                                  | no → yes                          | yes → yes               | yes                  | —                  |
| runs              | `elsewhere`               | Running elsewhere   | —                                                                                 | yes → yes                         | yes → yes               | yes                  | —                  |
| secret-sharing    | `secrets`                 | Secrets             | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| server-clients    | `server-clients.clients`  | Clients             | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| side-chat         | `side-chat`               | Side chat           | params ['threadId'], opens right                                                  | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| spaces            | `spaces`                  | Spaces              | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| task-collab       | `task-collab.tasks`       | Tasks               | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| team              | `team`                    | Team                | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| terminal          | `terminal`                | Terminal            | opens bottom                                                                      | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| thread-notify     | `subscriptions`           | Subscriptions       | params ['thread']                                                                 | no → yes                          | yes → yes               | yes                  | —                  |
| threads           | `threads`                 | Threads             | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| threads           | `threads.holds`           | Archive holds       | params ['threadId'], needs ['threadId'], key threadId                             | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| tools-core        | `approval-mode`           | Approval mode       | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| tools-core        | `files`                   | Files               | params ['threadId', 'path', 'line', 'goto', 'revision'], key path, threadLauncher | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| ui-kit            | `ui-kit`                  | UI kit              | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| watchtower        | `watchtower`              | Watchtower          | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| web-auth          | `pair-phone`              | Pair a phone        | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| web-auth          | `access-requests`         | Access requests     | —                                                                                 | yes → yes                         | yes → yes               | yes                  | —                  |
| whiteboard        | `whiteboard`              | Whiteboards         | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| workspace         | `pull-request`            | Pull request        | params ['threadId']                                                               | no → yes (with thread)            | no → yes (with thread)  | yes (thread focused) | —                  |
| workspace         | `workspaces`              | Workspaces          | —                                                                                 | yes → yes                         | yes → yes               | yes                  | yes (plugin link)  |
| workspace         | `vcs-history`             | VCS                 | rail, threadLauncher                                                              | yes (rail tab) → yes              | yes → yes               | yes                  | —                  |
| workstream        | `workstream.work`         | Workstreams         | params ['thread', 'item'], key thread                                             | no → yes                          | yes → yes               | yes                  | —                  |

## Commands that open a view (`PageCommand` with `run: OpenPanel`)

These are not panel kinds but plugin commands that open one; they stay reached from their own surface and the
palette when they declare a `palette` row (a thread command only while a thread is focused).

| Plugin        | Command                         | Opens kind              | Palette row                                                |
| ------------- | ------------------------------- | ----------------------- | ---------------------------------------------------------- |
| annotations   | page.annotations.remove         | annotations             | Delete annotations (onQuery)                               |
| annotations   | page.annotations.list           | annotations             | — (row action; panel paletteLabel “Show annotations” wins) |
| artifacts     | page.artifacts.media            | media                   | — (tab menu row “Media…”, context: thread)                 |
| artifacts     | page.artifacts.allmedia         | media                   | All media (all threads)                                    |
| backlog       | page.backlog.compose            | backlog.board           | New backlog item                                           |
| compositions  | page.compositions.operation     | compositions.operations | — (operation chip row)                                     |
| processes     | page.processes.preview.open     | preview                 | Open preview                                               |
| processes     | page.processes.preview.reload   | preview                 | Reload preview (onQuery)                                   |
| terminal      | page.terminal.run               | terminal                | — (terminal panel action)                                  |
| thread-notify | page.threadnotify.subscriptions | subscriptions           | — (thread menu row)                                        |
| threads       | page.threads.holds              | threads.holds           | What blocks archiving (thread focused)                     |
| tools-core    | page.toolscore.files.open       | files                   | — (path opener / mention chip)                             |
| tools-core    | page.toolscore.files.goto       | files                   | Go to file (thread focused, Mod+P)                         |
| workstream    | page.workstream.open            | workstream.work         | Open Workstreams                                           |

## Deliberate exceptions

- `launcher` (`newTab: true`): the “Choose a view” picker itself, never a row in its own list.
- `plugin` (`needs: ['plugin']`): one plugin’s detail view, opened from Settings › Plugins and Discover rows, which
  name the plugin; it cannot open bare.
- `threads.holds` (`needs: ['threadId']`) and the thread views (`params: ['threadId']`) appear in both menus while a
  thread is focused and open on it; with no thread focused they stay out, as in Cmd+K, instead of opening blank.
