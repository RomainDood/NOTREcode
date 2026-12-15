import type { Html } from '@effect/ui/html'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { textShimmer } from '@notrecode/web-plugin/stack-card'
import { toastClasses } from '../ui/toast-classes.ts'

/**
 * One small card in the window's bottom corner while the page is not connected or runs an older build than its server
 * (owner 2026-12-11: the full-width bar pushed the whole layout down and back up). VS Code's and Linear's notices,
 * adopted: the page's toast surface (`toast-classes.ts`), floating over the content so nothing moves; a glyph, one word
 * for the state, the countdown and one action. A drop shows only after two seconds (Discord), so a blip draws nothing,
 * and "Back online" follows only a drop the card showed. The update card waits for the person: Reload, or Later.
 *
 * It draws from the shell's Model only and lives in the entry chunk: a card fetched lazily could not load while the
 * server that serves the chunk is down.
 */

const noticeStyles = {
  card: css.class({
    gap: 1,
    // Above the status bar, which it would otherwise cover.
    bottom: '36px',
    minHeight: '40px',
    paddingBlock: 0.5,
    paddingRight: 0.5,
    '&[data-status="connected"]': { color: 'fg-muted', animation: 'fade 600ms ease-out 1.6s reverse forwards' },
    phone: { minHeight: '44px', right: '8px' },
  }),
  glyph: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-muted' }),
  closedGlyph: css.class({ display: 'inline-flex', flex: 'none', color: 'danger-ink' }),
  connectedGlyph: css.class({ display: 'inline-flex', flex: 'none', color: 'success-ink' }),
  word: css.class({ flex: 'none', fontWeight: 'medium' }),
  detail: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, marginLeft: 1 }),
}

/** What the card draws from: the shell's connection state and the clock its countdown reads. */
export interface ConnectionState {
  readonly status: string
  /** The drop outlasted its grace: before that, the card draws nothing. */
  readonly offlineShown: boolean
  readonly nextAttempt: { readonly attempt: number; readonly at: number } | null
  readonly now: number
  readonly reconnected: boolean
  /** The connection dropped and came back since the page booted: a build it then cannot swap in place came from a restarted server. */
  readonly restarted: boolean
}

/** "retrying in 4s", or "retrying…" while the attempt dials or before the clock ticked. */
const retryWords = (state: ConnectionState) => {
  if (state.nextAttempt === null || state.now === 0) return 'Retrying…'
  const seconds = Math.max(0, Math.ceil((state.nextAttempt.at - state.now) / 1000))
  return seconds === 0 ? 'Retrying…' : `Retrying in ${seconds}s`
}

/** The card's actions: what the person does about the state, and the update's Later. */
export interface ConnectionActions<M> {
  readonly retry: M
  readonly later: M
}

/** The card for the connection's state, or nothing while it is up and settled, or while a drop is still a blip. */
export const connectionNotice = <M>(h: Html.H<M>, state: ConnectionState, actions: ConnectionActions<M>) => {
  const card = (status: string) =>
    h.div.attr('id', 'connection-notice').attr('data-status', status).attr('role', 'status').class(classes(toastClasses.toast, noticeStyles.card))
  const retryButton = (label: string, variant: string) =>
    h.button.attr('type', 'button').attr('data-connection-retry', '').class(classes(variant, phoneTargets)).on('click', actions.retry).children(label)
  if (state.status === 'connected')
    return state.reconnected
      ? card('connected').children(
          h.span.class(noticeStyles.connectedGlyph).attr('aria-hidden', 'true').children(h.span.class(iconMasks.check)),
          h.span.class(noticeStyles.word).children('Back online'),
        )
      : null
  // A newer build whose shell this page cannot swap in place (`build-skew.ts`): one word and the reload, the way Linear
  // and Slack offer their update. After a reconnect the page knows the process behind the socket changed, so the card says
  // a new server took over with a build this page cannot run on, and its watches wait for the reload (`kernel-client.ts`).
  if (state.status === 'update')
    return card('update').children(
      h.span.class(noticeStyles.glyph).attr('aria-hidden', 'true').children(h.span.class(iconMasks.refresh)),
      h.span.class(noticeStyles.word).children(state.restarted ? 'Server updated' : 'Update ready'),
      h.span
        .class(noticeStyles.actions)
        .children(
          retryButton(state.restarted ? 'Reload to continue' : 'Reload to update', buttonClasses.secondarySm),
          h.button
            .attr('type', 'button')
            .attr('data-connection-later', '')
            .attr('aria-label', 'Later')
            .attr('data-tip', 'Later')
            .class(classes(buttonClasses.iconSm, phoneTargets))
            .on('click', actions.later)
            .children(h.span.attr('aria-hidden', 'true').class(iconMasks.close)),
        ),
    )
  if (state.status === 'closed')
    return card('closed').children(
      h.span.class(noticeStyles.closedGlyph).attr('aria-hidden', 'true').children(h.span.class(iconMasks.close)),
      h.span.class(noticeStyles.word).children('Disconnected'),
      h.span.class(noticeStyles.detail).children('Draft kept'),
      h.span.class(noticeStyles.actions).children(retryButton('Reload', buttonClasses.secondarySm)),
    )
  if (!state.offlineShown) return null
  return card(state.status).children(
    h.span.class(noticeStyles.word).children(
      h.span
        .class(textShimmer)
        .attr('data-shimmer', '')
        .children(state.status === 'connecting' ? 'Connecting…' : 'Reconnecting…'),
    ),
    h.span.class(noticeStyles.detail).attr('data-connection-countdown', '').children(retryWords(state)),
    h.span.class(noticeStyles.actions).children(retryButton('Retry now', buttonClasses.ghostSm)),
  )
}
