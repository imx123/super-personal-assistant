/**
 * Standalone execution-node entry point.
 *
 * It hosts a `FakeNode` behind the node's HTTP API: the protocol shell without a real backend, for a protocol test or a
 * deployment that has no DSH profile yet. The live DSH node starts through `src/node/plugin.ts`, and it is the only entry
 * that runs a real backend.
 *
 * The in-memory backend adapter is not a drop-in for this node: its receipt, its tool facts and its report behaviour are
 * the adapter's own and differ from the fake's, so swapping them here would silently change what `pnpm node` does. This
 * entry therefore keeps the fake it always hosted, until a deliberate test launch mode replaces it.
 */
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { FakeNode } from './fake-node.ts'
import { startNodeHttpServer } from './http-server.ts'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

function port(): number {
  const value = process.env.SUPERAGENT_NODE_PORT
  if (value === undefined || value === '') return 0
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('SUPERAGENT_NODE_PORT is invalid')
  return port
}

async function main(): Promise<void> {
  const token = required('SUPERAGENT_NODE_TOKEN')
  const nodeId = process.env.SUPERAGENT_NODE_ID ?? 'local'
  const root = resolve(process.env.SUPERAGENT_NODE_ROOT ?? join(process.cwd(), '.superagent-node'))
  const host = process.env.SUPERAGENT_NODE_HOST ?? '127.0.0.1'
  mkdirSync(root, { recursive: true, mode: 0o700 })

  // The node itself: the in-process fake that answers every command of the protocol without a model, a tool or a real
  // backend behind it. It reports the capabilities it really has, so the control plane may offer an action it can carry
  // out and refuses one it cannot.
  const node = new FakeNode({ nodeId, root })
  const server = await startNodeHttpServer({ node, token, host, port: port() })

  const stop = async () => {
    await server.close().catch(() => {})
  }
  process.once('SIGINT', () => { void stop().then(() => process.exit(0)) })
  process.once('SIGTERM', () => { void stop().then(() => process.exit(0)) })
  process.stdout.write(`superagent node ${nodeId} listening on ${server.url}\n`)
  await new Promise<void>(() => {})
}

main().catch(error => {
  process.stderr.write(`superagent node failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
