import { agentInterrupt } from '@notrecode/agent-loop/contracts'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { renderedFromFormatter, renderOutput } from '@notrecode/runtime-contracts/render'
import { RenderFormatterOutput } from '@notrecode/runtime-contracts/render-formatter-output'
import { PageCommandRuns } from '@notrecode/runtime-contracts/ui'
import { copyText } from '@notrecode/web-plugin/clipboard'
import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Match, Option, Record, Schema } from 'effect'
import { runsApprove, runsReject } from '@notrecode/runs/contracts'
import { Intent } from '@notrecode/web-plugin/client'
import type { PaletteAction } from './palette.ts'
import { describeError } from '../errors.ts'
import { SettingsGroups } from '../settings-groups.ts'
import { type PickOption, ToolCatalog } from './palette-tool-catalog.ts'
import type { PaletteTool, ToolForm, ToolResult } from './palette-tools.ts'
import { type Shape, SettingShape } from '@notrecode/web-plugin/settings-form/shape'

/**
 * The generated actions' form and result code, fetched with the palette's first `tools.list` (`palette-tools.ts`):
 * the field derivation and the render specs stay out of the first load.
 */

type CompletionSource = NonNullable<PaletteTool['complete']>[string]

/** One field of a generated form, as a person reads it. */
export interface FormField {
  readonly name: string
  /** The annotation's title, else the key in words; an id picked from a list is named for what it picks (`Thread`). */
  readonly label: string
  /** The description without the sentence that names the default, which is the placeholder instead. */
  readonly description: string
  readonly placeholder: string
  readonly shape: Shape
  readonly required: boolean
  /** The list whose rows the field is picked from. */
  readonly picker: CompletionSource | undefined
}

/** `Defaults to the calling thread.` / `Default 20.`: the value a field takes when left empty, said in its description. */
const defaultSentence = /(?:^|(?<=[.!?])\s+)Defaults?(?:\s+(?:to|is))?:?\s+([^.]+?)\.(?=\s|$)/u

const placeholderOf = (description: string) => {
  const found = defaultSentence.exec(description)
  if (found === null) return { description, placeholder: '' }
  return {
    description: description.replace(found[0], '').trim(),
    placeholder: (found[1] ?? '').replaceAll('`', '').trim(),
  }
}

const inputShape = (tool: PaletteTool): Extract<Shape, { readonly kind: 'object' }> => {
  const shape = SettingShape.of(tool.inputSchema)
  return shape.kind === 'object' ? shape : { kind: 'object', fields: [] }
}

/** The destructive opt-in: a lone `true` with no default, which the confirmation checkbox sets, never a field. */
const isConfirm = (shape: Shape) => shape.kind === 'enum' && shape.options.length === 1 && shape.options[0] === true

const confirmKey = (tool: PaletteTool) => inputShape(tool).fields.find(field => field.required && isConfirm(field.shape))?.name

const isDestructive = (tool: PaletteTool) => tool.destructive || confirmKey(tool) !== undefined

/** Raycast's arguments and VS Code's quick input ask this many fields one at a time; more is one form. */
const stepLimit = 3

/** The fields a tool's form asks, in the schema's order, and whether it asks them one at a time. */
const formOf = (tool: PaletteTool) => {
  const fields = inputShape(tool)
    .fields.filter(field => !(field.required && isConfirm(field.shape)))
    .map((field): FormField => {
      const picker = ToolCatalog.pickerOf(tool, field.name)
      const named = field.title === '' ? SettingsGroups.labelOf(field.name) : field.title
      const said = placeholderOf(field.description)
      return {
        name: field.name,
        label: picker === undefined ? named : named.replace(/\s+id$/iu, ''),
        description: said.description,
        placeholder: said.placeholder,
        shape: field.shape,
        required: field.required,
        picker,
      }
    })
  return { fields, stepped: fields.length > 0 && fields.length <= stepLimit }
}

const RowRecord = Schema.Record(Schema.String, Schema.Json)
const asRecord = (value: Schema.Json | undefined) => Option.getOrUndefined(Schema.decodeUnknownOption(RowRecord)(value))
const Text = Schema.NonEmptyString
const textOf = (value: Schema.Json | undefined) => Option.getOrUndefined(Schema.decodeUnknownOption(Text)(value))

/**
 * The rows a picker offers from its list's answer: the rows at `rows` (a dotted path), else the answer's first list; each
 * row's `value` field (else `id`, else `name`) to send and its `label` field (else title, name or the value) to read.
 */
