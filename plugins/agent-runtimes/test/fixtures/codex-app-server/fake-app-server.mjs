// A stand-in for `codex app-server`: newline-delimited JSON-RPC over stdio, one process per thread. It answers the
// recorded handshake (`initialize`, `initialized`), starts a thread (`thread/start`) or attaches the stored one
// (`thread/resume`), then runs one `turn/start` at a time and reports it with `item/*` and `turn/completed`
// notifications (the shapes `plugins/ai-accounts/src/drivers.ts:328` records for the first two requests and
// `plugins/agent-runtimes/README.md` maps for the rest). No real Codex call, so no subscription is spent.
//
// Every answer carries what the server actually received: `threads` is how many `thread/start` requests it saw,
// `resumes` the `thread/resume` ones, `turn` the turn number, `approval`/`sandbox` the policy the thread was opened
// with, `pid` this process and `config` the `-c` overrides it started with, so a test proves from the events the
// runtime posts that two turns shared one process and one thread. `--fake-crash` exits 1 after the first item of a turn, the way a sandbox or a state directory stops the
// real server mid-turn. `--fake-approval` asks `item/commandExecution/requestApproval` mid-turn and finishes the turn
// only once the client answers, the way the real server under an approval policy does.
const argv = process.argv.slice(2)

const crashes = argv.includes('--fake-crash')
const asksApproval = argv.includes('--fake-approval')
/** `--fake-patch-approval`: announces a file change (`item/started`, with its diff) and asks before applying it. */
const asksPatch = argv.includes('--fake-patch-approval')
/**
 * `--fake-kind-per-turn` (with `--fake-approval`): a patch is asked on every even turn and the command on every odd one, so
 * a thread that remembered one kind of call is asked again for the other kind, then answered for the kind it remembered.
 */
const kindPerTurn = argv.includes('--fake-kind-per-turn')
/**
 * `--fake-long-command`: the turn starts a command that never ends on its own; `turn/interrupt` ends it as interrupted,
 * unless `--fake-ignore-interrupt`. `--fake-ignore-term` survives SIGTERM, the way codex-cli drains a running command.
 */
const longCommand = argv.includes('--fake-long-command')
const ignoresInterrupt = argv.includes('--fake-ignore-interrupt')
if (argv.includes('--fake-ignore-term')) process.on('SIGTERM', () => {})
/**
 * The other requests the real server sends mid-turn, one per flag, each with the reply the turn's report prints:
 * `--fake-permissions` a sandbox escalation (`item/permissions/requestApproval`), `--fake-user-input` a
 * `request_user_input` question, `--fake-elicitation` an MCP server's one-field form, `--fake-unknown-request` a
 * method no client implements.
 */
const otherRequests = {
  '--fake-permissions': {
    method: 'item/permissions/requestApproval',
    params: { cwd: '/work', reason: 'write outside the sandbox', permissions: { fileSystem: { write: ['/work/out'] } } },
  },
  '--fake-user-input': {
    method: 'item/tool/requestUserInput',
    params: {
      isBlocking: true,
      questions: [
        {
          id: 'q1',
          header: 'Style',
          question: 'Trim both ends?',
          isOther: false,
          isSecret: false,
          options: [
            { label: 'both', description: 'trim()' },
            { label: 'start', description: 'trimStart()' },
          ],
        },
        { id: 'q2', header: 'Token', question: 'Paste the token', isOther: true, isSecret: true, options: null },
      ],
    },
  },
  '--fake-user-input-many': {
    method: 'item/tool/requestUserInput',
    params: {
      isBlocking: true,
      questions: [
        {
          id: 'q1',
          header: 'Style',
          question: 'Trim both ends?',
          isOther: false,
          isSecret: false,
          options: [
            { label: 'both', description: 'trim()' },
            { label: 'start', description: 'trimStart()' },
          ],
        },
        { id: 'q2', header: 'Name', question: 'What name?', isOther: true, isSecret: false, options: null },
      ],
    },
  },
  '--fake-elicitation': {
    method: 'mcpServer/elicitation/request',
    params: {
      serverName: 'tracker',
      mode: 'form',
      message: 'Which issue?',
      requestedSchema: { type: 'object', properties: { issue: { type: 'integer', title: 'Issue number' } }, required: ['issue'] },
    },
  },
  '--fake-unknown-request': { method: 'item/tool/call', params: { tool: 'nothing', arguments: {} } },
}
const otherRequest = Object.entries(otherRequests).find(([flag]) => argv.includes(flag))?.[1]
// Started as `codex exec` instead of `app-server`: a headless turn with no channel to ask, whose escalation asks fail
// inside the CLI, so it ends having asked notrecode nothing (quality session 2026-12-09 #2).
if (argv.includes('exec')) process.exit(0)
// `--fake-state-db`: the real server's start when a directory sits at a SQLite `-shm`/`-wal` path of its home
// (codex-cli 0.177, measured 2026-12-12): it exits before it answers `initialize`.
if (argv.includes('--fake-state-db')) {
  const home = process.env.CODEX_HOME ?? '~/.codex'
  process.stderr.write(
    `Error: failed to initialize sqlite state runtime: failed to open state DB at ${home}/state_5.sqlite: error returned from database: (code: 14) unable to open database file\n`,
  )
  process.exit(1)
}

