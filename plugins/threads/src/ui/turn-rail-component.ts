import { Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { MenuTrigger } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { TurnScope, turnScopeLabels } from './turn-scope.ts'
import { Effect, Schema, Stream } from 'effect'
import { classes } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { watchInView } from '@notrecode/web-plugin/in-view'

/**
 * DSH's minimap as an Effect UI component (owner round 3, r3-img14), loaded with the first thread that has two turns: a
 * pill of marks, one per turn (a message a person sent and what answered it), the turn in view longer and darker while
 * the transcript scrolls; a turn that changed files is darker than one that only talked. Above it the split filter
 * toggles User messages and opens other scopes, and ↑ ↓ step across the selected scope. A mark's card (hover or focus)
 * names what the turn did, the person's words and the start of the answer, with what plugins put beside the kind
 * (`timeline.rail.meta`, `{ threadId, at }`: the turn's time); a press reports the message's element id, and the thread
 * panel scrolls to it.
 */

const Turn = Schema.Struct({
  elementId: Schema.String,
  /** The person's words, as the card's title. */
  title: Schema.String,
  /** The start of the answer, as the card's preview; `''` while none came. */
  preview: Schema.String,
  /** What the turn did, in DSH's words: \"Edited files\", \"Ran commands\", \"Used tools\", \"Answered\". */
  kind: Schema.String,
  /** It edited files: the filter keeps it, and its mark is darker. */
  changed: Schema.Boolean,
  question: Schema.Boolean,
  failed: Schema.Boolean,
  /** When the person sent it (ms since the epoch). */
  at: Schema.Number,
})

const TurnRailProps = Schema.Struct({ threadId: Schema.String, panel: Schema.String, turnScope: TurnScope, turns: Schema.Array(Turn) })

const matches = (turn: typeof Turn.Type, scope: TurnScope) => {
  switch (scope) {
    case 'all':
    case 'users':
      return true
    case 'questions':
      return turn.question
    case 'errors':
      return turn.failed
    case 'edits':
      return turn.changed
  }
}

const TurnRailMessage = UiSchema.TaggedEnum({
  Pressed: { elementId: Schema.String },
  Scrolled: { current: Schema.String },
  ScopePicked: { scope: TurnScope },
  MenuToggled: {},
  MenuClosed: {},
  Stepped: { delta: Schema.Number },
  /** Plugin UI arrived: the cards read their slot again. */
  RegistryChanged: { version: Schema.Number },
})

const TurnRailEvents = UiSchema.TaggedEnum({ Pressed: { elementId: Schema.String }, ScopePicked: { scope: TurnScope } })

/**
 * The turn in view: the last person's message whose top has passed the upper third of the transcript. Read on scroll,
 * once per frame, from the scroll box the rail sits beside; the ids are the rail's own marks.
 */
export const WatchTurns = Mount.makeStream('WatchTurns', { args: {} }, (rail: HTMLElement) =>
  watchInView(rail, {
    scroller: () => rail.closest('[data-thread-panel]')?.querySelector<HTMLElement>('[id^="thread-scroll"]') ?? null,
    marks: '[data-turn-mark]',
    targetOf: m => document.getElementById(m.dataset['turnMark'] ?? ''),
    idOf: m => m.dataset['turnMark'] ?? '',
    line: s => s.getBoundingClientRect().top + s.clientHeight / 3,
  }),
)

const styles = {
  rail: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.5,
    height: '100%',
    '@container (inline-size < 768px)': { flexDirection: 'row', justifyContent: 'end', paddingInline: 1 },
    // A phone's turn navigation is two floating arrows at the conversation's right, not a row: no filter, no scope menu.
    phoneLayout: {
      flexDirection: 'column',
      gap: 0.75,
      padding: 0,
      '& > :first-child': { display: 'none' },
      '& > button': {
        width: '40px',
        height: '40px',
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: 'border',
        borderRadius: 'round',
        backgroundColor: 'bg-sidebar',
      },
    },
  }),
  filters: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    phone: { gap: 0, borderRadius: 'md', backgroundColor: 'bg-muted' },
  }),
  step: css.class({ '@container (inline-size < 768px)': { display: 'none' } }),
  menuItem: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
    minHeight: '32px',
    paddingInline: 1,
    borderRadius: 'sm',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[aria-disabled="true"]': { color: 'fg-muted', cursor: 'default' },
    phone: { minHeight: '44px' },
  }),
  menuPopup: css.class({
    minWidth: '168px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    fontSize: 'sm',
    outline: 'none',
  }),
  menuPositioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  phoneLabel: css.class({ display: 'none', phone: { display: 'inline' } }),
  scopeControl: css.class({
    phone: { width: 'auto', display: 'flex', justifyContent: 'center', gap: 0.5, paddingInline: 1, whiteSpace: 'nowrap', fontSize: 'sm' },
  }),
  count: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  check: css.class({ display: 'inline-block', width: '16px' }),
  // A quiet 24 px control above and below the pill: the filter, ↑ and ↓.
  control: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:is([aria-pressed="true"], [data-active])': { color: 'accent-ink', backgroundColor: 'accent-subtle' },
    '&:disabled': { opacity: 0.4, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { width: '44px', height: '44px' },
  }),
  up: css.class({ transform: 'rotate(180deg)' }),
  // DSH's pill: the marks on a rounded track, scrolling inside it when a long thread has more than fit.
  track: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.25,
    minHeight: 0,
    maxHeight: '100%',
    overflowY: 'auto',
    scrollbarWidth: 'none',
    paddingBlock: 1,
    paddingInline: 0.5,
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
  }),
  mark: css.class({
    position: 'relative',
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '10px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    '&::after': { content: '""', width: '12px', height: '3px', borderRadius: 'full', backgroundColor: 'border-strong' },
    '&[data-changed]::after': { backgroundColor: 'fg-subtle' },
    '&[data-current]::after': { width: '18px', backgroundColor: 'fg' },
    // A pointer thickens the drawn tick and tints it; a finger must not, so it rides `hoverable`: `_hover` would compose
    // `&::after` into `::after:is(:hover, [data-hover])`, a pseudo-element that can never be hovered.
    hoverable: { '&:hover::after': { width: '18px', backgroundColor: 'fg-muted' } },
    _hover: { '& > [data-part="turn-card"]': { visibility: 'visible', opacity: 1, transform: 'translate(0, -50%)' } },
    '&:focus-visible > [data-part="turn-card"]': { visibility: 'visible', opacity: 1, transform: 'translate(0, -50%)' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  // A mark's card, to the rail's left: the kind, the title in bold and two lines of the answer.
  card: css.class({
    position: 'fixed',
    zIndex: 30,
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    width: '300px',
    marginRight: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    textAlign: 'left',
    pointerEvents: 'none',
    visibility: 'hidden',
    opacity: 0,
    transform: 'translate(4px, -50%)',
    transitionProperty: 'opacity, transform, visibility',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
  }),
  cardHead: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, color: 'fg-muted', fontSize: 'sm' }),
  cardTitle: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'semibold', fontSize: 'md' }),
  // Two lines of the answer, as DSH's card shows.
  cardPreview: css.class({ maxHeight: '2lh', overflow: 'hidden', color: 'fg-muted', fontSize: 'sm' }),
}

