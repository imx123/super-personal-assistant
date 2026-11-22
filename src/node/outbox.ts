/**
 * The node's own durable outbox: the facts a node produced while the control plane was not there.
 *
 * A node has no business database of its own. What it does have is a directory of its own, and this module is the one
 * thing that writes into it: a report the node could not hand over is written down as a file, and the file is the
 * promise that the report is not lost. The control plane's own ledger decides what happens to the report once it
 * arrives; this side only guarantees that it arrives exactly once, or that it is kept for a person to look at.
 *
 * **The file is the truth, not the memory.** Every entry is published with a temporary file and an atomic rename, so a
 * crash in the middle of a write leaves either the old entry or the new one — never half of either. A restart reads the
 * directory again and finds every entry that was really published.
 *
 * **The delivery key is derived from the original call.** The same call that was written down once is written down once:
 * the key is a digest of the node, the Ticket, the Assignment and the call's own id, so a retry of the same call is the
 * same entry and never a second one. The key is also the file name, and it is a digest, so the name can never escape the
 * outbox directory.
 *
 * **No credential is ever written down.** An entry carries the work and the identity of the Session that produced it; the
 * token that would carry it is fetched again when the entry goes out, and a node that cannot get one asks the control
 * plane to exchange its own connection credential for a fresh Session token. The outbox therefore never holds a secret,
 * and the audit trail it writes never carries one either.
 *
 * **A refusal is final, a failure is not.** The control plane answers a permanent refusal (the work was withdrawn, the
 * Assignment was replaced, the authority was revoked) with a code that will not change, and the entry is moved to
 * `dead-letter/` for the operator. Everything else — a network that is down, a control plane that is restarting, a
 * token that expired — is a temporary failure, and the entry stays in the outbox with a bounded backoff until it goes
 * out. A temporary failure has no bound of its own: a control plane that is away for a day must not turn every report of
 * that day into a dead letter.
 *
 * **One entry is on the wire at a time.** A claim is the outbox's own single flight: the direct attempt of a report and
 * the drain that runs on the node's own rhythm both claim the entry they send, so the same fact is never on the wire
 * twice at the same time.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync,
  unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import type { WorkerGenerations } from '../shared/protocol.ts'

/**
 * The kinds of work the outbox carries.
 *
 * A Worker report is a fact about the work; a Worker terminal receipt is a fact about the end of the work. Both are facts
 * that must not be lost when the control plane is not there, and both are handed over the same way: written down first,
 * then sent, then settled.
 */
export type OutboxKind = 'worker_report' | 'worker_terminal_receipt'

/**
 * What one entry of the outbox carries.
 *
 * The body is the request the node would have sent, without its credential: the report itself, the files it names and
 * the ids that tie it to its own work. The path says which route it belongs to, so a new kind of work does not need a new
 * transport here.
 */
export interface OutboxDraft {
  /** What kind of work this is. */
  readonly kind: OutboxKind
  /** The route of the control plane's API the entry belongs to. */
  readonly path: string
  /** The body of the request, without any credential. */
  readonly body: Record<string, unknown>
  /** The control-plane Session that produced the work. */
  readonly sessionId: string
  /** The Ticket the work is about. */
  readonly ticketId: string
  /** The Assignment the work is about. */
  readonly assignmentId: string
  /** The backend inside this node that runs the Session. */
  readonly backendId: string
  /** The id of the original call; the same call is always the same entry. */
  readonly callKey: string
  /**
   * The generations of the work, as the control plane counted them when it dispatched it.
   *
   * They are three numbers, never a credential: the Assignment the work runs, the life of the Session that runs it and
   * the credential that Session held. An entry that carries them may be delivered after the credential was rotated, and
   * the control plane still knows which work it is a fact about.
   */
  readonly generations?: WorkerGenerations
}