const pickOptions = (source: CompletionSource, output: Schema.Json): ReadonlyArray<PickOption> => {
  const at = (source.rows ?? '')
    .split('.')
    .filter(segment => segment !== '')
    .reduce<Schema.Json | undefined>((value, segment) => asRecord(value)?.[segment], output)
  const rows = Array.isArray(at) ? at : (Object.values(asRecord(at) ?? {}).find(Array.isArray) ?? [])
  return rows.flatMap(row => {
    const record = asRecord(row)
    if (record === undefined) return []
    const value = textOf(record[source.value ?? 'id']) ?? textOf(record['name'])
    if (value === undefined) return []
    const label = textOf(source.label === undefined ? undefined : record[source.label]) ?? textOf(record['title']) ?? textOf(record['name']) ?? value
    return [{ value, label }]
  })
}

/** A picker's rows, read from its list operation as any client reads it; a list that fails offers none (a text field instead). */
const readPicks = (client: TransportClient, source: CompletionSource) =>
  client.invokeById(source.list, {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.map(output => pickOptions(source, output)),
    Effect.orElseSucceed((): ReadonlyArray<PickOption> => []),
  )

const kindWord = (shape: Shape) => (shape.kind === 'json' ? 'is not JSON' : `needs a${shape.kind === 'enum' ? ' choice' : ` ${shape.kind}`}`)

/** The value a form stands for so far: each typed text read by its field's shape, or why one cannot be read. */
const valueOf = (tool: PaletteTool, form: ToolForm): { readonly value: Schema.Json } | { readonly error: string } => {
  const shape = inputShape(tool)
  const labels = new Map(formOf(tool).fields.map(field => [field.name, field.label]))
  let value: Schema.Json = form.value
  for (const [key, text] of Object.entries(form.drafts)) {
    const path = key.split('/')
    // A word typed after a list's tokens and not yet added with Enter still counts.
    if (path.at(-1) === '$new') {
      const list = path.slice(0, -1)
      if (text.trim() !== '') value = SettingShape.setIn(value, list, [...SettingShape.listEntries(SettingShape.getIn(value, list)), text.trim()])
      continue
    }
    if (text.trim() === '') {
      value = SettingShape.omitIn(value, path)
      continue
    }
    const field = SettingShape.at(shape, path, value)
    const read = field === undefined ? Option.some<Schema.Json>(text) : SettingShape.parseText(field, text)
    // `Retries item 2`: a list's entry is named by its 1-based place, as a person counts them.
    const item = path.slice(1).find(segment => /^\d+$/u.test(segment))
    const named = `${labels.get(path[0] ?? '') ?? key}${item === undefined ? '' : ` item ${Number(item) + 1}`}`
    if (Option.isNone(read)) return { error: `${named} ${field === undefined ? 'is not valid' : kindWord(field)}.` }
    if (field?.kind === 'number' && field.integer && typeof read.value === 'number' && !Number.isInteger(read.value))
      return { error: `${named} needs a whole number.` }
    value = SettingShape.setIn(value, path, read.value)
  }
  return { value }
}

const isEmpty = (value: Schema.Json | undefined) => value === undefined || value === null || value === ''

/** Why one field cannot be left as it is: required and empty, or text its shape cannot read. */
const fieldError = (tool: PaletteTool, form: ToolForm, name: string): string | undefined => {
  const read = valueOf(tool, { ...form, drafts: Record.filter(form.drafts, (_, key) => key.split('/')[0] === name) })
  if ('error' in read) return read.error
  const field = formOf(tool).fields.find(entry => entry.name === name)
  return field?.required === true && isEmpty(SettingShape.getIn(read.value, [name])) ? `Fill in ${field.label}.` : undefined
}

/** The input with a control's value set at `path`; a `$on` path is a nullable value's switch. */
const setValue = (tool: PaletteTool, root: ToolForm['value'], path: ReadonlyArray<string>, value: Schema.Json) =>
  recordOf(SettingShape.applyAt({ shape: inputShape(tool), root, path, value }))

/** The input with the value at `path` taken out: an optional field left to its default. */
const unsetValue = (root: ToolForm['value'], path: ReadonlyArray<string>) => recordOf(SettingShape.omitIn(root, path))

const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const recordOf = (value: Schema.Json): ToolForm['value'] => Option.getOrElse(Schema.decodeUnknownOption(JsonRecord)(value), () => ({}))

/**
 * The input object a filled form stands for: empty fields are left out, so the schema's defaults apply; a required one
 * left empty, text a field cannot read, or an unconfirmed destructive call is an error to show next to the form.
 */
const inputOf = (tool: PaletteTool, form: ToolForm): { readonly input: Schema.Json } | { readonly error: string } => {
  for (const field of formOf(tool).fields) {
    const error = fieldError(tool, form, field.name)
    if (error !== undefined) return { error }
  }
  if (isDestructive(tool) && !form.confirmed) return { error: 'Confirm first: this action destroys or overwrites something.' }
  const read = valueOf(tool, form)
  if ('error' in read) return read
  const key = confirmKey(tool)
  return { input: key === undefined ? read.value : SettingShape.setIn(read.value, [key], true) }
}

/**
 * The operation called by id: JSON in, JSON out, validated by the server against the real schema. Not through a
 * stand-in contract: the transport refuses a call whose contract fingerprint differs from the server's.
 */
const callById = (client: TransportClient, operation: string, input: Schema.Json) =>
  client.invokeById(operation, input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)))

