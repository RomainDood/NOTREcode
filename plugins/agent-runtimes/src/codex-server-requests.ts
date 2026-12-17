import { Effect, Option, Record, Schema } from 'effect'
import type { CliAnswer, CliQuestion, PermissionRequest } from './process.ts'

/**
 * The person behind a Codex app-server turn, when one can answer: `permission` on the run's approval card, `question`
 * as a notrecode question. Either is absent when nobody can answer, and the request is then declined, never left waiting.
 */
interface ServerRequestAnswerers {
  readonly permission?: ((request: PermissionRequest) => Effect.Effect<boolean>) | undefined
  readonly question?: ((questions: ReadonlyArray<CliQuestion>) => Effect.Effect<ReadonlyArray<CliAnswer>>) | undefined
}

/** What the client writes back for one server request: the method's own result, or a JSON-RPC error. */
type ServerReply = { readonly result: Schema.Json } | { readonly error: { readonly code: number; readonly message: string } }

const Fields = Schema.Record(Schema.String, Schema.Json)
const fieldsOf = (params: Schema.Json | undefined): typeof Fields.Type => Option.getOrElse(Schema.decodeUnknownOption(Fields)(params), () => ({}))

/**
 * The call an approval ask is about, named like its row (`shell`, `file_change`, `permissions`): the request's own fields
 * but the ids, which the row already carries.
 */
const permissionOf = (id: string | number, method: string, fields: typeof Fields.Type): PermissionRequest => {
  const input = Record.filter(fields, (_value, name) => name !== 'threadId' && name !== 'turnId' && name !== 'itemId')
  const itemId = fields['itemId']
  const tool =
    method.startsWith('item/fileChange') || method === 'applyPatchApproval' ? 'file_change' : method.startsWith('item/permissions') ? 'permissions' : 'shell'
  return { callId: typeof itemId === 'string' ? itemId : String(id), tool, input }
}

const allowed = (answerers: ServerRequestAnswerers, request: PermissionRequest) =>
  answerers.permission === undefined ? Effect.succeed(false) : answerers.permission(request)

/** `request_user_input`: questions with optional choices, answered per question id as a list of strings. */
const UserInputParams = Schema.Struct({
  questions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      header: Schema.optionalKey(Schema.String),
      question: Schema.String,
      isOther: Schema.optionalKey(Schema.Boolean),
      isSecret: Schema.optionalKey(Schema.Boolean),
      options: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })))),
    }),
  ),
})

const userInputAnswers = Effect.fn('codex user input answer')(function* (answerers: ServerRequestAnswerers, params: Schema.Json | undefined) {
  const decoded = Schema.decodeUnknownOption(UserInputParams)(params)
  const answers: { [id: string]: Schema.Json } = {}
  if (Option.isNone(decoded) || answerers.question === undefined) return { answers }
  // One form carries the whole batch: a secret question is left unanswered, the others are asked together.
  const askable = decoded.value.questions.flatMap(asked => {
    if (asked.isSecret === true) return []
    const options = asked.options ?? []
    return [
      {
        id: asked.id,
        question: {
          question: asked.header === undefined || asked.header === '' ? asked.question : `${asked.header}: ${asked.question}`,
          options: options.map(option => (option.description === undefined || option.description === '' ? { label: option.label } : option)),
          allowCustom: options.length === 0 || asked.isOther === true,
        } satisfies CliQuestion,
      },
    ]
  })
  if (askable.length === 0) return { answers }
  const replied = yield* answerers.question(askable.map(entry => entry.question))
  askable.forEach((entry, index) => {
    const answer = replied[index] ?? { selected: [], custom: null }
    answers[entry.id] = { answers: [...answer.selected, ...(answer.custom === null ? [] : [answer.custom])] }
  })

  return { answers }
})

/** One form field an MCP server asks for: the only form a notrecode question can fill, one value of a known type. */
const FormField = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  enum: Schema.optionalKey(Schema.Array(Schema.String)),
})
const Elicitation = Schema.Struct({
  mode: Schema.String,
  serverName: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  requestedSchema: Schema.optionalKey(Schema.Struct({ properties: Schema.optionalKey(Schema.Record(Schema.String, FormField)) })),
})

