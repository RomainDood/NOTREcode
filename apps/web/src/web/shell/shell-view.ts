import { Component, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import type { Panel } from '@notrecode/docklayout/tree'
import { Layouts, Rails } from '@notrecode/docklayout/tree'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { SettingsGroups } from '../settings-groups.ts'
import type { LayoutH, makeLayoutView } from '@notrecode/docklayout/ui/view'
import { ModelChanges } from '@notrecode/threads/contracts'
import { contextPlace } from '@notrecode/threads/header-measures'
import { Match, Option, Schema } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { classes, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { css } from '@notrecode/design/css'
import { shellChannel } from '@notrecode/web-plugin/shell-channel'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { islands } from '../effect-ui/islands.ts'
import { EmptyActions } from '../empty-actions.ts'
import { scopedId, withIdScope } from '@notrecode/web-plugin/id-scope'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { KernelClient } from '../kernel-client.ts'
import { viewer } from '@notrecode/web-plugin/viewer'
import { maxPending } from '@notrecode/threads/web/attachments'
import { connectionNotice } from '../views/connection-notice.ts'
import type { PaletteContext } from '../views/palette.ts'
import { ConfigChild, islandChild, OnboardingChild, SetupNoticeChild, ShortcutsChild } from './children.ts'
import { type CommandItem, ShellChrome, shellStyles } from './chrome.ts'
import { IslandHostMessage, OnboardingMessage, SettingsDialogMessage, ShortcutsMessage } from './chrome-parts.ts'
import { PanelBadgeCounts } from './panel-badges.ts'
import { RailOrganize } from './rail-organize.ts'
import { RailFolderIcons } from './rail-folder-icons.ts'
import { paletteFrame } from './palette-frame.ts'
import { makeRegion, type RegionOptions, Regions, ShellRegions } from './regions.ts'
import { PanelPage } from './panel-page.ts'
import { SettingsSectionsPart } from './settings-sections-part.ts'
import { StatusItems } from './status-items.ts'
import { TabMenu } from './tab-menu.ts'
import { type ShellBodyRequirements, ShellLayout, type ShellRegistry, shellKinds, shellSlots, slotBudget } from './shell-layout.ts'
import { HistoryMenu } from './history-menu.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { threadLaunchers } from '@notrecode/web-plugin/thread-launchers'
import { PanelActions } from './panel-actions.ts'
import { ShellRead } from './shell-read.ts'
import { sidebarView } from './sidebar.ts'
import { ThemeMessage } from './theme-part.ts'
import { type ThreadPanelModel, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { composerPopoverSlot, threadRegionExtra, type ThreadRegionName, ThreadRegions } from '@notrecode/threads/web/thread-regions'
import { ThreadAccess } from '@notrecode/threads/web/thread-rights'
import { ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/** The thread header's panel icons: a quiet group before the ⋯; a phone's header folds them (the palette opens each). */
const launcherStyles = { strip: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, phone: { display: 'none' } }) }

/** A launcher's icon: the mask class the registry resolved from its view's icon, else the generic panel mask. */
const launcherIcon = (mask: string | undefined) => mask ?? iconMasks.panel

/**
 * The Effect UI shell root's view (`main.ts`'s `view`): the phone's drawer, the WebMCP strip, the layout with the
 * shell's own panel kinds, Settings, the board, the picker, the palette and the `?` sheet. Every view that was an island
 * is a child here, with the props and events its island host passed.
 */

type H = Html.H<ShellMessage>
type Content = View.Content<ShellMessage, KernelClient>

/** The WebMCP strip (`@notrecode/webmcp/web/pairing-strip`): its own chunk, loaded with the pairing that draws it. */
const WebMcpStripChild = Component.lazy('WebMcpStrip', () => import('@notrecode/webmcp/web/pairing-strip').then(module => module.WebMcpStrip))

/**
 * The Settings dialog's frame (`settings-dialog.ts`): its own chunk, loaded with the first open. The sections stay the
 * shell's content (the `sections` slot), so the frame can move out of the page without them.
 */
const PageDialogChild = Component.lazy('PageDialog', () => import('./page-dialog-view.ts').then(module => module.PageDialogView))
const TipsHostChild = Component.lazy('TipsHost', () => import('./tips-host.ts').then(module => module.TipsHost))
const ContextColumnChild = Component.lazy('ContextColumn', () => import('../views/context-column-component.ts').then(module => module.ContextColumn))
const RailUndo = Component.lazy('RailUndo', () => import('../views/rail-undo-toast.ts').then(module => module.RailUndo))
const FollowFrame = Component.lazy('FollowFrame', () => import('@notrecode/presence/web/follow-frame').then(module => module.FollowFrame))
/** The folded tag's status-bar chip, from the same chunk: a follow that is tucked away loads one module, not two. */
const FollowTagChip = Component.lazy('FollowTagChip', () => import('@notrecode/presence/web/follow-frame').then(module => module.FollowTagChip))
const SettingsDialogChild = Component.lazy('SettingsDialog', () => import('./settings-dialog.ts').then(module => module.SettingsDialog))
/** A panel's width handle, keyed by the panel: two unkeyed handles would share one instance once a panel is copied. */
const DocumentColumnChild = Component.lazy('DocumentColumn', () => import('../views/column-handle-component.ts').then(module => module.DocumentColumn))

const identity = (message: ShellMessage) => message
/** Whether the right side area holds a panel and shows it: DSH's top bar toggle says Hide then. */
const rightDockOpen = (model: ShellModel) => {
  const right = Layouts.docksOf(model.panels.layout).right
  return right.group !== null && !right.collapsed
}

const toPanels = (message: Parameters<typeof ShellMessage.GotPanelsMessage>[0]['message']) => ShellMessage.GotPanelsMessage({ message })

const decodeIslandEvent = Schema.decodeUnknownOption(IslandEvents)

/** An island's `OpenPanel` event, read from what its slot emitted; anything else is `undefined`. */
const openRequest = (event: Schema.Json) => {
  const decoded = Option.getOrUndefined(decodeIslandEvent(event))
  return decoded?._tag === 'OpenPanel' ? decoded : undefined
}

const styles = {
  seat: css.class({ display: 'contents' }),
  /**
   * What `shellStyles.main` puts on the work area's own children. Those are now a region's items, and a region and its
   * items are `display: contents` wrappers, so the rule follows both wrappers down to the boxes it still styles.
   */
  mainRegions: css.class({
    '& > [data-ui-region] > [data-ui-item] > *': { flex: 1, width: '100%', minWidth: 0, minHeight: 0 },
    '& > [data-ui-region] > [data-ui-item] > [data-webmcp-pairing]': { flex: '0 0 auto' },
    // The connection card floats in the corner: it keeps its own width, and the work area keeps its place.
    '& > [data-ui-region] > [data-ui-item] > #connection-notice': { flex: 'none', width: 'auto' },
  }),
}

export interface ShellViewOptions {
  readonly registry: ShellRegistry
  readonly layoutView: ReturnType<typeof makeLayoutView<ShellBodyRequirements>>
}

/** The rail foot's shell controls: the phone drawer keeps them in its fixed foot, Settings first. */
const drawerFootIds: ReadonlyArray<string> = ['core:settings', 'core:theme', 'core:install', 'core:connection']

export const makeShellView = (options: ShellViewOptions) => {
  const { registry, layoutView } = options

  /** A slot's items, drawn by the layout (`contributeUi`); a slot nothing fills draws nothing. */
  const filled = (name: string) => registry.slotItems(name).length > 0
  const slot = (
    h: H,
    model: ShellModel,
    input: {
      readonly name: string
      readonly input: Panel['params']
      /** What the items' `when` reads beside `input` (`context`), never their params: a change keeps them mounted. */
      readonly when?: Panel['params']
      readonly key?: string
      readonly item?: string
      readonly loading?: string
      readonly part?: 'shown' | 'folded'
      /** How many pinned items a phone's bar has room for (`ThreadPanelModel.headerFit`); `null` keeps them all. */
      readonly pinnedShown?: number | null
    },
  ) => {
    const budget = slotBudget(input.name)
    const pinnedShown = input.pinnedShown ?? undefined
    const fold = budget === undefined || input.part === undefined ? undefined : { ...budget, part: input.part, pinnedShown }
    return layoutView(h, model.panels, { wrap: toPanels, slot: { ...input, fold } })
  }

  /** The kind id a `page.panel.open` command item opens, if it names one. */
  const openedKind = (item: CommandItem) => {
    const kind = item.command.command === 'page.panel.open' ? item.command.input['kind'] : undefined
    return typeof kind === 'string' ? kind : undefined
  }

  /** A kind's pill, from its live count or, until the plugins' kinds register, the one this device last saw. */
  const badgeOf = (model: ShellModel, id: string | undefined) =>
    PanelBadgeCounts.badgeOf({ counts: model.badges, id, kind: id === undefined ? undefined : registry.kind(id), registered: model.pluginsLoaded })

  /** One of the shell's regions (`regions.ts`): the slot's items, the shell's own among them as core items. */
  const { region } = makeRegion({ registry })

  /**
   * The rail foot's slot (`shell.rail-foot`): one item per control, the shell's and the plugins' in rank order. The left
   * rail's foot draws them as 30 px squares (`compact`); a phone, which draws no rail, lists the same items as its menu's rows.
   */
  const railFoot = (h: H, model: ShellModel, options: { readonly compact: boolean; readonly pick?: RegionOptions['pick']; readonly key?: string }) =>
    region(h, model, {
      name: ShellRegions.railFoot,
      // A plugin's island here draws the rail's square or the menu's row by this (the inbox's bell).
      input: { compact: String(options.compact) },
      key: options.key ?? (options.compact ? 'rail-foot' : 'menu-foot'),
      // On the rail a launcher drags between its foot and its top (owner round 31); the phone's menu lists them all.
      drag: options.compact ? Rails.launcherDrag : undefined,
      pick: options.pick,
      core: ShellChrome.footControls(h, model, options),
      // A command launcher that opens a panel wears that panel kind's declared pill (`PanelKind.badge`); an island
      // launcher (the inbox's bell) draws its own from the same declared count.
      command: item => ShellChrome.commandButton(h, item, { ...options, badge: badgeOf(model, openedKind(item)) }),
    })

  /**
   * The projects under the rail's + (`shell.rail-projects`, Discord's server column): a hairline, then the slot's items.
   * A phone draws them as its menu's rows (`compact: false`). A slot nothing fills (or every item hidden) draws no line.
   */
  const railProjects = (h: H, model: ShellModel, options: { readonly compact: boolean }) =>
    Regions.drawnIds(registry.slotItems(ShellRegions.railProjects), model.regionLayout[ShellRegions.railProjects]).length === 0
      ? null
      : h.div
          .class(options.compact ? shellStyles.railProjects : shellStyles.menuProjects)
          .attr('data-rail-projects', options.compact ? 'rail' : 'menu')
          .children(
            region(h, model, {
              name: ShellRegions.railProjects,
              input: { compact: String(options.compact) },
              key: options.compact ? 'rail-projects' : 'menu-projects',
              core: {},
              // A pick opens what it names through the page command, so the phone's menu makes way for it (`PressedCommand`).
              onItemEvent: (_item, event) => {
                const open = openRequest(event)
                return open === undefined
                  ? undefined
                  : ShellMessage.PressedCommand({ command: { id: pageCommandId('panel.open'), input: { kind: open.kind, params: open.params } } })
              },
            }),
          )

  /**
   * The phone drawer's sections from the rail's regions: the projects as rows with their count, the rail foot's plugin
   * launchers (Board, Notifications…) as its Panels section, and the shell's own foot controls (Settings, the theme, the
   * connection dot) as the drawer's fixed foot, Settings first as DSH's menu ends.
   */
  const drawerParts = (h: H, model: ShellModel) => {
    const projects = railProjects(h, model, { compact: false })
    const projectCount = Regions.drawnIds(registry.slotItems(ShellRegions.railProjects), model.regionLayout[ShellRegions.railProjects]).length
    const launchers = registry.slotItems(ShellRegions.railFoot).filter(item => !drawerFootIds.includes(item.id))
    return {
      projects: projects === null ? null : { content: projects, count: projectCount },
      panels:
        Regions.drawnIds(launchers, model.regionLayout[ShellRegions.railFoot]).length === 0
          ? null
          : railFoot(h, model, { compact: false, pick: { except: drawerFootIds }, key: 'menu-panels' }),
      foot: railFoot(h, model, { compact: false, pick: { only: drawerFootIds }, key: 'menu-foot' }),
    }
  }

  /**
   * A phone's new-thread page draws the thread list above its composer: agent workbenches on a phone open on the
   * running and recent work beside a way to start new (plans/09-decisions.md, Phone landing).
   */
  const landingThreads = (h: H, model: ShellModel) =>
    model.panels.phone && model.threadTitles.length > 0
      ? h.div
          .class(classes(shellStyles.landing, phoneTargets))
          .attr('data-landing-threads', '')
          .children(
            region(h, model, {
              name: ShellRegions.phoneLanding,
              input: {},
              key: 'phone-landing',
              core: {},
            }),
          )
      : null

  /** The host's missing required step, named on a page reached from another machine (`views/setup-notice-component.ts`). */
  const hostSetup = (h: H, step: ShellModel['onboarding']['blocking']) =>
    step === null
      ? null
      : h.div
          .key(`setup:${step.title}`)
          .children(SetupNoticeChild(h, { key: `setup:${step.title}`, props: { title: step.title, hint: step.hint, command: step.command ?? 'notre setup' } }))

  /** The first-run card: keyed by each report, so a new one mounts the card with fresh props. */
  const onboardingCard = (h: H, model: ShellModel) => {
    const compact = model.threadTitles.length > 0
    const key = `onboarding:${model.onboarding.placed}:${compact ? 'line' : 'card'}:${model.onboarding.dismissed ? 'away' : JSON.stringify(model.onboarding.report)}`
    return h.div
      .key(key)
      .attr('id', 'onboarding-island')
      .children(
        OnboardingChild(h, {
          key,
          props: { report: model.onboarding.report, dismissed: model.onboarding.dismissed, compact },
          onEmit: () => ShellMessage.GotOnboardingMessage({ message: OnboardingMessage.Dismissed() }),
        }),
      )
  }

  /** The header chips past their budget, drawn at the top of the thread's ⋯ menu: the start group's, then the end group's. */
  const headerChips = (h: H, model: ShellModel, options: { readonly panel: string; readonly threadId: string }): Content => {
    const key = `${options.panel}:${options.threadId}`
    const item = model.threads[options.panel]
    const input = { threadId: options.threadId }
    const when = { context: contextPlace({ shown: item?.contextShown ?? true, open: model.contextColumn.open }) }
    return h.div
      .style({ display: 'contents' })
      .children(
        slot(h, model, { name: shellSlots.threadHeaderLead, input, when, key, part: 'folded' }),
        slot(h, model, { name: shellSlots.threadHeader, input, when, key, part: 'folded', pinnedShown: item?.headerFit ?? null }),
      )
  }

  /** What the shell draws into one thread panel: its chrome and the plugin slots; the rest is the panel's own. */
  const threadInputs = (h: H, model: ShellModel, item: ThreadPanelModel, panel: string) => {
    const threadView = item.threadView
    const threadId = threadView.threadId
    // A picked model wins; otherwise the model the thread last answered on, so the chip never hides what runs.
    const running = ModelChanges.currentOf(threadView.messages)
    const runningLabel = running === null ? '' : ModelChanges.label(running)
    const installationRoute = threadId === '' && !threadView.agentPicked && !threadView.role ? model.installationRoute : null
    const shownModel = installationRoute?.model ?? (threadView.agent.model !== '' ? threadView.agent.model : runningLabel)
    const shownRuntime = installationRoute === null ? threadView.agent.id : (installationRoute.model.split('/')[0] ?? '')
    const accountLabel = installationRoute?.account ?? threadView.accountName
    // What the composer runs with, for the model seat a plugin draws in `thread.composer.end` (`composerSeat.shown`).
    const seatRoute = {
      agent: shownRuntime,
      model: shownModel,
      effort: installationRoute?.effort ?? threadView.effort,
      account: installationRoute?.account ?? threadView.route?.account ?? '',
      accountName: accountLabel,
    }
    const isCurrent = model.currentPanel === '' || model.threads[model.currentPanel] === item
    // Where the context column stands (one home per fact): the header and the dock draw what it shows only where it does not.
    const context = contextPlace({ shown: item.contextShown, open: model.contextColumn.open })
    // The plan's step line gives way to the column's Plan card while it is on screen: its `when` reads `context`, which
    // stays out of the items' params, so folding the column mounts none of them again.
    const regionWhen = (name: ThreadRegionName) => (name === ThreadRegions.composerDock ? { context } : undefined)
    // The first-run card belongs to the machine that runs the installation: its steps are that machine's own shell work.
    const gate = { threadId, remote: viewer.remote }
    const setup = EmptyActions.setupPrompt(gate)
    return {
      panel,
      phone: model.panels.phone,
      // The bar names the thread the list shows (`threads.watch`), so a rename (the bar's field, the ⋯'s Edit title) reaches it.
      title: threadId === '' ? '' : (model.threadTitles.find(thread => thread.threadId === threadId)?.title ?? threadView.title),
      wrap: (message: Parameters<typeof ShellMessage.GotThreadsMessage>[0]['message']) => ShellMessage.GotThreadsMessage({ key: panel, message }),
      // DSH's top bar ends with the right panel's toggle; a phone has no right panel beside the thread.
      trail: (): Content =>
        h.span.style({ display: 'contents' }).children(
          // DSH's ⋯: the thread tab's menu (pin, rename, status, copy, mention, close, layout) under this button.
          ShellChrome.threadMenuButton(h, {
            id: scopedId('thread-menu'),
            open: model.panels.menu === TabMenu.keyFor(panel, scopedId('thread-menu')),
            toggle: toPanels(LayoutMessage.ToggledMenu({ menu: TabMenu.keyFor(panel, scopedId('thread-menu')) })),
          }),
          ShellChrome.panelToggle(h, {
            open: rightDockOpen(model),
            empty: Layouts.docksOf(model.panels.layout).right.group === null,
            toggle: toPanels(LayoutMessage.ToggledDock({ side: 'right' })),
          }),
        ),
      // The thread's own panels at the header's end (owner 2026-12-07, VS Code's editor title actions): one icon per view a
      // plugin declares `threadLauncher`, opening it on this thread as `page.panel.open` does; lit while it is open.
      launchers: (): Content | null => {
        const launchers = threadLaunchers({
          kinds: registry.kinds(),
          panels: model.panels.layout.panels,
          threadId,
          focusedThreadId: model.threads[model.currentPanel]?.threadView.threadId ?? '',
        })
        return launchers.length === 0
          ? null
          : h.span
              .class(launcherStyles.strip)
              .attr('data-part', 'thread-launchers')
              .children(
                ...launchers.map(launcher =>
                  h.button
                    .attr('type', 'button')
                    .attr('data-thread-launcher', launcher.kind)
                    .attr('aria-label', `Open ${launcher.title} for this thread`)
                    .attr('aria-pressed', String(launcher.open))
                    .attr('data-tip', launcher.title)
                    .attr('data-tip-side', 'bottom')
                    .class(buttonClasses.iconHeader)
                    .on('click', ShellMessage.PressedCommand({ command: launcher.command }))
                    .children(h.span.class(launcherIcon(launcher.icon)).attr('aria-hidden', 'true')),
                ),
              )
      },
      lead: (): Content => ShellChrome.drawerButton(h, model, { id: scopedId('open-sidebar'), wrap: identity }),
      // DSH's `conversation.input.overlay`: the one plugin item `page.composer.popover` named, on the focused tab's card.
      // The item places itself against the card (`anchor`, the kit's Popover in the top layer), so its host takes no room.
      popover: (): Content | null =>
        !isCurrent || model.composerPopover === ''
          ? null
          : h.div
              .key(`composer-popover:${model.composerPopover}`)
              .class(shellStyles.pickerIsland)
              .attr('data-part', 'composer-popover')
              .children(
                region(h, model, {
                  name: composerPopoverSlot,
                  input: { threadId, popover: model.composerPopover, anchor: scopedId('composer-card') },
                  key: `${panel}:${threadId}:popover`,
                  core: {},
                }),
              ),
      // Plugin header actions (`thread.header.actions`), ordered by their before/after; slot keys name the panel too.
      // What passes their budget folds into the thread's ⋯ (`headerChips`); a phone's header folds them all.
      headerSlot: (): Content | null =>
        threadId === ''
          ? null
          : slot(h, model, {
              name: shellSlots.threadHeader,
              input: { threadId },
              when: { context },
              key: `${panel}:${threadId}`,
              part: 'shown',
              pinnedShown: item.headerFit,
            }),
      headerLead: (): Content | null =>
        threadId === ''
          ? null
          : slot(h, model, { name: shellSlots.threadHeaderLead, input: { threadId }, when: { context }, key: `${panel}:${threadId}`, part: 'shown' }),
      // The column's place, from this device's fold and before any card answers: the panel draws its box (320 px, or the
      // 40 px toggle) on the first paint, so the cards' read never moves the conversation beside it.
      contextColumn: ShellRead.contextColumnPlace(model.contextColumn),
      contextWidth: ShellRead.contextColumnWidth(model.contextColumn),
      // The context column and its phone strip: what a card asks (its fold, a row's command) runs as the palette runs it.
      context: (part: 'column' | 'strip'): Content | null =>
        threadId === ''
          ? null
          : ContextColumnChild(h, {
              key: `context:${part}:${panel}:${threadId}`,
              props: {
                panel,
                part,
                threadId,
                since: threadView.seen.thread === threadId ? threadView.seen.at : null,
                open: model.contextColumn.open,
                folded: model.contextColumn.folded,
                width: ShellRead.contextColumnWidth(model.contextColumn),
                phone: model.panels.phone,
                answering: threadView.answerWait,
              },
              onEmit: event => ShellMessage.PressedCommand({ command: { id: pageCommandId(event.command), input: event.input } }),
            }),
      // The first-run checklist sits on the empty page of the current New thread tab only; another machine's browser
      // gets the one line naming the command only the host can run, and only while the installation has work left.
      onboarding: (): Content | null => {
        if (setup === 'none') return null
        if (setup === 'host') return model.onboarding.visible ? hostSetup(h, model.onboarding.blocking) : null
        return isCurrent ? onboardingCard(h, model) : h.p.class(settingsNote).children('Type below to start this thread.')
      },
      landing: (): Content | null => (threadId === '' && isCurrent ? landingThreads(h, model) : null),
      // The panel's three regions: settled by `resolveSlot` over the panel's own items, keyed by tab and thread so two
      // tabs keep their own plugin items' state.
      region: (
        name: ThreadRegionName,
        core: Readonly<Record<string, () => Content | null>>,
        onItemEvent?: (item: string, event: Schema.Json) => ShellMessage | undefined,
      ): Content => {
        // The model seat finds its card (`anchor`, the same for the panel's life) and what it shows on it through the
        // channel, so a pick never mounts it again.
        const anchor = name === ThreadRegions.composerEnd ? scopedId('composer-card') : ''
        if (anchor !== '') composerSeat.shown.publish({ ...composerSeat.shown.current(), [anchor]: seatRoute })
        const seat = anchor === '' ? {} : { anchor }
        return region(h, model, {
          name,
          // `agent`: the agent profile (role) the thread runs, apart from its model route (`roleOf`; `''` lets an item read
          // the thread's own), so an item names who answers next. `reader`: who sits in the composer's place, so a
          // plugin's item can stand in for the reader's line (`readerOf`). The Working line's items also read the turn they
          // count from `runId`, which `threadRegionExtra` hands only that region.
          input:
            threadId === ''
              ? { threadId, agent: ThreadViewPart.roleOf(threadView), ...seat }
              : {
                  threadId,
                  agent: ThreadViewPart.roleOf(threadView),
                  reader: ThreadAccess.readerOf(threadView.rights),
                  ...seat,
                  ...threadRegionExtra({ name, runId: threadView.runId }),
                },
          // The first-run card is the empty page's one prompt: while it is on screen the starter tasks wait (VISION §2.13),
          // and a remote view keeps neither — the starters are what the card hands over to (`firstRun` gates their item).
          when:
            threadId === '' ? { firstRun: setup !== 'host' && model.onboarding.placed > 0 && !model.onboarding.visible ? 'done' : 'open' } : regionWhen(name),
          key: `${panel}:${threadId}`,
          core,
          onItemEvent,
        })
      },
    }
  }

  /**
   * One registered island (`effect-ui/islands.ts`) with its params and its panel (`''` in a Settings tab, one per page):
   * its one event opens the panel it names.
   */
  const island = (h: H, entry: (typeof islands)[number], options: { readonly params: Panel['params']; readonly key: string; readonly instance: string }) =>
    h.div
      .key(options.key)
      .attr('id', `island-${entry.id}`)
      .children(
        islandChild(
          entry,
          options.params,
          options.instance,
        )(h, {
          key: options.key,
          onEmit: event =>
            event._tag === 'OpenPanel'
              ? ShellMessage.GotIslandHostMessage({ message: IslandHostMessage.OpenPanel({ kind: event.kind, params: event.params }) })
              : undefined,
        }),
      )

  /**
   * Settings' settings form: one plugin's, or every plugin's under the search and the Modified filter. Keyed by its
   * panel too: two Settings panels (the sidebar's and a tab of the main area) draw two of these.
   */
  const settingsForm = (
    h: H,
    panel: string,
    input: { readonly plugin: string; readonly query: string; readonly modified: boolean; readonly omit?: ReadonlyArray<string> },
  ) =>
    h.div
      .key(`config:${panel}:${input.plugin}`)
      .attr('id', input.plugin === '' ? 'config-island' : `config-island-${input.plugin}`)
      // The search results are a form of their own: they read the settings again as they open, so Modified lists what
      // changed since Settings opened (another page, the CLI or an agent wrote it).
      .children(
        ConfigChild(h, {
          key: `config:${panel}:${input.plugin}:${input.query !== '' || input.modified ? 'search' : 'all'}`,
          props: { plugin: input.plugin, query: input.query, modifiedOnly: input.modified, omit: [...(input.omit ?? [])] },
          onEmit: ({ _tag, ...choice }) => ShellMessage.GotThemeMessage({ message: ThemeMessage.Chose(choice) }),
        }),
      )

  /** One Settings section's panel: a built-in view, a registered island (`island:<id>`) or a plugin's section (`plugin:<id>`). */
  const settingsSectionPanel = (h: H, model: ShellModel, panel: string, value: string): Content => {
    if (value === 'general') return settingsForm(h, panel, { plugin: '', query: '', modified: false })
    const id = value.slice(7)
    if (value.startsWith('island:')) {
      const entry = islands.find(candidate => candidate.id === id)
      return h.div
        .key(`${panel}:${value}`)
        .class(settingsPanel)
        .children(entry === undefined ? h.div.attr('id', `island-${id}`) : island(h, entry, { params: {}, key: `${panel}:${value}`, instance: '' }))
    }
    return h.div
      .key(`${panel}:${value}`)
      .class(settingsPanel)
      .attr('data-settings-section', id)
      .children(slot(h, model, { name: shellSlots.settings, input: {}, key: `settings:${panel}`, item: id, loading: 'Loading…' }))
  }

  /** Settings' sections: the same in the dialog and in the Settings panel (only one of them is ever drawn). */
  const settingsSections = (h: H, model: ShellModel, panel: string) =>
    SettingsSectionsPart.view(h, model.settingsSections, {
      selected: model.settingsTab,
      phone: model.panels.phone,
      registry,
      index: model.settingsIndex,
      panel,
      enabled: model.pluginsLoaded ? model.enabledPlugins : undefined,
      listReady: model.pluginsLoaded || model.status !== 'connected',
      draw: value => settingsSectionPanel(h, model, panel, value),
      form: input => settingsForm(h, panel, input),
      rail: SettingsGroups.rail(model.panels.layout),
      wrap: message => ShellMessage.GotSettingsSectionsMessage({ message }),
      run: command => ShellMessage.PressedCommand({ command }),
      layout: message => toPanels(message),
      pluginTitle: plugin => model.settingsIndex.plugins.find(each => each.id === plugin)?.title,
    })

  /** Draws the shell's panel kinds; a plugin's kind with a body never reaches here. */
  const panelView = (h: H, model: ShellModel, panel: Panel): Content => {
    if (panel.kind === shellKinds.thread) {
      const item = model.threads[panel.id]
      // The moment between a tab opening or being retargeted (the restored layout over the default's new thread) and its
      // live panel following (one update): an empty panel, not a flash of another thread or of the new-thread layout.
      if (item === undefined || model.threadSync[panel.id] !== ShellLayout.threadOf(panel))
        return h.div.class(shellStyles.panelPadding).attr('aria-busy', 'true')
      const plain = model.currentPanel === '' ? panel.id : model.currentPanel
      return withIdScope(panel.id === plain ? '' : panel.id, () => ThreadPanelPart.view(h, item, threadInputs(h, model, item, panel.id)))
    }
    if (panel.kind === shellKinds.railOrganize)
      return RailOrganize.view(h, model, {
        registry,
        title: shown => ShellRead.panelTitle(model, shown) ?? shown.title ?? registry.kind(shown.kind)?.title ?? shown.kind,
      })
    // The dialog is closed while Settings is a tab (`OpenedSettingsTab`), so its sections are drawn once.
    if (panel.kind === shellKinds.settings)
      return h.div
        .class(classes(shellStyles.settingsTab, phoneTargets))
        .attr('data-settings-panel', '')
        .children(
          settingsSections(h, model, panel.id),
          DocumentColumnChild(h, { key: `document-column:${panel.id}`, props: { panel: panel.id, kind: panel.kind } }),
        )
    if (panel.kind === shellKinds.settingsSection) {
      const section = typeof panel.params['section'] === 'string' && panel.params['section'] !== '' ? panel.params['section'] : 'general'
      return h.div
        .key(`settings-section:${panel.id}`)
        .class(classes(shellStyles.panelPadding, phoneTargets))
        .attr('data-settings-section-tab', section)
        .children(
          settingsSectionPanel(h, model, panel.id, section),
          DocumentColumnChild(h, { key: `document-column:${panel.id}`, props: { panel: panel.id, kind: panel.kind } }),
        )
    }
    const entry = islands.find(candidate => candidate.id === panel.kind)
    // Every panel page comes from the shell (golden rule 16): the kind declares its column, the shell draws it and the
    // one width handle beside it, so a view needs no page class of its own, and one that declares `false` fills its pane.
    if (entry !== undefined)
      return h.div.class(shellStyles.panelPadding).children(
        PanelPage(h, {
          panel: panel.id,
          kindId: panel.kind,
          kind: registry.kind(panel.kind),
          children: [island(h, entry, { params: panel.params, key: panel.id, instance: panel.id })],
        }),
      )
    return h.p.class(shellStyles.panelPadding).children(`No view for the ${panel.kind} panel: enable the plugin that provides it, or close this tab.`)
  }

  /** What the palette's rows read: the thread on screen it acts on, and what that thread can do now. */
  const paletteContext = (model: ShellModel): PaletteContext => {
    const item = ShellRead.threadOnScreen(model)
    const pending = item?.runControl.pendingApproval ?? null
    const runId = item?.runControl.runId ?? ''
    return {
      threadId: item?.threadView.threadId ?? '',
      followedThreadId: ShellRead.currentThreadId(model),
      runId,
      busy: item?.threadView.busy ?? false,
      runFailed: item?.runControl.state === 'failed' && runId !== '',
      replaying: (item?.threadView.scrub ?? null) !== null,
      pendingApproval: pending === null || runId === '' ? null : { runId, approval: pending.key },
      composerOpen: item !== undefined,
      canSend: item !== undefined && (item.threadView.draft.trim() !== '' || (!item.threadView.busy && item.threadView.pending.length > 0)),
      canAttach: item !== undefined && !item.threadView.busy && item.threadView.pending.length < maxPending,
      enabledPlugins: model.enabledPlugins,
      pluginsLoaded: model.pluginsLoaded,
      hiddenViews: hiddenViews(model),
    }
  }

  /** The views removed from either rail's strip, named as their tabs are: the palette's Show rows. */
  const hiddenViews = (model: ShellModel) => {
    const { docks, panels } = model.panels.layout
    return [...(docks?.left.hidden ?? []), ...(docks?.right.hidden ?? [])].flatMap(id => {
      const panel = panels[id]
      return panel === undefined
        ? []
        : [{ panel: id, title: ShellRead.panelTitle(model, panel) ?? panel.title ?? registry.kind(panel.kind)?.title ?? panel.kind }]
    })
  }

  const shortcuts = (h: H, model: ShellModel) =>
    model.shortcuts.open
      ? h.div
          .key('shortcuts:open')
          .attr('id', 'shortcuts-island')
          .children(ShortcutsChild(h, { key: 'shortcuts', onEmit: () => ShellMessage.GotShortcutsMessage({ message: ShortcutsMessage.Closed() }) }))
      : h.div.key('shortcuts:closed').attr('id', 'shortcuts-island').attr('hidden', '')

  /** A paired tab whose strip is folded: its icon sits in the status bar, not in a row above the layout. */
  const webmcpFolded = (model: ShellModel) => model.webmcpRequested && model.webmcpPairing !== null && model.webmcpHidden

  /**
   * The tab's WebMCP binding, a strip of its own (`pairing-strip.ts` in plugins/webmcp): loaded with its first draw, so the entry does not
   * carry it. `folded` draws it as the status bar's icon, otherwise it is the row above the layout.
   */
  // A tab pairing itself folded on load draws no "Pairing this tab…" row: it would push the layout down, then fold away.
  const webmcpPairingFolded = (model: ShellModel) => model.webmcpRequested && model.webmcpPairing === null && model.webmcpHidden && model.webmcpError === ''
  /** Whether the WebMCP strip shows, in the page (`folded: false`) or as the status bar's chip (`folded: true`). */
  const webmcpShown = (model: ShellModel, folded: boolean) =>
    (model.webmcpRequested || model.webmcpError !== '') && !webmcpPairingFolded(model) && webmcpFolded(model) === folded

  const webmcpStrip = (h: H, model: ShellModel, folded: boolean) =>
    webmcpShown(model, folded)
      ? WebMcpStripChild(h, {
          key: folded ? 'webmcp-status' : 'webmcp-strip',
          props: {
            requested: model.webmcpRequested,
            error: model.webmcpError,
            pairing: model.webmcpPairing,
            phone: model.panels.phone,
            hidden: model.webmcpHidden,
            menuOpen: model.webmcpMenuOpen,
            auto: model.webmcpAuto === 'pairing',
          },
          onEmit: event => {
            return Match.valueTags(event, {
              Ended: event => ShellMessage.WebMcpPairEnded({ error: event.error }),
              Hid: () => ShellMessage.WebMcpHid(),
              Shown: () => ShellMessage.WebMcpShown(),
              MenuToggled: () => ShellMessage.WebMcpMenuToggled(),
              AutoPairOff: () => ShellMessage.WebMcpAutoPairOff(),
            })
          },
        })
      : null

  /** The page title: the thread the chrome acts on, else the app's name. */
  const title = (model: ShellModel) => {
    const item = ShellRead.currentThread(model)
    return item === undefined || item.threadView.threadId === '' ? 'NOTREcode' : `${item.threadView.title} · NOTREcode`
  }

  /**
   * The following tag folded into the status bar (owner ask, as the WebMCP strip folds into its chip): her name on the
   * bar's one line where the page's state lives, never over the page's content, and a press puts the tag back.
   */
  const followChip = (h: H, model: ShellModel) =>
    model.follow === null || !model.follow.folded
      ? null
      : FollowTagChip(h, {
          key: 'follow-status-chip',
          props: { name: model.follow.name, color: model.follow.color },
          onEmit: () => ShellMessage.RestoredFollow(),
        })

  // The root's own `h`, with `keepAlive`: the layout keeps each panel's view alive while it moves or waits behind a tab.
  const view = (h: LayoutH<ShellMessage>, model: ShellModel) => {
    // The thread list (the threads plugin's panel) marks the row the shell shows and keeps open threads unbadged.
    shellChannel.publish({ activeThreadId: ShellRead.currentThreadId(model), openThreadIds: [...ShellRead.openThreadIdsOf(model)] })
    const item = ShellRead.currentThread(model)
    const empty = item === undefined || item.threadView.threadId === ''
    const context = paletteContext(model)
    return (
      h.div
        .class(shellStyles.app)
        .attr('data-sidebar', model.sidebarOpen ? 'open' : 'closed')
        // The shell's controls are settled once `plugins.list` answered: a capture waits for it before pressing a row.
        .attr('data-plugins', model.pluginsLoaded ? 'loaded' : 'pending')
        .children(
          // A phone draws no rail: its app menu is a drawer the switcher's lead button opens.
          region(h, model, {
            name: ShellRegions.drawer,
            input: {},
            key: 'drawer',
            core: {
              'core:drawer': () => (model.panels.phone ? sidebarView(h, model, drawerParts(h, model)) : null),
            },
          }),
          region(h, model, {
            name: ShellRegions.scrim,
            input: {},
            key: 'scrim',
            core: {
              'core:scrim': () =>
                model.panels.phone ? h.div.class(shellStyles.scrim).attr('aria-hidden', 'true').on('click', ShellMessage.ClosedSidebar()) : null,
            },
          }),
          h.main
            .attr('id', 'thread-view')
            .class(classes(shellStyles.main, styles.mainRegions))
            .attr('data-empty', empty ? 'true' : 'false')
            .children(
              // A floating card while the page is not connected or runs an older build: the state, and the way back (WW6).
              region(h, model, {
                name: ShellRegions.notices,
                input: {},
                key: 'notices',
                core: {
                  'core:connection': () =>
                    connectionNotice(
                      h,
                      {
                        status: model.updateReady && model.status === 'connected' ? 'update' : model.status,
                        offlineShown: model.offlineShown,
                        nextAttempt: model.nextAttempt,
                        now: model.connectionNow,
                        reconnected: model.reconnected,
                        restarted: model.restarted,
                      },
                      { retry: ShellMessage.RetriedConnection(), later: ShellMessage.DismissedUpdate() },
                    ),
                  'core:webmcp': () => webmcpStrip(h, model, false),
                  // The notices region stretches its items across the page; the frame is fixed, so its seat takes no row.
                  // The frame draws the outline and the tag a person drags, moves with the arrow keys or folds away.
                  'core:follow': () =>
                    model.follow === null
                      ? null
                      : h.div.class(styles.seat).children(
                          FollowFrame(h, {
                            key: 'follow-frame',
                            props: { name: model.follow.name, color: model.follow.color, folded: model.follow.folded },
                            onEmit: event => (event._tag === 'Fold' ? ShellMessage.FoldedFollow() : ShellMessage.Unfollowed()),
                          }),
                        ),
                  'core:rail-undo': () =>
                    model.railUndo === null
                      ? null
                      : h.div.class(styles.seat).children(
                          RailUndo(h, {
                            key: 'rail-undo',
                            props: { title: model.railUndo.title, last: model.railUndo.last },
                            onEmit: () => ShellMessage.UndidRailHide(),
                          }),
                        ),
                },
              }),
              layoutView(h, model.panels, {
                wrap: toPanels,
                panelView: panel => panelView(h, model, panel),
                // Every plugin panel's page and width handle come from the shell (golden rule 16): the kind declares
                // `pageColumn`, `PanelPage` draws the column and the one handle, and `false` leaves the pane alone.
                panelFrame: (panel, kind, body) => PanelPage(h, { panel: panel.id, kindId: kind.id, kind, children: [body] }),
                // A restored layout draws before the plugins' UI registered their kinds: until it has, a panel is loading.
                registryReady: model.pluginsLoaded,
                knownKind: kind => model.knownKinds[kind],
                panelTitle: panel => ShellRead.panelTitle(model, panel),
                badge: panel => badgeOf(model, panel.kind),
                // A view whose plugin is gone leaves the rail; Organize rail lists it greyed with a Remove.
                unavailable: panel => RailOrganize.unavailable(model, registry, panel),
                folderIcons: RailFolderIcons.all,
                // A thread whose turn runs rings its tab's icon, from the run its panel already follows.
                busy: panel => panel.kind === shellKinds.thread && model.threads[panel.id]?.threadView.busy === true,
                // A turn parked on its own question runs nothing: the tab draws the waiting mark, not the busy ring.
                waiting: panel =>
                  panel.kind === shellKinds.thread && model.threads[panel.id]?.threadView.answerWait === true ? 'Needs your answer' : undefined,
                // The view's own actions, as its kind declares them, on its title row or in its sidebar's bar.
                panelActions: panel =>
                  PanelActions.of({ registry, panel, threadId: ShellRead.currentThreadId(model), run: command => ShellMessage.PressedCommand({ command }) }),
                // A thread tab's Edit title: the field in place of its title (`tab-menu.ts`).
                tabLabel: panel => (model.tabTitle?.panel === panel.id ? TabMenu.titleField(h, model.tabTitle) : null),
                // An invitation's guest may not start a thread nor read the side views: no `+` the server would refuse (M8, M9).
                newTab: !viewer.guest(),
                focusedThreadId: ShellRead.currentThreadId(model),
                // Everything moved into the sidebars or closed: the main area offers a new thread instead of a blank.
                emptyMain: () =>
                  region(h, model, {
                    name: ShellRegions.emptyMain,
                    input: {},
                    key: 'empty-main',
                    core: {
                      'core:new-thread': () =>
                        viewer.guest()
                          ? null
                          : ShellChrome.button(h, {
                              label: 'New thread',
                              icon: 'plus',
                              variant: 'secondary',
                              onClick: ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }),
                              id: 'main-new-thread',
                            }),
                    },
                  }),
                // DSH's sidebar head over the left rail and the thread list: hide or show it, back, forward, the places
                // walked, new, palette.
                dockTop: (side, state) =>
                  side === 'left'
                    ? ShellChrome.sidebarTop(h, {
                        collapsed: state.collapsed,
                        toggle: toPanels(LayoutMessage.ToggledDock({ side: 'left' })),
                        historyMenu: model.historyMenu,
                        menu: HistoryMenu.menu(h, model),
                      })
                    : null,
                // The left rail's foot: a hairline, then its slot's items (Install, the plugins' launchers, theme, Settings,
                // connection).
                // Connected, it waits for the plugins' launchers, so the foot (its hairline) draws once at its full height
                // instead of climbing as they arrive; before that the connection dot shows how the page stands.
                railFoot: side =>
                  side === 'left' && (model.pluginsLoaded || model.status !== 'connected')
                    ? h.div
                        .class(shellStyles.railFoot)
                        .attr('data-rail-foot', '')
                        .children(railFoot(h, model, { compact: true, pick: { except: Layouts.docksOf(model.panels.layout).left.lifted ?? [] } }))
                    : null,
                // The foot launchers a person dragged up: drawn at the end of the rail's top section, in their order.
                railTop: (side, lifted) =>
                  side === 'left' && lifted.length > 0 && (model.pluginsLoaded || model.status !== 'connected')
                    ? h.div
                        .class(shellStyles.railFoot)
                        .attr('data-rail-top', '')
                        .children(railFoot(h, model, { compact: true, pick: { only: lifted }, key: 'rail-top' }))
                    : null,
                // Under the rail's +: the projects, Discord's servers (Martin Ledoux, 2026-12-07), so tools above keep growing.
                railBelowAdd: side => (side === 'left' && model.pluginsLoaded ? railProjects(h, model, { compact: true }) : null),
                // A thread's header is the phone's one bar: the switcher folds to its end (the thread's header keeps the room).
                phoneFolds: panel => panel?.kind === shellKinds.thread,
                // That bar names the thread itself, so the folded switcher keeps More panels alone there (the tab's rows are
                // the thread ⋯'s). The new-thread page has no title to name it: its bar keeps the strip, and its own field.
                phoneStrip: panel => panel === undefined || TabMenu.threadIdOf(model, panel) === '',
                // A thread panel draws its own drawer button; every other panel gets it before the phone's switcher.
                phoneLead: panel =>
                  panel?.kind === shellKinds.thread
                    ? null
                    : region(h, model, {
                        name: ShellRegions.phoneLead,
                        input: {},
                        key: 'phone-lead',
                        core: {
                          'core:drawer-button': () =>
                            h.span.class(phoneTargets).children(ShellChrome.drawerButton(h, model, { id: 'open-sidebar', wrap: identity })),
                        },
                      }),
              }),
            ),
          // The overlays last, in the order they stack: Settings' frame first, the `?` sheet on top of them all.
          // DSH's status bar across the window's bottom: the plugins' status items. Its input names no thread: a switch would
          // mount every item again from nothing and the bar would blink (r21); an item follows `FocusedThread` instead.
          region(h, model, {
            name: ShellRegions.statusbar,
            input: {},
            key: 'statusbar-region',
            core: {
              // A folded WebMCP pairing is the bar's first icon; the layout's own items (the layout chip) always show, so
              // the bar does too.
              'core:status-row': () =>
                h.div
                  .class(shellStyles.statusRow)
                  // The bar's left end is where a status item's own popover opens from (the AI accounts' cards, as DSH's).
                  .attr('id', 'page-statusbar')
                  .attr('data-statusbar', '')
                  // A phone shows the bar while it carries the WebMCP chip (`shellStyles.statusRow`).
                  .attr('data-webmcp', webmcpShown(model, true) ? '' : undefined)
                  .children(
                    webmcpStrip(h, model, true),
                    followChip(h, model),
                    layoutView(h, model.panels, { wrap: toPanels, part: 'status' }),
                    // The plugins' items, each declared data a person drags into order or takes off the bar
                    // (`status-items.ts`); the menu at the end lists them all, the ones offered hidden included.
                    filled(shellSlots.statusbar) &&
                      region(h, model, {
                        name: shellSlots.statusbar,
                        input: {},
                        key: 'statusbar',
                        core: {},
                        drag: StatusItems.drag,
                        dragAxis: 'row',
                        onDrop: (item, onto) => ShellMessage.RanStatusMenu({ command: { id: pageCommandId('status.move'), input: { item, before: onto } } }),
                      }),
                    filled(shellSlots.statusbar) &&
                      h.button
                        .attr('type', 'button')
                        .attr('id', 'status-items-menu')
                        .attr('aria-label', 'Status bar items')
                        .attr('aria-haspopup', 'menu')
                        .attr('aria-expanded', String(model.statusMenu))
                        .attr('data-tip', 'Status bar items')
                        .class(shellStyles.statusMenuButton)
                        .on('click', ShellMessage.RanStatusMenu({ command: { id: pageCommandId('status.menu'), input: { open: !model.statusMenu } } }))
                        .children(h.span.class(iconMasks.settings).attr('aria-hidden', 'true')),
                    filled(shellSlots.statusbar) &&
                      StatusItems.menu(
                        h,
                        model,
                        registry
                          .slotItems(shellSlots.statusbar)
                          .map(item => ({ id: item.id, title: item.title ?? item.id, hiddenByDefault: item.hiddenByDefault })),
                      ),
                  ),
            },
          }),
          region(h, model, {
            name: ShellRegions.overlays,
            input: {},
            key: 'overlays',
            core: {
              // DSH's tooltips for icon-only controls: one bubble for the page (`tips.ts`).
              'core:tips': () => TipsHostChild(h, { key: 'tips' }),
              // Settings' dialog frame draws with its first open, then stays mounted so its focus trap gives the focus back
              // to the control that opened it when it closes (the sections arrive as the frame's slot).
              'core:settings': () =>
                model.settingsShown
                  ? SettingsDialogChild(h, {
                      key: 'settings-dialog',
                      props: { id: model.settings.id, open: model.settings.isOpen, expanded: model.settingsExpanded },
                      slots: { sections: settingsSections(h, model, '') },
                      onEmit: event => {
                        return Match.valueTags(event, {
                          RequestedOpen: () => ShellMessage.GotSettingsMessage({ message: SettingsDialogMessage.RequestedOpen() }),
                          RequestedClose: () => ShellMessage.GotSettingsMessage({ message: SettingsDialogMessage.RequestedClose() }),
                          ToggledSize: () => ShellMessage.ToggledSettingsSize(),
                          OpenedTab: () => ShellMessage.OpenedSettingsTab(),
                        })
                      },
                    })
                  : null,
              'core:palette': () =>
                paletteFrame(h, {
                  palette: model.palette,
                  context,
                  phone: model.panels.phone,
                  onClose: ShellMessage.ClosedPalette(),
                  onRan: command => ShellMessage.PaletteCommandRan({ command }),
                  onPreview: event => ShellMessage.PalettePreviewed({ command: event.command, ends: event._tag === 'Unpreviewed' }),
                  pluginActions: filled(shellSlots.palette) ? slot(h, model, { name: shellSlots.palette, input: context, key: 'palette' }) : null,
                }),
              'core:shortcuts': () => shortcuts(h, model),
              // A tab's own menu, against its tab (`tab-menu.ts`): open while the layout's menu is `tab:<panel>`.
              'core:tab-menu': () => TabMenu.view(h, model, { chips: (panel, threadId) => headerChips(h, model, { panel, threadId }) }),
              // The page dialog draws with its first question and stays mounted, so a settled one closes with its words
              // and hands the focus back to what opened it.
              'core:dialog': () => {
                const drawn = model.dialogDrawn
                if (drawn === null) return null
                const open = model.dialog
                return PageDialogChild(h, {
                  key: 'page-dialog',
                  props: {
                    open: open !== null,
                    title: drawn.request.title,
                    body: drawn.request.body ?? '',
                    cancelLabel: drawn.request.cancelLabel ?? 'Cancel',
                    choices: drawn.request.choices,
                  },
                  onEmit: event => (open === null ? undefined : ShellMessage.AnsweredDialog({ id: open.id, choice: event.choice, by: 'human' })),
                })
              },
            },
          }),
        )
    )
  }

  return { view, title }
}