/** One entry of the outbox, as it is written down. */
export interface OutboxEntry extends OutboxDraft {
  /** The stable delivery key: the digest the file is named after. */
  readonly key: string
  /** The node that owns the entry. */
  readonly nodeId: string
  /** When the entry was published, as an ISO 8601 timestamp. */
  readonly createdAt: string
  /** How many times the entry was tried. */
  readonly attempts: number
  /** When the entry may be tried again, in epoch milliseconds. */
  readonly nextAttemptAt: number
}

/** What one attempt to hand an entry over ended with. */
export type OutboxDelivery =
  /** The control plane took the entry. It is gone from the outbox. */
  | { readonly kind: 'delivered' }
  /** The attempt failed for a reason that may pass. The entry stays and is tried again later. */
  | { readonly kind: 'retry'; readonly reason: string }
  /** The control plane refused the entry for good. The entry is kept for the operator. */
  | { readonly kind: 'reject'; readonly reason: string }

/** What the outbox did, told to its owner. It never carries the body of an entry. */
export interface OutboxAudit {
  /** When it happened, as an ISO 8601 timestamp. */
  readonly at: string
  /** The delivery key of the entry. */
  readonly key: string
  /** The node that owns the entry. */
  readonly nodeId: string
  /** What kind of work the entry was. */
  readonly kind: OutboxKind
  /** The Ticket the entry is about. */
  readonly ticketId: string
  /** The Assignment the entry is about. */
  readonly assignmentId: string
  /** What happened. */
  readonly event: 'enqueued' | 'delivered' | 'retry' | 'dead-letter'
  /** How many times the entry had been tried. */
  readonly attempts: number
  /** Why it happened, when there is something to say. */
  readonly reason?: string
}

/** What one drain of the outbox did. */
export interface OutboxDrainReport {
  /** How many entries the drain looked at. */
  readonly checked: number
  /** How many entries the control plane took. */
  readonly delivered: number
  /** How many entries are still waiting. */
  readonly pending: number
  /** How many entries were moved to the dead-letter directory. */
  readonly deadLettered: number
}

/** How the outbox is configured. */
export interface NodeOutboxOptions {
  /** The node's own data directory; the outbox lives in `<dataDir>/outbox`. */
  readonly dataDir: string
  /** The node's own id; it names the entries and the audit records. */
  readonly nodeId: string
  /** How many times one entry is tried before it is kept for the operator. */
  readonly maxAttempts?: number
  /** The first wait between two attempts, in milliseconds. */
  readonly retryDelayMs?: number
  /** The largest wait between two attempts, in milliseconds. */
  readonly maxRetryDelayMs?: number
  /** The clock of the outbox's own facts. */
  readonly now?: () => number
  /** Told about every state change. The record never carries a credential. */
  readonly onAudit?: (audit: OutboxAudit) => void
}

/**
 * How many times one entry is tried before it is kept for the operator.
 *
 * There is no bound by default: a control plane that is away for a day must not turn every report of that day into a dead
 * letter. A **temporary** failure is not a refusal, and a refusal is the only thing that ends an entry for good. A
 * deployment that wants a bound configures one — a test does, and so may an operator who prefers to look at what piled up.
 */
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = Number.POSITIVE_INFINITY
/** The first wait between two attempts, in milliseconds. */
export const DEFAULT_OUTBOX_RETRY_DELAY_MS = 2_000
/** The largest wait between two attempts, in milliseconds. */
export const DEFAULT_OUTBOX_MAX_RETRY_DELAY_MS = 60_000
/** The name of the directory the refused entries are kept in. */
export const OUTBOX_DEAD_LETTER_DIR = 'dead-letter'

/** The name of the directory the pending entries live in, below the node's own data directory. */
export const OUTBOX_DIR_NAME = 'outbox'

/** The file name of one entry: a digest and nothing else, so the name can never leave the directory. */
const ENTRY_NAME = /^[0-9a-f]{32}\.json$/

/**
 * The generations of one entry, when it carries them.
 *
 * All three numbers must be there and must be whole: an entry that carries half of them proves nothing, and the node
 * that reads it may not fill the rest in from what it happens to know now.
 */