/** The typed content one answer becomes, or none when the answer does not read as the field's type. */
const fieldValue = (field: typeof FormField.Type, text: string): Option.Option<Schema.Json> => {
  if (field.type === 'number' || field.type === 'integer') {
    const value = Number(text)
    return Number.isFinite(value) && (field.type === 'number' || Number.isInteger(value)) ? Option.some(value) : Option.none()
  }
  if (field.type === 'boolean') return text === 'true' || text === 'false' ? Option.some(text === 'true') : Option.none()
  return Option.some(text)
}

const cancel = { action: 'cancel', content: null } as const
const decline = { action: 'decline', content: null } as const

/**
 * An MCP server's elicitation: a URL to open becomes an approval (the card shows the URL; approving says the person
 * went through it), a one-field form becomes a question whose answer is the field. Anything else (a device proof, a
 * form of several fields) is declined, because no notrecode surface can fill it.
 */
const elicitationAnswer = Effect.fn('codex elicitation answer')(function* (
  answerers: ServerRequestAnswerers,
  id: string | number,
  params: Schema.Json | undefined,
) {
  const decoded = Schema.decodeUnknownOption(Elicitation)(params)
  if (Option.isNone(decoded)) return decline
  const request = decoded.value
  const server = request.serverName ?? 'an MCP server'
  if (request.mode === 'url') {
    if (answerers.permission === undefined) return cancel
    const approved = yield* answerers.permission({
      callId: String(id),
      tool: `${server}/open_url`,
      input: { url: request.url ?? null, message: request.message ?? null },
    })
    return approved ? { action: 'accept', content: null } : decline
  }
  const fields = Object.entries(request.requestedSchema?.properties ?? {})
  if (fields.length !== 1 || answerers.question === undefined) return answerers.question === undefined ? cancel : decline
  const [name, field] = fields[0] ?? ['', {}]
  const replied = yield* answerers.question([
    {
      question: `${server} asks: ${request.message ?? field.title ?? name}`,
      options: (field.enum ?? (field.type === 'boolean' ? ['true', 'false'] : [])).map(label => ({ label })),
      allowCustom: field.enum === undefined && field.type !== 'boolean',
    },
  ])
  const answer = replied[0] ?? { selected: [], custom: null }

  const text = answer.selected[0] ?? answer.custom
  if (text === undefined || text === null) return decline
  return Option.match(fieldValue(field, text), { onNone: () => decline, onSome: value => ({ action: 'accept', content: { [name]: value } }) })
})

/**
 * The reply to one request the server sent (an `id` and a `method`): its turn waits until it has one. Approvals go to
 * the run's card in each method's own shape (`{ decision }`, the legacy `{ decision: 'approved' }`, and
 * `{ permissions, scope }` for a permissions grant), `request_user_input` and MCP elicitations go to NOTREcode questions,
 * and a method this client does not know gets a JSON-RPC error, so no request is ever left unanswered.
 */
export const answerServerRequest = Effect.fn('codex server request answer')(function* (
  answerers: ServerRequestAnswerers,
  id: string | number,
  method: string,
  params: Schema.Json | undefined,
): Effect.fn.Return<ServerReply> {
  const fields = fieldsOf(params)
  if (method === 'item/permissions/requestApproval') {
    const granted = yield* allowed(answerers, permissionOf(id, method, fields))
    // Approved grants what was asked, for this turn only; refused grants nothing, which Codex reads as a denial.
    return { result: { permissions: granted ? (fields['permissions'] ?? {}) : {}, scope: 'turn' } }
  }
  if (method.endsWith('/requestApproval')) return { result: { decision: (yield* allowed(answerers, permissionOf(id, method, fields))) ? 'accept' : 'decline' } }
  if (method === 'applyPatchApproval' || method === 'execCommandApproval')
    return { result: { decision: (yield* allowed(answerers, permissionOf(id, method, fields))) ? 'approved' : 'denied' } }
  if (method === 'item/tool/requestUserInput') return { result: yield* userInputAnswers(answerers, params) }
  if (method === 'mcpServer/elicitation/request') return { result: yield* elicitationAnswer(answerers, id, params) }

  return { error: { code: -32601, message: `notrecode cannot answer ${method}` } }
})