/** The exposed operations this palette reaches, all of them or the ones named. */
const list = (client: TransportClient, operations?: ReadonlyArray<string>) =>
  client.invoke(toolsList, operations === undefined ? { channel: 'palette' } : { operations, channel: 'palette' }).pipe(Effect.map(result => result.tools))

/** Calls the tool and renders its output with the exposure's `render`, falling back to pretty JSON. */
const run = Effect.fn('web run')(function* (options: { readonly client: TransportClient; readonly tool: PaletteTool; readonly input: Schema.Json }) {
  const output = yield* callById(options.client, options.tool.operation, options.input)
  const spec = options.tool.render
  const base = { operation: options.tool.operation }
  if (spec === undefined) return { ...base, lines: [{ status: false, text: JSON.stringify(output, null, 2) }], columns: [], rows: [] } satisfies ToolResult
  const rendered =
    spec._tag === 'Formatter'
      ? renderedFromFormatter(
          yield* callById(options.client, spec.operation, { operation: options.tool.operation, input: options.input, output }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(RenderFormatterOutput)),
          ),
        )
      : renderOutput({ spec, output, input: options.input })

  if (rendered === undefined) return { ...base, lines: [], columns: [], rows: [] } satisfies ToolResult
  return {
    ...base,
    lines: rendered.table === undefined ? rendered.lines : rendered.lines.slice(rendered.table.rows.length + 1),
    columns: rendered.table?.columns ?? [],
    rows: rendered.table?.rows ?? [],
  } satisfies ToolResult
})

/**
 * The refusal the transport itself sends (`packages/transport/src/exposure.ts`): this credential's grant does not reach
 * the operation, whatever the server's exposure answers. A denial a guard or a policy raises says `by` something else
 * and is a different story to tell the person.
 */
const TransportRefusal = Schema.Struct({
  _tag: Schema.Literal('OperationDenied'),
  by: Schema.Literal('transport'),
  operationId: Schema.String,
})

/**
 * What the form says when the transport refused the call for lack of grant: the operation, that this browser session may
 * not run it, and the one next step — the command that can, run where the grant exists. The wire error's own hint asks
 * for a `server.expose` config edit, which is not this session's to make. Any other failure answers `undefined` and
 * keeps its own description.
 */
const refusalOf = (error: unknown): string | undefined =>
  Option.getOrUndefined(
    Option.map(
      Schema.decodeUnknownOption(TransportRefusal)(error),
      refusal =>
        `${refusal.operationId} — this browser session may not run it. Run \`notre tool ${refusal.operationId} '<json>'\` on the host, supplying the tool input.`,
    ),
  )

/** The one line a failed call shows: a refusal for lack of grant names the command, every other failure describes itself. */
const failureOf = (error: unknown): string => refusalOf(error) ?? describeError(error)

/** The WebMCP call a palette action came from, for its kernel call; none for the user's own click. */
const correlated = (request: { readonly correlationId?: string }) =>
  request.correlationId === undefined ? undefined : { correlationId: request.correlationId }

/** What a palette request answered: the run's new state, a generated tool's rendered result, or why it did not run. */
type PaletteAnswer =
  | { readonly _tag: 'State'; readonly state: string }
  | { readonly _tag: 'Tool'; readonly result: ToolResult }
  | { readonly _tag: 'Failed'; readonly message: string }