function generationsOf(value: unknown): WorkerGenerations | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const generations = value as Partial<WorkerGenerations>
  if (!Number.isSafeInteger(generations.assignmentEpoch) || (generations.assignmentEpoch ?? -1) < 0) return undefined
  if (!Number.isSafeInteger(generations.sessionLifecycleEpoch) || (generations.sessionLifecycleEpoch ?? -1) < 0) return undefined
  if (!Number.isSafeInteger(generations.toolTokenVersion) || (generations.toolTokenVersion ?? -1) < 0) return undefined
  return {
    assignmentEpoch: generations.assignmentEpoch as number,
    sessionLifecycleEpoch: generations.sessionLifecycleEpoch as number,
    toolTokenVersion: generations.toolTokenVersion as number,
  }
}

/**
 * The delivery key of one call.
 *
 * The key is a digest of the node, the Ticket, the Assignment and the id of the original call. The same call always
 * produces the same key — on this node and after a restart — and two different calls never share one, so the outbox
 * holds one entry per call and a replay of that call is that entry.
 */
export function outboxDeliveryKey(nodeId: string, ticketId: string, assignmentId: string, callKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([nodeId, ticketId, assignmentId, callKey]))
    .digest('hex')
    .slice(0, 32)
}

/**
 * The node's durable outbox.
 *
 * The class owns the files and nothing else: it publishes an entry, hands the pending entries back in order, and
 * settles each entry after a delivery attempt. The transport is the caller's, so the module stays free of any knowledge
 * about HTTP, about tokens or about the control plane's API.
 */
export class NodeOutbox {
  /** The directory the pending entries live in. */
  private readonly directory: string
  /** The directory the refused entries are kept in. */
  private readonly deadLetterDirectory: string
  /** The node that owns the entries. */
  private readonly nodeId: string
  /** How many times one entry is tried before it is kept for the operator. */
  private readonly maxAttempts: number
  /** The first wait between two attempts, in milliseconds. */
  private readonly retryDelayMs: number
  /** The largest wait between two attempts, in milliseconds. */
  private readonly maxRetryDelayMs: number
  /** The clock of the outbox's own facts. */
  private readonly now: () => number
  /** Told about every state change. */
  private readonly onAudit?: (audit: OutboxAudit) => void
  /** The drain that is running, so a second caller waits for the first one instead of starting a second. */
  private draining?: Promise<OutboxDrainReport>
  /**
   * The entries somebody is sending right now.
   *
   * A claim is the outbox's own single flight for one entry: the entry is still on disk, but the drain skips it while the
   * claim holds. The direct attempt of a report and the drain that runs on the node's own rhythm therefore never send the
   * same entry twice — the very thing that would make one report two facts.
   */
  private readonly claims = new Set<string>()
  /** Whether the outbox is closed; nothing is written after that. */
  private closed = false

