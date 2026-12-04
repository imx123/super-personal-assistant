/**
 * The node-only plugin entry: an execution node that runs inside its own DSH profile.
 *
 * It mounts nothing but the node facade — no `Runtime`, Store, Engine, Sources, panel, Web app or `sessionController`.
 * Every value it needs comes from the environment, and a missing or unusable one fails the plugin (and therefore the DSH
 * startup) instead of degrading quietly: a node that cannot listen must not look healthy to a control plane. DSH's own
 * SIGTERM/SIGINT disposes the plugin tree, which closes the listener and releases the port's own subscription to the
 * backend through the effects registered here.
 */
import { mkdirSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// These augment DSH's `Context` with the services the host and the Sessions adapter use; imports are type-only.
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import { resolveRoleModel } from '../app/role-models.ts'
import type { RoleModel } from '../policy.ts'
import { loadDeployment } from '../shared/deployment.ts'
import { DshBackendAdapter } from './adapters/dsh-backend-adapter.ts'
import { DshNodePort } from './dsh-port.ts'
import { createDshPortHost } from './dsh-port-host.ts'
import { startNodeHttpServer } from './http-server.ts'
import { createNodeSessions } from './node-sessions.ts'
import { NodeOutbox } from './outbox.ts'

export const name = 'dsh-superagent-node'

/**
 * The services a node-only profile must provide before this plugin activates (docs/013 §1.2, verified against DSH
 * 0.2.2-rc.1). It deliberately omits `sessionController`, `fileUploads` and `webServer`: those belong to the Web app.
 */
export const inject = ['agents', 'sessionQuery', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools',
  'systemPrompt', 'skills', 'subprocess', 'llm', 'agentDefaultModel', 'agentPresets']

/** Everything the node process reads from its environment. */
export interface NodeEnvironment {
  /** Bearer token the control plane must present on `/commands`. */
  token: string
  /** Port to listen on; `0` asks the operating system for a free one. */
  port: number
  host: string
  nodeId: string
  /** Absolute node root; every Session workspace must resolve inside it. */
  root: string
  /**
   * Absolute directory of the node's own data; the durable outbox lives in `<dataDir>/outbox`.
   *
   * It holds the facts this node produced while the control plane was not there. It is the node's own directory and
   * nothing else is written into it.
   */
  dataDir: string
  /** Base URL of an independent control plane, when this node has one to register its proxy tools against. */
  controlUrl?: string
  defaultModel?: RoleModel
  trialM4Provider?:string
}

/**
 * Reads and validates the node environment.
 *
 * Fail-fast on purpose (P2-F): the token, the port and the root are the node's identity and reach, so a deployment that
 * forgot one must not start listening. A relative root is refused because it would make workspace containment depend on
 * whatever working directory DSH was started from.
 */
export function readNodeEnvironment(base: NodeJS.ProcessEnv = process.env): NodeEnvironment {
  const file = base.SUPERAGENT_NODE_DEPLOYMENT_FILE
  const env = file ? { ...base, ...loadDeployment('node', resolve(file)).values } : base
  const token = env.SUPERAGENT_NODE_TOKEN?.trim()
  if (!token) throw new Error('SUPERAGENT_NODE_TOKEN is required to start a dsh-superagent node')
  const requestedPort = env.SUPERAGENT_NODE_PORT?.trim()
  if (!requestedPort) throw new Error('SUPERAGENT_NODE_PORT is required to start a dsh-superagent node')
  const port = Number(requestedPort)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`SUPERAGENT_NODE_PORT is invalid: ${requestedPort}`)
  }
  const requestedRoot = env.SUPERAGENT_NODE_ROOT?.trim()
  if (!requestedRoot) throw new Error('SUPERAGENT_NODE_ROOT is required to start a dsh-superagent node')
  if (!isAbsolute(requestedRoot)) throw new Error(`SUPERAGENT_NODE_ROOT must be an absolute path: ${requestedRoot}`)
  const controlUrl = env.SUPERAGENT_CONTROL_URL?.trim() || undefined
  if (controlUrl !== undefined) {
    const parsed = new URL(controlUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`SUPERAGENT_CONTROL_URL must be an http(s) URL: ${controlUrl}`)
    }
  }
  const provider = env.SUPERAGENT_NODE_MODEL_PROVIDER?.trim()
  const model = env.SUPERAGENT_NODE_MODEL?.trim()
  const reasoningEffort = env.SUPERAGENT_NODE_REASONING_EFFORT?.trim()
  if (Boolean(provider) !== Boolean(model) || (!model && reasoningEffort)) {
    throw new Error('A node default model requires both provider and model')
  }
  const trial=env.SUPERAGENT_NODE_TRIAL_M4==='1'
  if(trial&&(!provider||!/^[a-zA-Z0-9._-]{1,60}$/.test(provider)||model!=='MiniMax-M4')) throw Error('Trial requires exact SUPERAGENT_NODE_MODEL_PROVIDER and SUPERAGENT_NODE_MODEL=MiniMax-M4')
  const requestedDataDir = env.SUPERAGENT_NODE_DATA_DIR?.trim()
  if (requestedDataDir !== undefined && requestedDataDir !== '' && !isAbsolute(requestedDataDir)) {
    throw new Error(`SUPERAGENT_NODE_DATA_DIR must be an absolute path: ${requestedDataDir}`)
  }
  return {
    token,
    port,
    host: env.SUPERAGENT_NODE_HOST?.trim() || '127.0.0.1',
    nodeId: env.SUPERAGENT_NODE_ID?.trim() || 'local',
    root: resolve(requestedRoot),
    dataDir: resolve(requestedDataDir && requestedDataDir !== '' ? requestedDataDir : join(resolve(requestedRoot), 'data')),
    ...(trial&&provider?{trialM4Provider:provider}:{}),
    ...(controlUrl === undefined ? {} : { controlUrl }),
    ...(provider && model ? { defaultModel: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } } : {}),
  }
}

