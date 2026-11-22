/**
 * The delivery of the entries a node's outbox is holding.
 *
 * The outbox itself knows nothing about HTTP; this module is the half that does. It takes one entry and hands it to the
 * control plane, and it says honestly what happened: the control plane took it, it refused it for good, or the attempt
 * failed for a reason that may pass.
 *
 * **The credential is fetched again, never stored.** An entry carries the work and the identity of the Session that
 * produced it; the token that carries it is the Session's current one, and when that token is too old to refresh itself
 * the node asks the control plane to exchange **its own connection credential** for a fresh Session token. The node's
 * credential is never written down, never logged and never replayed as a Session token: it opens exactly one door, and
 * that door hands out an ordinary Worker token.
 *
 * **The generations travel with the work.** An entry remembers the Assignment it runs, the life of the Session that runs
 * it and the credential that Session held. The exchange names all three, so the control plane can check that the work
 * still belongs to the very life it was made for — a `0` is a generation of its own and is only right when the work
 * really is in generation `0`. An entry that carries none may not be exchanged at all: it cannot prove which life it
 * belongs to, so it is only asked whether the control plane already applied the very call, and it is kept for the
 * operator otherwise.
 *
 * **A refusal is final.** A `400` or a `403` from the control plane says the work was withdrawn, the Assignment was
 * replaced or the authority was revoked. That answer will not change, so the entry is kept for the operator instead of
 * being sent again and again. Everything else — a network that is down, a control plane that is restarting, a token that
 * expired — is a temporary failure, and the entry stays in the outbox with a bounded backoff until it goes out.
 */
import type { NodeOutbox, OutboxDelivery, OutboxDrainReport, OutboxEntry } from './outbox.ts'

/** The subset of `fetch` the drain uses; a test may answer without a real socket. */
export type OutboxFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string
  signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

/** How the drain is configured. */
export interface OutboxDrainOptions {
  /** The outbox that holds the entries. */
  readonly outbox: NodeOutbox
  /** The base URL of the control plane's API. */
  readonly baseUrl: string
  /** The node's own connection credential; it opens the exchange route and nothing else. */
  readonly nodeToken: string
  /** The token the Session may use right now, when it has one. */
  readonly tokenOf: (sessionId: string) => string | undefined
  /** The node's own id; the exchange request names it. */
  readonly nodeId: string
  /** The backend inside this node; the exchange request names it. */
  readonly backendId: string
  /** The transport; the global `fetch` by default. */
  readonly fetch?: OutboxFetch
  /** The clock of the drain's own facts. */
  readonly now?: () => string
  /**
   * How long one request may take before it is given up on, in milliseconds.
   *
   * A control plane that accepts the connection and never answers must not hold the node's own rhythm for ever: the entry
   * would wait for a reply that never comes, and the next report would never be sent either. The bound is generous,
   * because a slow answer is still an answer — but it is a bound.
   */
  readonly requestTimeoutMs?: number
}

/** The route a node asks for a fresh Session token on. */
const EXCHANGE_PATH = '/v1/nodes/token/exchange'
/** The route a node asks whether one report call was already applied on. */
const CONFIRM_PATH = '/v1/nodes/reports/confirm'
/** The route a node hands a durable terminal receipt of a Worker on. */
const RECEIPT_PATH = '/v1/nodes/receipts'

/** The default bound on one request of the drain, in milliseconds. */
export const DEFAULT_OUTBOX_REQUEST_TIMEOUT_MS = 15_000

/**
 * Hand every waiting entry of the outbox to the control plane.
 *
 * The entries go in the order they were produced, one at a time, and each one is settled before the next is tried: a
 * failure never loses the entries behind it.
 */
export async function drainNodeOutbox(options: OutboxDrainOptions): Promise<OutboxDrainReport> {
  return options.outbox.drain(entry => deliverEntry(options, entry))
}