  constructor(options: NodeOutboxOptions) {
    if (!options.nodeId) throw new Error('A node id is required')
    if (!options.dataDir) throw new Error('A node data directory is required')
    this.nodeId = options.nodeId
    this.directory = resolve(join(resolve(options.dataDir), OUTBOX_DIR_NAME))
    this.deadLetterDirectory = join(this.directory, OUTBOX_DEAD_LETTER_DIR)
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS)
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_OUTBOX_RETRY_DELAY_MS)
    this.maxRetryDelayMs = Math.max(this.retryDelayMs, options.maxRetryDelayMs ?? DEFAULT_OUTBOX_MAX_RETRY_DELAY_MS)
    this.now = options.now ?? (() => Date.now())
    this.onAudit = options.onAudit
    mkdirSync(this.deadLetterDirectory, { recursive: true, mode: 0o700 })
  }

  /** The directory the pending entries live in. */
  get path(): string {
    return this.directory
  }

  /** The directory the refused entries are kept in. */
  get deadLetterPath(): string {
    return this.deadLetterDirectory
  }

  /**
   * Write one entry down, and return its delivery key.
   *
   * The same call is the same entry: a second `enqueue` of a key that is already there replaces the file with the
   * freshly made one, so a retry of the original call never leaves two entries behind. The write is atomic, so the
   * entry is either fully there or not there at all.
   */
  enqueue(draft: OutboxDraft): string {
    const key = outboxDeliveryKey(this.nodeId, draft.ticketId, draft.assignmentId, draft.callKey)
    if (this.closed) return key
    const entry: OutboxEntry = { ...draft, key, nodeId: this.nodeId, createdAt: this.isoNow(), attempts: 0,
      nextAttemptAt: 0 }
    this.writeAtomic(join(this.directory, `${key}.json`), JSON.stringify(entry))
    this.audit(entry, 'enqueued')
    return key
  }

  /**
   * The entry of one delivery key, when the outbox still holds it.
   *
   * It is the same entry the drain would hand over, read from the file: the file is the truth and not the memory.
   */
  entry(key: string): OutboxEntry | undefined {
    if (this.closed) return undefined
    return this.readEntry(join(this.directory, `${key}.json`))
  }

  /**
   * Claim one entry for a send that is about to happen.
   *
   * The claim is what keeps the direct attempt and the drain apart: the entry stays on disk, but the drain skips it
   * while the claim holds. A claim that was already taken is refused, so two senders never hold the same entry.
   */
  claim(key: string): OutboxEntry | undefined {
    if (this.closed) return undefined
    if (this.claims.has(key)) return undefined
    const entry = this.entry(key)
    if (entry === undefined) return undefined
    this.claims.add(key)
    return entry
  }

  /** Release a claim: the entry stays and the drain may try it again. */
  release(key: string): void {
    this.claims.delete(key)
  }

  /**
   * Acknowledge one entry: the control plane took it, and it is gone from the outbox.
   *
   * The claim is released with it, so a later drain never waits for a sender that is not there any more.
   */
  acknowledge(key: string): void {
    this.claims.delete(key)
    const entry = this.entry(key)
    if (entry === undefined) return
    this.remove(entry)
    this.audit(entry, 'delivered')
  }

  /**
   * Keep an entry that will never go out, and say so.
   *
   * The reason is written beside it, so the operator can see what was never delivered. The claim is released with it.
   */
  deadLetterEntry(key: string, reason: string): void {
    this.claims.delete(key)
    const entry = this.entry(key)
    if (entry === undefined) return
    this.deadLetter(entry, reason)
  }

  /**
   * Note that an attempt failed for a reason that may pass, and wait before the next one.
   *
   * The entry stays exactly where it is: it is durable, it is honest about how often it was tried, and the wait before
   * the next try grows and is bounded.
   */
  postpone(key: string, reason: string): void {
    this.claims.delete(key)
    const entry = this.entry(key)
    if (entry === undefined) return
    const attempts = entry.attempts + 1
    this.writeAtomic(join(this.directory, `${entry.key}.json`), JSON.stringify({
      ...entry, attempts, nextAttemptAt: this.now() + this.delayOf(attempts),
    }))
    this.audit({ ...entry, attempts }, 'retry', reason)
  }

  /**
   * The entries that are still waiting, oldest first.
   *
   * The order is the order the work was produced in, so a report that was made first is handed over first. A file that
   * cannot be read is not an entry: it is moved aside, because a half-written file that survived a crash must never
   * block the entries behind it.
   */
  pending(): OutboxEntry[] {
    if (this.closed) return []
    const entries: OutboxEntry[] = []
    let names: string[]
    try {
      names = readdirSync(this.directory)
    } catch {
      return []
    }
    for (const name of names) {
      if (!ENTRY_NAME.test(name)) continue
      const entry = this.readEntry(join(this.directory, name))
      if (entry === undefined) continue
      entries.push(entry)
    }
    entries.sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
    })
    return entries
  }

  /**
   * Hand every waiting entry over, one at a time.
   *
   * Only one drain runs at a time: a second caller waits for the running one instead of sending the same entry twice.
   * The entries are handed over in order, and each one is settled before the next is tried, so a failure never loses
   * the entries behind it.
   */
  async drain(deliver: (entry: OutboxEntry) => Promise<OutboxDelivery>): Promise<OutboxDrainReport> {
    const running = this.draining
    if (running !== undefined) return running
    const work = this.runDrain(deliver).finally(() => { this.draining = undefined })
    this.draining = work
    return work
  }

  /** The drain itself, without the single flight. */
  private async runDrain(deliver: (entry: OutboxEntry) => Promise<OutboxDelivery>): Promise<OutboxDrainReport> {
    // The counts are accumulated in a plain object and handed out at the end: the report itself is readonly, and a
    // counter that may not be touched is not a counter.
    const counts = { checked: 0, delivered: 0, pending: 0, deadLettered: 0 }
    if (this.closed) return { ...counts }
    for (const entry of this.pending()) {
      if (this.closed) break
      if (entry.nextAttemptAt > this.now()) { counts.pending += 1; continue }
      // The entry is claimed for this attempt: nobody else may send it while it is on the wire, and the direct attempt of
      // a report and this drain therefore never put the same fact on the wire twice.
      if (this.claim(entry.key) === undefined) { counts.pending += 1; continue }
      counts.checked += 1
      let outcome: OutboxDelivery
      try {
        outcome = await deliver(entry)
      } catch (error) {
        outcome = { kind: 'retry', reason: error instanceof Error ? error.message : String(error) }
      }
      if (outcome.kind === 'delivered') {
        this.remove(entry)
        counts.delivered += 1
        this.audit(entry, 'delivered')
        continue
      }
      if (outcome.kind === 'reject') {
        this.deadLetter(entry, outcome.reason)
        counts.deadLettered += 1
        continue
      }
      // A temporary failure: the entry stays, with a bounded wait before the next try.
      const attempts = entry.attempts + 1
      if (attempts >= this.maxAttempts) {
        this.deadLetter(entry, `the entry was tried ${attempts} times without success: ${outcome.reason}`)
        counts.deadLettered += 1
        continue
      }
      this.writeAtomic(join(this.directory, `${entry.key}.json`), JSON.stringify({
        ...entry, attempts, nextAttemptAt: this.now() + this.delayOf(attempts),
      }))
      this.claims.delete(entry.key)
      counts.pending += 1
      this.audit({ ...entry, attempts }, 'retry', outcome.reason)
    }
    return { ...counts }
  }

  /**
   * The wait before the next try of an entry.
   *
   * The wait doubles with every failure and is capped, so a control plane that stays away does not make the node come
   * back later and later: it comes back on a steady rhythm.
   */
  private delayOf(attempts: number): number {
    const delay = this.retryDelayMs * 2 ** Math.max(0, attempts - 1)
    return Math.min(delay, this.maxRetryDelayMs)
  }

  /** Remove an entry the control plane took. */
  private remove(entry: OutboxEntry): void {
    this.claims.delete(entry.key)
    try {
      unlinkSync(join(this.directory, `${entry.key}.json`))
    } catch {
      // A file that is already gone is the outcome the caller wanted anyway.
    }
  }

  /**
   * Keep an entry that will never go out, and say so.
   *
   * The file is moved into the dead-letter directory and the reason is written beside it. The body travels with it, so
   * the operator can see what was never delivered — but the audit record the node writes never carries it, and no
   * credential ever reaches either place.
   */
  private deadLetter(entry: OutboxEntry, reason: string): void {
    const record = { ...entry, deadLetteredAt: this.isoNow(), reason }
    this.writeAtomic(join(this.deadLetterDirectory, `${entry.key}.json`), JSON.stringify(record))
    this.remove(entry)
    this.audit(entry, 'dead-letter', reason)
  }

  /** Read one entry, or undefined when the file is not an entry this outbox wrote. */
  private readEntry(path: string): OutboxEntry | undefined {
    let raw: string
    try {
      raw = readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      // A file that is not JSON is a half-written entry that survived a crash: it is kept aside, never delivered.
      this.quarantine(path)
      return undefined
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.quarantine(path)
      return undefined
    }
    const value = parsed as Partial<OutboxEntry>
    if (typeof value.key !== 'string' || !ENTRY_NAME.test(`${value.key}.json`)) {
      this.quarantine(path)
      return undefined
    }
    if (typeof value.sessionId !== 'string' || typeof value.ticketId !== 'string'
      || typeof value.assignmentId !== 'string' || typeof value.callKey !== 'string') {
      this.quarantine(path)
      return undefined
    }
    const generations = generationsOf(value.generations)
    return {
      kind: value.kind === 'worker_terminal_receipt' ? 'worker_terminal_receipt' : 'worker_report',
      path: typeof value.path === 'string' ? value.path : '',
      body: typeof value.body === 'object' && value.body !== null && !Array.isArray(value.body)
        ? value.body as Record<string, unknown> : {},
      sessionId: value.sessionId,
      ticketId: value.ticketId,
      assignmentId: value.assignmentId,
      backendId: typeof value.backendId === 'string' ? value.backendId : '',
      callKey: value.callKey,
      ...(generations === undefined ? {} : { generations }),
      key: value.key,
      nodeId: typeof value.nodeId === 'string' ? value.nodeId : this.nodeId,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
      attempts: typeof value.attempts === 'number' && Number.isSafeInteger(value.attempts) ? value.attempts : 0,
      nextAttemptAt: typeof value.nextAttemptAt === 'number' && Number.isFinite(value.nextAttemptAt)
        ? value.nextAttemptAt : 0,
    }
  }

  /** Move a file this outbox cannot read out of the way, so it never blocks the entries behind it. */
  private quarantine(path: string): void {
    const target = join(this.deadLetterDirectory, `unreadable-${randomUUID()}.json`)
    try {
      renameSync(path, target)
    } catch {
      try { rmSync(path, { force: true }) } catch { /* the file stays; it is read again next time */ }
    }
  }

  /**
   * Write a file down, atomically.
   *
   * The content goes into a temporary file of its own, is flushed, and is then renamed onto the target: a reader either
   * sees the old file or the new one, never a half-written mixture of the two.
   */
  private writeAtomic(target: string, content: string): void {
    const temporary = `${target}.${randomUUID()}.tmp`
    let handle: number | undefined
    try {
      handle = openSync(temporary, 'wx', 0o600)
      writeFileSync(handle, content, 'utf8')
      fsyncSync(handle)
      closeSync(handle)
      handle = undefined
      renameSync(temporary, target)
    } catch (error) {
      if (handle !== undefined) { try { closeSync(handle) } catch { /* the handle is already gone */ } }
      try { rmSync(temporary, { force: true }) } catch { /* the temporary file is already gone */ }
      throw error
    }
  }

  /** Tell the owner about one state change. */
  private audit(entry: OutboxEntry, event: OutboxAudit['event'], reason?: string): void {
    if (this.onAudit === undefined) return
    try {
      this.onAudit({
        at: this.isoNow(),
        key: entry.key,
        nodeId: entry.nodeId,
        kind: entry.kind,
        ticketId: entry.ticketId,
        assignmentId: entry.assignmentId,
        event,
        attempts: entry.attempts,
        ...(reason === undefined ? {} : { reason }),
      })
    } catch {
      // A broken listener must not fail the write that produced the fact.
    }
  }

  /** The clock of the outbox's own facts, as an ISO 8601 timestamp. */
  private isoNow(): string {
    return new Date(this.now()).toISOString()
  }

  /** Whether the outbox holds anything at all. */
  get isEmpty(): boolean {
    return !existsSync(this.directory) || this.pending().length === 0
  }

  /** Close the outbox; nothing is written after that. */
  close(): void {
    this.closed = true
  }
}