/**
 * Starts the node's HTTP facade over real DSH Sessions.
 *
 * A rejected environment, a busy port or a failing `listen` rejects this plugin, so the profile starts without a node
 * rather than with a half-configured one. The only startup line names the URL the node listens on.
 */
export async function apply(ctx: Context): Promise<void> {
  const environment = readNodeEnvironment()
  if (environment.defaultModel) await resolveRoleModel(ctx, environment.defaultModel)
  mkdirSync(environment.root, { recursive: true, mode: 0o700 })
  mkdirSync(environment.dataDir, { recursive: true, mode: 0o700 })
  // The node's own lifetime: a delivery already in flight is cancelled when DSH disposes this plugin.
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() })
  // The node's own durable outbox. A report the control plane never saw is written down here instead of being lost, and
  // it is handed over again when the control plane is back. The outbox holds no credential of any kind.
  const outbox = new NodeOutbox({ dataDir: environment.dataDir, nodeId: environment.nodeId,
    onAudit: audit => {
      ctx.logger.info('superagent node outbox %s: %s (%s)', audit.event, audit.key, audit.assignmentId)
    } })
  const host = createDshPortHost({ context: ctx, nodeRuntime: { sessions: createNodeSessions(ctx, {
    signal: lifetime.signal, ...(environment.trialM4Provider?{trialM4Provider:environment.trialM4Provider}:{}), ...(environment.defaultModel ? { defaultModel: environment.defaultModel } : {}) }) },
  nodeId: environment.nodeId, root: environment.root,
  outbox,
  nodeToken: environment.token,
  ...(environment.controlUrl === undefined ? {} : { controlUrl: environment.controlUrl }) })
  const node = new DshNodePort({ nodeId: environment.nodeId, root: environment.root,
    // The DSH host is wrapped in the DSH adapter, and the adapter is what the node talks to: it names the backend and it
    // says what the backend can really do. The node can end one running turn of one Session and keep the rest of it, so
    // it says so; it can also say what it proves about one delivery, read from the Session's own persisted history.
    adapter: new DshBackendAdapter(host,environment.trialM4Provider),
    // The node's own outbox is the port's durable channel: a terminal fact about a Worker is written down there before it
    // is published, so a node that goes away right after it ended a Worker still leaves the fact behind.
    outbox })
  const server = await startNodeHttpServer({ node, token: environment.token, host: environment.host,
    port: environment.port,
    outboxCounts: () => ({ pending: outbox.pending().length, deadLettered: deadLetterCount(outbox) }) })
    .catch((error: unknown) => {
      // The node never listened, so it is not there: the port's own subscription to the backend is released, and the
      // backend reports nothing to a node that is gone.
      node.close()
      throw error
    })
  ctx.effect(() => () => server.close().then(() => {}, (error: unknown) => {
    ctx.logger.warn('dsh-superagent-node could not close its HTTP server: %s', String(error))
  }))
  // The port's own subscription to the backend ends with the node: a backend that reports an event after that must not
  // reach anybody.
  ctx.effect(() => () => node.close())
  // The outbox is drained on its own rhythm: the entries that are waiting go out as soon as the control plane answers
  // again, and the ones it refused for good are kept for the operator.
  const drain: ReturnType<typeof setInterval> = setInterval(() => {
    void host.drainOutbox().catch((error: unknown) => {
      ctx.logger.warn('superagent node could not drain its outbox: %s', String(error))
    })
  }, OUTBOX_DRAIN_INTERVAL_MS)
  drain.unref?.()
  ctx.effect(() => () => {
    clearInterval(drain)
    outbox.close()
  })
  ctx.logger.info(`dsh-superagent node listening on ${server.url}`)
}

/** How often the node hands the facts it is holding to the control plane again, in milliseconds. */
const OUTBOX_DRAIN_INTERVAL_MS = 5_000

/** How many entries the node kept because the control plane refused them for good. */
function deadLetterCount(outbox: NodeOutbox): number {
  try {
    return readdirSync(outbox.deadLetterPath).filter(name => name.endsWith('.json')).length
  } catch {
    return 0
  }
}