/** The card sits left of its mark at the mark's height: placed on hover or focus, since the card is fixed. */
export const PlaceCard = Mount.makeStream('PlaceTurnCard', { args: {} }, (rail: HTMLElement) =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const place = (event: Event) => {
          const mark = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-turn-mark]') : null
          const card = mark?.querySelector<HTMLElement>('[data-part="turn-card"]')
          if (mark === null || mark === undefined || card === null || card === undefined) return
          const box = mark.getBoundingClientRect()
          card.style.top = `${box.top + box.height / 2}px`
          const edge = rail.closest('[data-part="turn-rail"]')?.getBoundingClientRect().left ?? box.left
          card.style.right = `${globalThis.innerWidth - edge}px`
        }
        rail.addEventListener('pointerover', place)
        rail.addEventListener('focusin', place)
        return () => {
          rail.removeEventListener('pointerover', place)
          rail.removeEventListener('focusin', place)
        }
      }),
      remove => Effect.sync(remove),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)

const TurnRailDef = Html.component({
  name: 'TurnRail',
  props: TurnRailProps,
  model: Schema.Struct({ current: Schema.String, menu: Schema.Boolean, registry: Schema.Number }),
  message: TurnRailMessage,
  events: TurnRailEvents,
})

export const TurnRail = TurnRailDef.make({
  init: $ => $.set({ current: '', menu: false, registry: 0 }),
  subscriptions: () => [Subscription.make('registry', registryVersions.pipe(Stream.map(version => TurnRailMessage.RegistryChanged({ version }))))],
  update: {
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
    Pressed: ($, { elementId }) => $.emit(TurnRailEvents.Pressed({ elementId })),
    Scrolled: ($, { current }) => $.evolve({ current }),
    ScopePicked: ($, { scope }) => $.evolve({ menu: false }).emit(TurnRailEvents.ScopePicked({ scope })),
    MenuToggled: $ => $.evolve({ menu: !$.model.menu }),
    MenuClosed: $ => $.evolve({ menu: false }),
    Stepped: ($, { delta }) => {
      const shown = $.props.turns.filter(turn => matches(turn, $.props.turnScope))
      const at = shown.findIndex(turn => turn.elementId === $.model.current)
      // From the turn in view; with none (or one the filter hides), ↑ goes to the last and ↓ to the first.
      const next = at === -1 ? (delta < 0 ? shown.at(-1) : shown[0]) : shown[at + delta]
      return next === undefined ? $ : $.emit(TurnRailEvents.Pressed({ elementId: next.elementId }))
    },
  },
  view: (h, model) => {
    const scope = h.props.turnScope
    const shown = h.props.turns.filter(turn => matches(turn, scope))
    const menuId = `turn-scopes-${h.props.panel}`
    const triggerId = `turn-scopes-trigger-${h.props.panel}`
    const choices = TurnScope.literals.map(value => {
      const count = h.props.turns.filter(turn => matches(turn, value)).length
      return { value, label: turnScopeLabels[value], count, disabled: value !== scope && count === 0 }
    })
    return h.nav
      .class(styles.rail)
      .attr('aria-label', 'Turns')
      .attr('data-part', 'turn-rail')
      .onMount(WatchTurns({}).pipe(Mount.map(current => TurnRailMessage.Scrolled({ current }))))
      .children(
        h.div.class(styles.filters).children(
          MenuTrigger(h, {
            element: h.button
              .attr('id', triggerId)
              .attr('type', 'button')
              .class(classes(styles.control, styles.scopeControl))
              .attr('data-part', 'turn-scopes')
              .attr('data-final-focus', menuId)
              .attr('aria-label', `Turn scopes: ${turnScopeLabels[scope]}`)
              .attr('data-tip', `Turn scopes: ${turnScopeLabels[scope]}`)
              .attr('data-active', scope !== 'all' ? '' : undefined),
            props: { open: model.menu, popupId: menuId },
            onPress: TurnRailMessage.MenuToggled(),
          }).children(
            h.span.class(iconMasks.filter).attr('aria-hidden', 'true'),
            h.span.class(styles.phoneLabel).children(turnScopeLabels[scope]),
            h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
          ),
        ),
        Menu(h, {
          key: 'turn-scopes',
          props: { open: model.menu, id: menuId, triggerId, side: 'bottom', align: 'end', items: choices },
          onEmit: {
            Picked: ({ value }) => {
              const picked = choices.find(choice => choice.value === value)
              return picked === undefined ? undefined : TurnRailMessage.ScopePicked({ scope: picked.value })
            },
            RequestedClose: ({ reason }) => (reason === 'item-press' ? undefined : TurnRailMessage.MenuClosed()),
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => undefined,
          },
          view: menu =>
            menu.positioner(h.div.class(styles.menuPositioner)).children(
              menu
                .popup(h.div.class(styles.menuPopup))
                .attr('aria-label', 'Turn filters')
                .children(
                  ...choices.map(choice =>
                    menu
                      .item({ element: h.div, value: choice.value })
                      .class(styles.menuItem)
                      .attr('data-turn-scope', choice.value)
                      .attr('role', 'menuitemradio')
                      .attr('aria-checked', String(scope === choice.value))
                      .children(
                        h.span.children(
                          h.span
                            .class(styles.check)
                            .attr('aria-hidden', 'true')
                            .children(scope === choice.value ? '✓' : ''),
                          choice.label,
                        ),
                        h.span.class(styles.count).children(String(choice.count)),
                      ),
                  ),
                ),
            ),
        }),
        h.button
          .attr('type', 'button')
          .class(styles.control)
          .disabled(shown.length === 0)
          .attr('data-part', 'turn-previous')
          .attr('aria-label', 'Previous turn')
          .attr('data-tip', 'Previous turn')
          .on('click', TurnRailMessage.Stepped({ delta: -1 }))
          .children(h.span.class(classes(iconMasks.chevronDown, styles.up)).attr('aria-hidden', 'true')),
        h.div
          .class(classes(styles.track, styles.step))
          .style(shown.length === 0 ? { display: 'none' } : {})
          .attr('inert', model.menu ? '' : undefined)
          .onMount(PlaceCard({}).pipe(Mount.map(() => Component.noop)))
          .children(
            ...shown.map(turn =>
              h.button
                .key(turn.elementId)
                .attr('type', 'button')
                .class(styles.mark)
                .attr('data-turn-mark', turn.elementId)
                .attr('data-current', turn.elementId === model.current ? '' : undefined)
                .attr('data-changed', turn.changed ? '' : undefined)
                .attr('aria-label', scope === 'users' ? turn.title : `${turn.kind}: ${turn.title}`)
                .attr('aria-description', turn.at > 0 ? TextKit.fullDate({ at: turn.at }) : undefined)
                .attr('aria-current', turn.elementId === model.current ? 'true' : undefined)
                .on('click', TurnRailMessage.Pressed({ elementId: turn.elementId }))
                .children(
                  h.span
                    .class(styles.card)
                    .attr('data-part', 'turn-card')
                    .attr('aria-hidden', 'true')
                    .children(
                      h.span.class(styles.cardHead).children(
                        h.span.children(scope === 'users' ? 'User message' : turn.kind),
                        ...slotItems(h, {
                          slot: 'timeline.rail.meta',
                          params: { threadId: h.props.threadId, at: String(turn.at) },
                          key: `rail-meta:${turn.elementId}`,
                          inline: true,
                        }),
                      ),
                      h.span.class(styles.cardTitle).children(turn.title),
                      ...(scope === 'users' || turn.preview === '' ? [] : [h.span.class(styles.cardPreview).children(turn.preview)]),
                    ),
                ),
            ),
          ),
        h.button
          .attr('type', 'button')
          .class(styles.control)
          .disabled(shown.length === 0)
          .attr('data-part', 'turn-next')
          .attr('aria-label', 'Next turn')
          .attr('data-tip', 'Next turn')
          .on('click', TurnRailMessage.Stepped({ delta: 1 }))
          .children(h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true')),
      )
  },
})