const answered = (state: string): PaletteAnswer => ({ _tag: 'State', state })
const failed = (message: string): PaletteAnswer => ({ _tag: 'Failed', message })

/** A lost answer names the winner instead of the run's state: the same line the card leaves (`run-control-part.ts`). */
const answerState = (result: {
  readonly recorded: boolean
  readonly run: { readonly state: string }
  readonly decision: { readonly kind: 'approve' | 'reject'; readonly by: string } | null
}): string =>
  result.recorded || result.decision === null
    ? result.run.state
    : `Already ${result.decision.kind === 'approve' ? 'approved' : 'rejected'} by ${result.decision.by}`

/** A `Copy` page command's answer: its text onto the clipboard, or why nothing was copied. */
const copied = (options: { readonly answer: Schema.Json; readonly field: string; readonly operation: string }) => {
  const text = PageCommandRuns.copiedTextOf(options.answer, options.field)
  if (text === undefined)
    return Effect.succeed(failed(`${options.operation} answered no ${options.field} to copy: run \`notre ${options.operation.replace('.', ' ')}\` to see why.`))
  return Effect.map(copyText(text), done => (done ? answered('') : failed(`The browser refused the clipboard: copy it by hand: ${text}`)))
}

/** A palette approval's `runs.approve` input: bound to the request the card showed (M6), remembered when asked (D49). */
const approveInput = (request: Extract<PaletteAction, { readonly _tag: 'Approve' }>) => {
  // The same approval answered twice (two presses, a retry) is one intent: the server records it once.
  const idempotencyKey = Intent.of('approve', request.runId, request.approval)
  const bound =
    request.request === null
      ? { runId: request.runId, approval: request.approval, idempotencyKey }
      : { runId: request.runId, approval: request.approval, request: request.request, idempotencyKey }
  return request.remember === undefined ? bound : { ...bound, remember: request.remember }
}

const notRunHere = () => Effect.succeed(failed('the palette asked for an action this page does not run'))

/**
 * A palette approval, rejection, interrupt, budget resume or generated tool call, made once from the Model. It lives
 * with the palette's other calls, so the first load carries none of them; the shell turns the answer into its Messages.
 */
const answer = (client: TransportClient, request: PaletteAction) =>
  Match.valueTags(request, {
    Approve: request => Effect.map(client.invoke(runsApprove, approveInput(request), correlated(request)), result => answered(answerState(result))),
    Reject: request =>
      Effect.map(
        client.invoke(
          runsReject,
          {
            runId: request.runId,
            approval: request.approval,
            reason: 'rejected in the command palette',
            idempotencyKey: Intent.of('reject', request.runId, request.approval),
          },
          correlated(request),
        ),
        result => answered(answerState(result)),
      ),
    Interrupt: request => Effect.map(client.invoke(agentInterrupt, { runId: request.runId }, correlated(request)), result => answered(result.state)),
    // A plugin's page command (`PageCommand.run`): the operation by id, decoded and checked on the server as any call.
    Operation: request => {
      const copy = request.copy
      return client.invokeById(request.operation, request.input, correlated(request)).pipe(
        Effect.flatMap(answer => (copy === undefined ? Effect.succeed(answered('')) : copied({ answer, field: copy, operation: request.operation }))),
        Effect.catch(error => Effect.succeed(failed(failureOf(error)))),
      )
    },
    RunTool: request =>
      Effect.gen(function* () {
        const tool = (yield* list(client, [request.operation]))[0]
        if (tool === undefined) return failed(`${request.operation} is no longer exposed; reopen the palette`)
        const result: PaletteAnswer = yield* run({ client, tool, input: request.input }).pipe(
          Effect.map((result): PaletteAnswer => ({ _tag: 'Tool', result })),
          Effect.catch(error => Effect.succeed(failed(failureOf(error)))),
        )

        return result
      }),
    ChangeModel: notRunHere,
    NewThread: notRunHere,
    OpenTool: notRunHere,
    Page: notRunHere,
    SwitchThread: notRunHere,
    // The palette body runs a scope's create itself, so it stays open to confirm what it made (`CaptureTo`).
    Capture: notRunHere,
  })

/** The generated actions: their fields, the input a form stands for, the call and its answer. */
export const PaletteTools = { list, formOf, valueOf, fieldError, inputOf, setValue, unsetValue, pickOptions, readPicks, run, isDestructive, answer, failureOf }
