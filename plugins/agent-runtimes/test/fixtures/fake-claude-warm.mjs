// A fake warm `claude -p --input-format stream-json`, shaped after the claude-live captures (two-turns.ndjson): it answers
// every user line it reads with an init, an assistant echo and a result naming that line's uuid
// (`user_message_uuids`), and exits when its stdin closes. Unlike fake-claude.mjs it is not bound to one recording, so a
// test can drive any number of turns, reaps and resumes.
//
// FAKE_CLI_SPAWNS=<file>  one line per start: the pid and the arguments (a resume shows as `--resume <id>`)
// FAKE_WARM_GATE=<file>   when set, each result waits until this file exists (a turn held running)
// FAKE_WARM_START_GATE=<file> when set, each read message stays queued until this file exists (nothing printed for it yet)
// FAKE_WARM_INPUTS=<file> one line per user message read: its uuid, so a test sees nothing was sent twice
// FAKE_WARM_SUBAGENT_GATE=<file> a message containing SUBAGENT launches a background subagent (`Agent` call, then its
//                         `task_started`) before its result; the subagent prints a line of its own once this file exists,
//                         while no turn of the CLI runs, and keeps running
// FAKE_WARM_IMAGES=<file> one line per user message read: its uuid and the base64 of each image block it carries
// FAKE_WARM_TASK_GATE=<file> a message containing BACKGROUND starts a background task (`task_started`) before its result;
//                         the task reports once this file exists: its output, `task_notification`, and the CLI's own
//                         result answering no message (background-agent-late.ndjson, claude 2.1.332); a message
//                         containing BACKGROUND2 starts two, and the second reports once `<file>-2` exists, in a second
//                         turn of the CLI's own (incident 2026-12-12-warm-unposted)
// FAKE_WARM_REPORT_GATE=<file> holds the report's own output lines (assistant text and result) after its
//                         `task_notification` until this file exists, so a wake turn can be caught waiting for them
// FAKE_WARM_LEDGER=1     each result carries the process's cumulative `modelUsage` (and no `model_usage_since_last_result`),
//                         as an older warm CLI did: every turn's whole prompt is cached (reads) plus a small write
//
// A line read while a turn runs waits its turn (`command_lifecycle` queued). An interrupt `control_request` answers with
// the messages still queued (`still_queued`), ends the running turn `aborted_tools` and goes on with the queue, as
// interrupt-with-queued-later.ndjson recorded (claude 2.1.332). A user line whose uuid it already read is dropped without a
// word, as claude 2.1.314 did in incident 2026-12-12-stuck-warm (a second write of an answered message: no lifecycle, no
// result).
/* oxlint-disable no-restricted-imports -- a child script tests spawn, with no Effect runtime */
import { appendFileSync, existsSync, watch } from 'node:fs'
import { basename, dirname } from 'node:path'

const spawns = process.env.FAKE_CLI_SPAWNS
if (spawns !== undefined) appendFileSync(spawns, `${process.pid} ${process.argv.slice(2).join(' ')}\n`)
const resumed = process.argv.indexOf('--resume')
const session = resumed >= 0 ? process.argv[resumed + 1] : 'warm-1'
const write = line => process.stdout.write(`${JSON.stringify(line)}\n`)
const gate = process.env.FAKE_WARM_GATE
// Waits on the gate's directory, so a held turn ends the moment the test writes the file.
const gated = file =>
  file === undefined || existsSync(file)
    ? Promise.resolve()
    : new Promise(resolve => {
        const watcher = watch(dirname(file), (_, name) => {
          if (name !== basename(file) || !existsSync(file)) return
          watcher.close()
          resolve()
        })
        if (existsSync(file)) {
          watcher.close()
          resolve()
        }
      })
const opened = () => gated(gate)

const inputs = process.env.FAKE_WARM_INPUTS
const queue = []
const read = new Set()
let running = null
let stdinEnded = false

const lifecycle = (uuid, state) => write({ type: 'command_lifecycle', command_uuid: uuid, state, session_id: session })

/** The process-wide ledger a `FAKE_WARM_LEDGER` result carries: each turn adds one prompt of 10 uncached, 90 read, 4 written. */
const ledger = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 }

