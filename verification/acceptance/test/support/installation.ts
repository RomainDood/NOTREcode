import * as NodeSocket from '@effect/platform-node/NodeSocket'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { connect } from '@notrecode/transport/client'
import { Effect, FileSystem, Layer, Path, Schema, type Scope } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { buildRunBundle } from './bundle.ts'
import { type LongRunning, repoRoot, run, spawnLongRunning, succeeded } from './processes.ts'

/** Node platform services plus the WebSocket constructor the transport client needs; provided once per test file. */
export const platform = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)

/**
 * A port nothing listens on right now: bind a loopback socket server on port 0, read the assigned port, release it. A
 * test that must put a fixed port in config (federation signs host records with it) uses this instead of guessing.
 */
export const freePort = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' })
    const address = server.address
    if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 bound address, got ${address._tag}`))

    return address.port
  }),
)

export interface Installation {
  readonly root: string
  /** `NOTRECODE_HOME`: config.json, data/, plugins/. */
  readonly home: string
  /** `NOTRECODE_PROJECT`: the directory commands act on. */
  readonly project: string
  readonly pluginsDirectory: string
  readonly writeConfig: (config: Schema.Json) => Effect.Effect<void, unknown>
  readonly writePlugin: (name: string, source: string) => Effect.Effect<void, unknown>
  readonly writeText: (file: string, text: string) => Effect.Effect<void, unknown>
  readonly readText: (file: string) => Effect.Effect<string, unknown>
  /** The environment a user's shell would have for this installation. */
  readonly env: Readonly<Record<string, string>>
}

/**
 * A fresh installation home, inside the acceptance package so plugin files dropped into `<home>/plugins` resolve
 * `@notrecode/*` and `effect` from its node_modules (as an installation with those packages installed would). The project
 * directory is beside it unless the test passes one (a JJ repository). Removed when the scope closes.
 */
export const installation = (
  options: { readonly project?: string } = {},
): Effect.Effect<Installation, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const runtimeDirectory = path.join(yield* repoRoot, 'verification', 'acceptance', '.runtime')
    yield* fs.makeDirectory(runtimeDirectory, { recursive: true })
    const root = yield* fs.makeTempDirectoryScoped({ directory: runtimeDirectory })
    const home = path.join(root, 'home')
    const project = options.project ?? path.join(root, 'project')
    const pluginsDirectory = path.join(home, 'plugins')
    yield* fs.makeDirectory(pluginsDirectory, { recursive: true })
    yield* fs.makeDirectory(project, { recursive: true })

    const writeText = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, text))
    return {
      root,
      home,
      project,
      pluginsDirectory,
      writeConfig: config => writeText(path.join(home, 'config.json'), JSON.stringify(config)),
      writePlugin: (name, source) => writeText(path.join(pluginsDirectory, name), source),
      writeText,
      readText: file => fs.readFileString(file),
      env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project },
    }
  })

/** The bundle of this run: `globalSetup` built it before any file started, so this only resolves it. */
export const buildCli: Effect.Effect<string, unknown, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> = Effect.map(
  buildRunBundle,
  bundle => bundle.cli,
)

/** One `notre` command, as a user runs it in a shell: a new Node process on the installation's home and project. */
export const notre = (cli: string, where: Installation, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  run('node', [cli, ...args], { cwd: where.project, env: { ...where.env, ...env } })

/** `notre` that must succeed; the failure carries the transcript. */
export const notreOk = (cli: string, where: Installation, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  Effect.flatMap(notre(cli, where, args, env), ran => succeeded(ran, `notre ${args.join(' ').slice(0, 80)}`))

/** Parses JSON a command printed on stdout. */
export const json = (text: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text.trim())

interface Served {
  readonly url: string
  readonly wsUrl: string
  readonly process: LongRunning
}

/** `notre serve --port 0`: waits for the two address lines it prints when the transport is bound. */
export const serve = (cli: string, where: Installation, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const server = yield* spawnLongRunning('node', [cli, 'serve', '--no-hot', '--port', '0'], { cwd: where.project, env: { ...where.env, ...env } })
    const url = yield* server.waitFor(/^http:\/\//)
    const wsUrl = yield* server.waitFor(/^ws:\/\//)

    return { url, wsUrl, process: server } satisfies Served
  })

/** A transport client authenticated with `token`, as the web UI or another machine connects. */
export const client = (wsUrl: string, token: string) => connect(wsUrl, { token })

/** JJ needs an author; commands that run `jj` (workspace provisioning) get the same one. */
export const jjEnvironment = { JJ_USER: 'Notrecode Acceptance', JJ_EMAIL: 'acceptance@notrecode.local' }

/** A JJ repository with a `main` bookmark on a base revision holding `files`, and an empty working copy on top. */
export const jjRepository = (directory: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const jj = (args: ReadonlyArray<string>) =>
      Effect.flatMap(run('jj', args, { cwd: directory, env: jjEnvironment }), ran => succeeded(ran, `jj ${args.join(' ')}`))
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* jj(['git', 'init'])
    yield* Effect.forEach(Object.entries(files), ([name, text]) => fs.writeFileString(path.join(directory, name), text), { discard: true })
    yield* jj(['describe', '-m', 'base'])
    yield* jj(['bookmark', 'create', 'main', '-r', '@'])
    yield* jj(['new'])

    return { jj }
  })