/**
 * Hand one entry over.
 *
 * The Session's own token goes first. A `401` means it is too old to refresh itself — the very situation the exchange
 * exists for — so the node asks the control plane for a new one with its own credential and tries once more.
 *
 * A `401` is also the one answer that is **ambiguous**: the report may have been applied and the answer lost on the way
 * back. The node therefore asks the control plane whether it holds this very call — a read that applies nothing and hands
 * out nothing — before it gives the entry up.
 */
async function deliverEntry(options: OutboxDrainOptions, entry: OutboxEntry): Promise<OutboxDelivery> {
  // A terminal receipt is a fact about a Session that is already over: its Session token may be long gone, and the receipt
  // itself grants nothing. It therefore travels on the node's **own** connection credential, which is the one secret a node
  // always holds, and it asks for no token at all.
  if (entry.kind === 'worker_terminal_receipt') return deliverReceipt(options, entry)
  const token = options.tokenOf(entry.sessionId)
  if (token === undefined) {
    // The node does not know a token for that Session any more. The exchange is the only way to get one, and it is the
    // node's own credential that opens it.
    const exchanged = await exchangeToken(options, entry)
    if (!exchanged.ok) return refusalOfExchange(options, entry, exchanged)
    const answered = await send(options, exchanged.token, entry)
    return answerOf(options, entry, answered)
  }
  const answered = await send(options, token, entry)
  if (answered.ok) return { kind: 'delivered' }
  if (answered.status === 401) {
    // The token is too old. The node exchanges its own credential for a fresh one and tries once more; a second refusal
    // is a temporary failure, because the control plane may still be settling.
    const exchanged = await exchangeToken(options, entry)
    if (!exchanged.ok) return refusalOfExchange(options, entry, exchanged)
    const retry = await send(options, exchanged.token, entry)
    return answerOf(options, entry, retry)
  }
  return answerOf(options, entry, answered)
}

/**
 * Hand one terminal receipt over.
 *
 * The receipt travels on the node's own connection credential — the secret the control plane already holds for this node —
 * and on nothing else: it asks for no Session token, it grants no capability, and the control plane checks the work it
 * names against its own records before it applies anything.
 *
 * A refusal with a stable code is final: the work is stale, the receipt belongs to another machine or another body claims
 * the same identity. Everything else — a network that is down, a control plane that is restarting — is temporary, and the
 * entry stays in the outbox with a bounded backoff.
 */
async function deliverReceipt(options: OutboxDrainOptions, entry: OutboxEntry): Promise<OutboxDelivery> {
  if (options.nodeToken === '') {
    // The node holds no connection credential, so there is no door this receipt could ever go through. That will not
    // change by trying again, so the entry is kept for the operator instead of being retried for ever.
    return { kind: 'reject', reason: 'this node has no connection credential, so it cannot hand a terminal receipt over' }
  }
  const answered = await send(options, options.nodeToken, entry, RECEIPT_PATH)
  if (answered.ok) return { kind: 'delivered' }
  if (answered.status === 400 || answered.status === 403 || answered.status === 404 || answered.status === 409) {
    return { kind: 'reject', reason: await reasonOf(answered) }
  }
  return { kind: 'retry', reason: `the control plane answered ${answered.status}` }
}

/**
 * What one answer of the report route means.
 *
 * A `2xx` is a fact the control plane holds. A `400` or a `403` is a refusal that will not change: the work was
 * withdrawn, the Assignment was replaced or the authority was revoked, and the entry is kept for the operator. Everything
 * else — a `401` that no exchange could repair, a `5xx`, a network that is down — is temporary, and the entry stays.
 */
async function answerOf(options: OutboxDrainOptions, entry: OutboxEntry, answered: Answer): Promise<OutboxDelivery> {
  if (answered.ok) return { kind: 'delivered' }
  if (answered.status === 400 || answered.status === 403 || answered.status === 409) {
    return { kind: 'reject', reason: await reasonOf(answered) }
  }
  if (answered.status === 401) {
    // The answer was lost on the way back, or the credential is still too old. The control plane is asked whether it
    // holds this very call: a report it already applied may be let go, and a report it never saw may not.
    const confirmed = await confirmApplied(options, entry)
    if (confirmed === true) return { kind: 'delivered' }
    return { kind: 'retry', reason: `the control plane answered ${answered.status}` }
  }
  return { kind: 'retry', reason: `the control plane answered ${answered.status}` }
}