const next = async () => {
  if (running !== null) return
  const line = queue.shift()
  if (line === undefined) {
    if (stdinEnded) process.exit(0)
    return
  }
  const turn = { uuid: line.uuid, aborted: false }
  running = turn
  await gated(process.env.FAKE_WARM_START_GATE)
  lifecycle(line.uuid, 'started')
  const text = line.message.content.find(block => block.type === 'text')?.text ?? ''
  write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-5' })
  write({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: `echo: ${text}` }] } })
  const subagent = text.includes('SUBAGENT')
  if (subagent) {
    const input = { description: 'helper', prompt: 'look around', run_in_background: true }
    write({ type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: 'toolu-sub', name: 'Agent', input }] } })
    write({ type: 'system', subtype: 'task_started', task_id: 'task-sub', tool_use_id: 'toolu-sub', task_type: 'local_agent', is_backgrounded: true })
  }
  const tasks = text.includes('BACKGROUND2') ? ['task-1', 'task-2'] : text.includes('BACKGROUND') ? ['task-1'] : []
  for (const task of tasks) {
    write({ type: 'system', subtype: 'task_started', task_id: task, tool_use_id: `toolu-${task}`, description: 'background task' })
    backgroundTasks.add(task)
  }
  if (tasks.length > 0) write({ type: 'system', subtype: 'background_tasks_changed', tasks: [...backgroundTasks].map(task_id => ({ task_id })) })
  await opened()
  if (turn.aborted) return
  if (process.env.FAKE_WARM_LEDGER !== undefined) {
    ledger.inputTokens += 10
    ledger.outputTokens += 5
    ledger.cacheReadInputTokens += 90
    ledger.cacheCreationInputTokens += 4
    ledger.costUSD += 0.0001
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      terminal_reason: 'completed',
      result: 'done',
      session_id: session,
      user_message_uuids: [line.uuid],
      total_cost_usd: ledger.costUSD,
      modelUsage: { 'claude-opus-5-5': { ...ledger } },
    })
  } else
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      terminal_reason: 'completed',
      result: 'done',
      session_id: session,
      user_message_uuids: [line.uuid],
      model_usage_since_last_result: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 5, costUSD: 0.0001 } },
    })
  lifecycle(line.uuid, 'completed')
  running = null
  for (const task of tasks) void reportLater(task)
  if (subagent) void subagentSaysLater()
  void next()
}

const backgroundTasks = new Set()
const subagentSaysLater = async () => {
  await gated(process.env.FAKE_WARM_SUBAGENT_GATE)
  write({
    type: 'assistant',
    session_id: session,
    parent_tool_use_id: 'toolu-sub',
    message: { content: [{ type: 'text', text: 'subagent says hi between turns' }] },
  })
}
const reportLater = async task => {
  const gate = process.env.FAKE_WARM_TASK_GATE
  await gated(task === 'task-1' || gate === undefined ? gate : `${gate}-2`)
  write({ type: 'assistant', session_id: session, parent_tool_use_id: `toolu-${task}`, message: { content: [{ type: 'text', text: 'background done' }] } })
  write({ type: 'system', subtype: 'task_notification', task_id: task, tool_use_id: `toolu-${task}`, status: 'completed', summary: 'background done' })
  backgroundTasks.delete(task)
  write({ type: 'system', subtype: 'background_tasks_changed', tasks: [...backgroundTasks].map(task_id => ({ task_id })) })
  await gated(process.env.FAKE_WARM_REPORT_GATE)
  write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-5' })
  const noted = task === 'task-1' ? 'noted the background result' : 'noted the second background result'
  write({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: noted }] } })
  write({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'done', session_id: session })
}

const interrupt = request => {
  write({
    type: 'control_response',
    response: { subtype: 'success', request_id: request.request_id, response: { still_queued: queue.map(line => line.uuid) } },
  })
  if (running === null) return
  running.aborted = true
  write({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    terminal_reason: 'aborted_tools',
    session_id: session,
    user_message_uuids: [running.uuid],
  })
  lifecycle(running.uuid, 'cancelled')
  running = null
  void next()
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\n')) >= 0) {
    const line = JSON.parse(buffer.slice(0, at))
    buffer = buffer.slice(at + 1)
    if (line.type === 'control_request' && line.request?.subtype === 'interrupt') {
      interrupt(line)
      continue
    }
    if (line.type !== 'user') continue
    if (inputs !== undefined) appendFileSync(inputs, `${line.uuid}\n`)
    const images = process.env.FAKE_WARM_IMAGES
    if (images !== undefined) {
      const data = line.message.content.filter(block => block.type === 'image').map(block => block.source.data)
      appendFileSync(images, `${[line.uuid, ...data].join(' ')}\n`)
    }
    if (read.has(line.uuid)) continue
    read.add(line.uuid)
    queue.push(line)
    lifecycle(line.uuid, 'queued')
    void next()
  }
})
process.stdin.on('end', () => {
  stdinEnded = true
  if (running === null && queue.length === 0) process.exit(0)
})
