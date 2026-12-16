import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { WorkspaceBase, workspacesBase, workspacesCreate, workspacesRemove, workspacesRepairBase, workspacesStatus } from '../contracts.ts'

/**
 * One notice at the top of a thread for the two states that would otherwise surface as raw VCS errors: the thread's own
 * workspace folder is gone (owner 2026-12-14), or the repository's local `main` is conflicted, ahead of origin or
 * diverged from it after the thread started from the remote-tracking tip (owner 2026-12-16). Each fix is one press;
 * keeping the local main hides the notice for this visit.
 */

export const Message = UiSchema.TaggedEnum({
  Checked: { missing: Schema.NullOr(Schema.String), base: Schema.optionalKey(WorkspaceBase) },
  PressedRecreate: {},
  PressedProject: {},
  PressedFixBase: { project: Schema.String },
  PressedKeepBase: {},
  Fixed: {},
  BaseFixed: {},
  Failed: { message: Schema.String },
})

/** The missing folder, or `null`: a thread with a working folder, or none of its own, draws nothing. */
export class Check extends Command.Service<Check>()('missing-workspace/Check', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(Message.Checked({ missing: null }))
          : Effect.gen(function* () {
              const missing = yield* client.invoke(workspacesStatus, { thread: threadId }).pipe(
                Effect.as<string | null>(null),
                Effect.catchTag('WorkspaceMissingDirectory', error => Effect.succeed(error.path)),
                Effect.orElseSucceed(() => null),
              )
              const base = yield* client
                .invoke(workspacesBase, { thread: threadId })
                .pipe(Effect.catch(() => Effect.succeed<WorkspaceBase | undefined>(undefined)))

              return base === undefined ? Message.Checked({ missing }) : Message.Checked({ missing, base })
            })
    }),
  )
}

/** Forgets the gone workspace, then (`recreate`) starts a new one from the thread's project at its base. */
export class Repair extends Command.Service<Repair>()('missing-workspace/Repair', { args: { recreate: Schema.Boolean }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return ({ recreate }) =>
        client.invoke(workspacesRemove, { thread: threadId, confirm: true, force: true }).pipe(
          Effect.andThen(recreate ? client.invoke(workspacesCreate, { thread: threadId }) : Effect.void),
          Effect.as(Message.Fixed()),
          Effect.catch(error => Effect.succeed(Message.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Points the repository's local base bookmark at its origin tip, backing up local-only commits first. */
export class FixBase extends Command.Service<FixBase>()('missing-workspace/FixBase', { args: { project: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return ({ project }) =>
        client.invoke(workspacesRepairBase, { thread: threadId, project }).pipe(
          Effect.as(Message.BaseFixed()),
          Effect.catch(error => Effect.succeed(Message.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const Model = Schema.Struct({
  missing: Schema.NullOr(Schema.String),
  base: Schema.NullOr(WorkspaceBase),
  keptBase: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
})

const styles = {
  notice: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 2,
    marginBlock: 2,
    paddingInline: 3,
    paddingBlock: 2,
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'sm',
  }),
  text: css.class({ flex: '1 1 18rem', minWidth: 0, overflowWrap: 'anywhere' }),
  error: css.class({ flexBasis: '100%', color: 'danger' }),
}

const Def = Html.component({ name: 'MissingWorkspace', model: Model, message: Message, events: IslandEvents })

const baseText = (base: WorkspaceBase): string => {
  const from =
    base.remote === null ? '' : base.startedFrom === base.remote ? ` This thread started from ${base.remote}.` : ` New threads start from ${base.remote}.`
  if (base.state === 'conflicted') return `Local ${base.base} points at more than one revision.${from}`
  if (base.state === 'ahead') return `Local ${base.base} has ${base.ahead} unpushed ${base.ahead === 1 ? 'commit' : 'commits'}.${from}`
  return `Local ${base.base} and ${base.remote ?? 'origin'} have diverged.${from}`
}

const baseFixLabel = (base: WorkspaceBase): string => {
  if (base.remote === null) return `Back up and repair ${base.base}`
  if (base.remote.startsWith('trunk')) return `Back up and reset ${base.base} to trunk`
  return `Back up and reset ${base.base} to origin`
}

export const MissingWorkspaceNoDeps = Def.make({
  init: $ => $.set({ missing: null, base: null, keptBase: false, busy: false, error: '' }).run(Check.make()),
  update: {
    Checked: ($, { missing, base }) => $.evolve({ missing, base: base ?? null, keptBase: false, busy: false }),
    PressedRecreate: $ => $.evolve({ busy: true, error: '' }).run(Repair.make({ recreate: true })),
    PressedProject: $ => $.evolve({ busy: true, error: '' }).run(Repair.make({ recreate: false })),
    PressedFixBase: ($, { project }) => $.evolve({ busy: true, error: '' }).run(FixBase.make({ project })),
    PressedKeepBase: $ => $.evolve({ keptBase: true }),
    Fixed: $ => $.evolve({ missing: null, busy: false }).run(Check.make()),
    BaseFixed: $ => $.evolve({ busy: false, error: '' }).run(Check.make()),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    if (model.missing !== null)
      return h.div
        .class(styles.notice)
        .attr('role', 'alert')
        .attr('data-missing-workspace', 'shown')
        .children(
          h.span
            .class(styles.text)
            .children(`This thread's workspace folder is gone (${model.missing}): its files, changes and history are out of reach until it has one.`),
          h.button
            .attr('type', 'button')
            .attr('data-missing-workspace', 'recreate')
            .attr('disabled', model.busy ? '' : undefined)
            .attr('aria-busy', model.busy ? 'true' : 'false')
            .class(buttonClasses.primarySm)
            .on('click', Message.PressedRecreate())
            .children('Recreate workspace'),
          h.button
            .attr('type', 'button')
            .attr('data-missing-workspace', 'project')
            .attr('disabled', model.busy ? '' : undefined)
            .class(buttonClasses.ghostSm)
            .on('click', Message.PressedProject())
            .children('Use the project folder'),
          model.error !== '' && h.span.class(styles.error).attr('data-missing-workspace', 'error').children(model.error),
        )
    if (model.base === null || model.base.state === 'clean' || model.keptBase) return h.span.attr('data-missing-workspace', 'none').attr('hidden', '')
    return h.div
      .class(styles.notice)
      .attr('role', 'status')
      .attr('data-base-notice', 'shown')
      .children(
        h.span.class(styles.text).children(baseText(model.base)),
        h.button
          .attr('type', 'button')
          .attr('data-base-notice', 'fix')
          .attr('disabled', model.busy ? '' : undefined)
          .attr('aria-busy', model.busy ? 'true' : 'false')
          .class(buttonClasses.primarySm)
          .on('click', Message.PressedFixBase({ project: model.base.project }))
          .children(baseFixLabel(model.base)),
        h.button
          .attr('type', 'button')
          .attr('data-base-notice', 'keep')
          .attr('disabled', model.busy ? '' : undefined)
          .class(buttonClasses.ghostSm)
          .on('click', Message.PressedKeepBase())
          .children('Keep local main'),
        model.error !== '' && h.span.class(styles.error).attr('data-base-notice', 'error').children(model.error),
      )
  },
})

export const MissingWorkspace = MissingWorkspaceNoDeps.pipe(Component.provide([Check.layer, Repair.layer, FixBase.layer], { local: true }))

export default { component: MissingWorkspace, events: IslandEvents } satisfies IslandModule