/**
 * What a refused exchange means for the entry.
 *
 * A refusal with a stable code is final: the Assignment was replaced, the authority was revoked or the work is not
 * there any more, and none of that changes by trying again. But the report may nevertheless have been applied before the
 * answer was lost, so the control plane is asked about the very call first — and only a refusal that really is about
 * another life of the work ends the entry.
 */
async function refusalOfExchange(options: OutboxDrainOptions, entry: OutboxEntry,
  refused: { permanent: boolean; reason: string }): Promise<OutboxDelivery> {
  if (refused.permanent) {
    const confirmed = await confirmApplied(options, entry)
    if (confirmed === true) return { kind: 'delivered' }
    return { kind: 'reject', reason: refused.reason }
  }
  return { kind: 'retry', reason: refused.reason }
}

/**
 * Ask the control plane whether it already applied this very report call.
 *
 * The question is about one call and one payload: the control plane compares the body the node sent with the ledger of
 * the reports that arrived from a node and answers with what it holds. Nothing is applied and no credential is handed
 * out, so the question may be asked about work that is over.
 *
 * The answer is `true` when the control plane holds the very same call with the very same payload, `false` when it does
 * not hold it at all, and `undefined` when the question could not be answered — which is not the same as a "no".
 */
async function confirmApplied(options: OutboxDrainOptions, entry: OutboxEntry): Promise<boolean | undefined> {
  if (options.nodeToken === '') return undefined
  const answer = await request(options, `${baseOf(options)}${CONFIRM_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${options.nodeToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      nodeId: options.nodeId,
      backendId: options.backendId,
      ticketId: entry.ticketId,
      assignmentId: entry.assignmentId,
      callKey: entry.callKey,
      body: entry.body,
    }),
  }).catch(() => undefined)
  if (answer === undefined) return undefined
  if (!answer.ok) return false
  const value = await parse(answer)
  const accepted = typeof value === 'object' && value !== null ? (value as { accepted?: unknown }).accepted : undefined
  return accepted === true
}

/** One answer of the control plane. */
interface Answer {
  readonly ok: boolean
  readonly status: number
  /** The body of the answer; read at most once, and never as a credential. */
  text(): Promise<string>
}

/**
 * Send one entry to the control plane.
 *
 * The identity of the original call travels with it, so the control plane recognises the replay as the very same call
 * and never applies the report twice. The body is the very body the first attempt carried: the report the control plane
 * applies is the report the node holds.
 *
 * The route may be named explicitly: a terminal receipt does not go to the route its entry remembers but to the one that
 * opens for the node's own connection credential.
 */
async function send(options: OutboxDrainOptions, token: string, entry: OutboxEntry, path?: string): Promise<Answer> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  headers['x-superagent-call-id'] = entry.callKey
  return request(options, `${baseOf(options)}${path ?? entry.path}`, {
    method: 'POST', headers, body: JSON.stringify(entry.body),
  })
}

/**
 * Ask the control plane for a fresh Session token of the entry's Session.
 *
 * The node proves which node it is with its own connection credential. The generations the node names are the ones the
 * entry carries: the Assignment it runs, the life of the Session and the credential the Session held. **All three are
 * always named, even when a number is `0`** — a `0` is a generation of its own — because the control plane checks every
 * one of them exactly and the exchange route is new: a request that leaves a number out says nothing about the life it
 * is about.
 *
 * An entry that carries **no** generations at all may not use this door: it cannot prove which life it belongs to, so it
 * is not exchanged at all. Such an entry may only be asked whether the control plane already applied the very call, and it
 * is kept for the operator otherwise.
 */
async function exchangeToken(options: OutboxDrainOptions, entry: OutboxEntry):
  Promise<{ ok: true; token: string }
    | { ok: false; permanent: boolean; reason: string }> {
  const generations = entry.generations
  if (generations === undefined) {
    return { ok: false, permanent: true,
      reason: 'the entry carries no generations, so the control plane may not renew a credential for it' }
  }
  let answer: Answer
  try {
    answer = await request(options, `${baseOf(options)}${EXCHANGE_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${options.nodeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        nodeId: options.nodeId,
        backendId: options.backendId,
        ticketId: entry.ticketId,
        assignmentId: entry.assignmentId,
        controlSessionId: entry.sessionId,
        assignmentEpoch: generations.assignmentEpoch,
        sessionLifecycleEpoch: generations.sessionLifecycleEpoch,
        toolTokenVersion: generations.toolTokenVersion,
      }),
    })
  } catch (error) {
    return { ok: false, permanent: false, reason: error instanceof Error ? error.message : String(error) }
  }
  if (answer.ok) {
    const value = await parse(answer)
    const token = typeof value === 'object' && value !== null ? (value as { token?: unknown }).token : undefined
    if (typeof token !== 'string' || token === '') {
      return { ok: false, permanent: false, reason: 'the control plane did not return a Session token' }
    }
    return { ok: true, token }
  }
  // A refusal with a stable code is final: the work was withdrawn, the Assignment was replaced or the authority was
  // revoked. A request the control plane calls malformed is final as well — it will not become well-formed by asking
  // again. Anything else may pass.
  const value = await parse(answer)
  const code = typeof value === 'object' && value !== null ? (value as { code?: unknown }).code : undefined
  const permanent = answer.status === 400 || answer.status === 403 || answer.status === 404 || answer.status === 409
  const reason = typeof value === 'object' && value !== null ? (value as { error?: unknown }).error : undefined
  return { ok: false, permanent,
    reason: typeof reason === 'string' && reason !== ''
      ? reason
      : `the exchange was refused with HTTP ${answer.status}${typeof code === 'string' ? ` (${code})` : ''}` }
}

