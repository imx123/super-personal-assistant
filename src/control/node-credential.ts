/**
 * The connection credentials of the nodes this control plane talks to.
 *
 * Every node has a credential of its own: the secret the node expects on `/commands` and `/events`, and the secret the
 * control plane presents when it asks the node for something. One node's credential never opens another node, and the
 * operator's console token is not a node credential at all: the two live in different worlds and never stand in for one
 * another.
 *
 * The comparison is constant-time. A credential is compared as a whole, and a credential of a different length is
 * refused without a comparison at all — the length of a secret is not a secret, but the bytes are never read one by one
 * against a guess.
 */
import { timingSafeEqual } from 'node:crypto'

/** One node's own credential. */
export interface NodeCredential {
  /** The node the credential belongs to. */
  readonly nodeId: string
  /** The credential itself; it is never written to a log, a schema or a console page. */
  readonly token: string
}

/**
 * The node a presented credential belongs to, when it belongs to one of the given nodes.
 *
 * Every credential is compared, so the time the answer takes does not tell a caller which node it hit first. The answer
 * is the node's id or nothing at all: a credential is never revealed, not even to its own node.
 */
export function nodeOfCredential(entries: readonly NodeCredential[], presented: string): string | undefined {
  let found: string | undefined
  for (const entry of entries) {
    if (credentialMatches(presented, entry.token)) found = entry.nodeId
  }
  return found
}

/**
 * Whether a presented credential is the expected one.
 *
 * The comparison is constant-time whenever the two are the same length, and a credential of another length is refused
 * outright.
 */
export function credentialMatches(presented: string, expected: string): boolean {
  if (typeof presented !== 'string' || presented === '' || typeof expected !== 'string' || expected === '') return false
  const actual = Buffer.from(presented, 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  if (actual.length !== wanted.length) return false
  return timingSafeEqual(actual, wanted)
}