/** The `-c key=value` overrides it was started with: the config a turn handed the server. */
const overrides = argv.flatMap((arg, index) => (argv[index - 1] === '-c' ? [arg] : []))

/** The log of what this process was asked, as the answers below report it. */
const seen = { threads: 0, resumes: 0, turns: 0, approval: 'unset', sandbox: 'unset' }

/** The long command's turn while it runs, which `turn/interrupt` ends. */
let running = null

/** Requests this process sent and has no answer to yet, by id. */
const pending = new Map()

/** The approval request id, so an answer to any other id is not mistaken for it. */
const approvalRequestId = 9

const write = message => process.stdout.write(`${JSON.stringify(message)}\n`)

const notify = (method, params) => write({ method, params })

const completedItem = (threadId, turnId, item) => notify('item/completed', { threadId, turnId, item })

/** The thread policy the client asked for, which one answer reports back. */
const rememberPolicy = params => {
  seen.approval = params?.approvalPolicy ?? 'unset'
  seen.sandbox = params?.sandbox ?? 'unset'
}

/** The pictures the last `turn/start` carried as `localImage` parts, and how many of those files exist. */
const pictures = { sent: 0, present: 0 }
const fs = process.getBuiltinModule('fs')

const report = (threadId, prompt) =>
  `images:${pictures.sent}/${pictures.present} prompt:${prompt} thread:${threadId} threads:${seen.threads} resumes:${seen.resumes} turn:${seen.turns} approval:${seen.approval} sandbox:${seen.sandbox} pid:${process.pid} config:${overrides.join(';')}`

const finishTurn = (threadId, turnId, prompt, decision) => {
  completedItem(threadId, turnId, { id: `item_${seen.turns}_1`, type: 'agentMessage', text: `${report(threadId, prompt)} decision:${decision}` })
  completedItem(threadId, turnId, {
    id: `item_${seen.turns}_2`,
    type: 'commandExecution',
    command: 'ls',
    aggregatedOutput: 'README.md',
    exitCode: 0,
    status: 'completed',
  })
  // codex-cli 0.174: spend per model response on `thread/tokenUsage/updated`, nothing on `turn/completed`.
  const last = { totalTokens: 150, inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 5 }
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: { ...last, inputTokens: 120 * seen.turns }, last } })
  notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
}