/** The base URL of the control plane, without a trailing slash. */
function baseOf(options: OutboxDrainOptions): string {
  return options.baseUrl.replace(/\/+$/, '')
}

/**
 * One request under a deadline.
 *
 * The control plane may accept the connection and never answer; the request is then given up on and the entry waits for
 * the next attempt. The abort reaches the transport itself, so a real socket is closed instead of being held open.
 */
async function request(options: OutboxDrainOptions, url: string,
  init: { method: string; headers: Record<string, string>; body?: string }): Promise<Answer> {
  const fetchImpl: OutboxFetch = options.fetch
    ?? ((target: string, requestInit: { method: string; headers: Record<string, string>; body?: string;
      signal?: AbortSignal }) => fetch(target, requestInit))
  const timeoutMs = Number.isFinite(options.requestTimeoutMs) && (options.requestTimeoutMs ?? 0) > 0
    ? options.requestTimeoutMs! : DEFAULT_OUTBOX_REQUEST_TIMEOUT_MS
  const controller = new AbortController()
  let failDeadline: (reason: Error) => void = () => { /* the promise replaces it right away */ }
  const deadline = new Promise<never>((_, reject) => { failDeadline = reject })
  const timer = setTimeout(() => {
    controller.abort()
    failDeadline(new Error(`the control plane did not answer within ${timeoutMs} ms`))
  }, timeoutMs)
  timer.unref?.()
  try {
    return await Promise.race([fetchImpl(url, { ...init, signal: controller.signal }), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** The reason a refusal carries, read from its body. */
async function reasonOf(answer: Answer): Promise<string> {
  const value = await parse(answer)
  const error = typeof value === 'object' && value !== null ? (value as { error?: unknown }).error : undefined
  const code = typeof value === 'object' && value !== null ? (value as { code?: unknown }).code : undefined
  const parts: string[] = []
  if (typeof error === 'string' && error !== '') parts.push(error)
  if (typeof code === 'string' && code !== '') parts.push(`(${code})`)
  if (parts.length === 0) parts.push(`the control plane answered ${answer.status}`)
  return parts.join(' ')
}

/** Parse one answer body as JSON; a body that is not JSON carries no reason. */
async function parse(answer: Answer): Promise<unknown> {
  const text = await answer.text().catch(() => '')
  if (text === '') return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return {}
  }
}