const runTurn = (id, params) => {
  seen.turns += 1
  const threadId = String(params.threadId)
  const turnId = `turn_${seen.turns}`
  const images = (params.input ?? []).filter(part => part.type === 'localImage')
  pictures.sent = images.length
  pictures.present = images.filter(part => fs.existsSync(part.path)).length
  const prompt = (params.input ?? [])
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join('\n')
  write({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
  notify('item/started', { threadId, turnId, item: { id: `item_${seen.turns}_0`, type: 'agentMessage', text: '' } })
  if (argv.includes('--fake-spawn')) {
    process.stdout.write(fs.readFileSync(new URL('./real-spawn.ndjson', import.meta.url), 'utf8').replaceAll('"parent"', JSON.stringify(threadId)))
    return
  }
  if (argv.includes('--fake-collab')) {
    const collab = { type: 'collabAgentToolCall', receiverThreadIds: ['worker'], status: 'completed', agentsStates: {} }
    completedItem(threadId, turnId, { ...collab, id: 'spawn', tool: 'spawnAgent', prompt: 'Check\nfiles', model: 'astra' })
    completedItem('worker', turnId, { id: 'inner', type: 'subAgentActivity', kind: 'started', agentThreadId: 'nested', agentPath: '/root/worker/inner' })
    completedItem('worker', turnId, { id: 'stop', type: 'subAgentActivity', kind: 'interrupted', agentThreadId: 'nested' })
    completedItem(threadId, turnId, { ...collab, id: 'wait', tool: 'wait', agentsStates: { worker: { status: 'errored', message: 'boom' } } })
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (otherRequest !== undefined) {
    // The reply as JSON, whatever its shape: the test reads the exact answer the client wrote.
    pending.set(approvalRequestId, (_decision, message) =>
      finishTurn(threadId, turnId, prompt, JSON.stringify(message.result ?? { error: message.error ?? null })),
    )
    write({ id: approvalRequestId, method: otherRequest.method, params: { threadId, turnId, itemId: `item_${seen.turns}_2`, ...otherRequest.params } })
    return
  }
  if (longCommand) {
    const item = { id: `item_${seen.turns}_long`, type: 'commandExecution', command: 'sleep 90', status: 'inProgress' }
    completedItem(threadId, turnId, { id: `item_${seen.turns}_say`, type: 'agentMessage', text: `running sleep 90 pid:${process.pid} cwd:${process.cwd()}` })
    notify('item/started', { threadId, turnId, item })
    running = { threadId, turnId, item }
    return
  }
  if (asksPatch || (kindPerTurn && seen.turns % 2 === 0)) {
    const itemId = `item_${seen.turns}_patch`
    const changes = [{ path: 'math.js', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1,2 @@\n+export const sub = (a, b) => a - b;\n' }]
    notify('item/started', { threadId, turnId, item: { id: itemId, type: 'fileChange', changes, status: 'inProgress' } })
    pending.set(approvalRequestId, answer => {
      completedItem(threadId, turnId, { id: itemId, type: 'fileChange', changes, status: answer === 'accept' ? 'completed' : 'declined' })
      finishTurn(threadId, turnId, prompt, answer)
    })
    write({ id: approvalRequestId, method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId, startedAtMs: 0, reason: null } })
    return
  }
  if (asksApproval) {
    // The turn stops here until the client decides: a server that waits for an approval nobody answers hangs the turn.
    pending.set(approvalRequestId, answer => finishTurn(threadId, turnId, prompt, answer))
    // An `id` as well as a `method`: the client answers this one, and the turn waits until it does.
    write({
      id: approvalRequestId,
      method: 'item/commandExecution/requestApproval',
      params: { threadId, turnId, itemId: `item_${seen.turns}_2`, command: 'ls', cwd: '/work', reason: 'fake codex app-server: run ls in the workspace' },
    })
    return
  }
  if (argv.includes('--fake-child-thread')) {
    // A spawned agent runs on its own thread, whose notifications reach the same connection (codex-cli 0.177.1
    // `ItemCompletedNotification.threadId`, `Thread.parentThreadId`): none of them is the parent turn's own.
    const child = `${threadId}_child`
    const childTurn = `${turnId}_child`
    notify('thread/started', { threadId: child })
    const command = { id: `${childTurn}_cmd`, type: 'commandExecution', command: 'echo child', status: 'inProgress' }
    notify('item/started', { threadId: child, turnId: childTurn, item: command })
    completedItem(child, childTurn, { ...command, aggregatedOutput: 'child', exitCode: 0, status: 'completed' })
    completedItem(child, childTurn, { id: `${childTurn}_say`, type: 'agentMessage', text: 'child' })
    notify('turn/completed', { threadId: child, turn: { id: childTurn, status: 'completed' } })
  }
  if (crashes) {
    process.stderr.write('fake codex app-server: sandbox setup failed\n')
    process.exit(1)
  }
  finishTurn(threadId, turnId, prompt, 'none')
}

const handle = line => {
  if (line.trim() === '') return
  const message = JSON.parse(line)
  if (message.method === undefined && pending.has(message.id)) {
    // An answer to a request this process sent: `{ decision }` for an approval, whatever else it said spelled out.
    const settle = pending.get(message.id)
    pending.delete(message.id)
    settle(message.result?.decision ?? `unreadable:${JSON.stringify(message)}`, message)
    return
  }
  if (message.method === 'initialize') {
    write({ id: message.id, result: { userAgent: 'fake-codex-app-server/0.1.0' } })
    return
  }
  if (message.method === 'initialized') return
  if (message.method === 'thread/start') {
    seen.threads += 1
    rememberPolicy(message.params)
    const threadId = `thr_${seen.threads}`
    write({ id: message.id, result: { thread: { id: threadId } } })
    notify('thread/started', { threadId })
    return
  }
  if (message.method === 'thread/resume') {
    seen.resumes += 1
    rememberPolicy(message.params)
    write({ id: message.id, result: { thread: { id: message.params.threadId } } })
    return
  }
  if (message.method === 'turn/start') {
    // `--fake-newer-lines`: a text line and a JSON line that is no JSON-RPC message, as a newer server might print.
    if (argv.includes('--fake-newer-lines')) {
      process.stdout.write('a line a newer server might print\n')
      process.stdout.write(`${JSON.stringify(['not', 'a', 'message'])}\n`)
    }
    runTurn(message.id, message.params)
    return
  }
  if (message.method === 'turn/interrupt') {
    write({ id: message.id, result: {} })
    // The receipt the run-level test reads: the server got the interrupt that ends the command it runs.
    fs.writeFileSync(`${process.cwd()}/.fake-interrupt`, `${running?.turnId ?? 'none'}`)
    if (ignoresInterrupt || running === null) return
    const { threadId, turnId, item } = running
    running = null
    completedItem(threadId, turnId, { ...item, aggregatedOutput: '', exitCode: null, status: 'interrupted' })
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } })
    return
  }
  // A request this fake does not know: the client sent something the recorded protocol does not have.
  write({ id: message.id, error: { code: -32601, message: `fake codex app-server: unknown method ${message.method}` } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let end = buffer.indexOf('\n')
  while (end >= 0) {
    handle(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    end = buffer.indexOf('\n')
  }
})
// The client stops the server by killing it, never by closing its input; this is only the half-open case.
process.stdin.on('end', () => process.exit(0))
