/**
 * The downlink of the reviewed memories: the manifest a device reconciles against, and the bodies it asks for.
 *
 * This is the read-only projection of the long-term memory for one device, and it is the other half of the ingress of
 * ADR-A03: the device sends its candidates up, and it pulls the memories that were really reviewed down.
 *
 * **Only what is in force is here.** The projection reads the `active` rows of `long_term_memories` and nothing else. A
 * proposal that waits in the queue is not a memory, a memory that was replaced is not one any more, and a memory the
 * person deleted is not there at all — it left no tombstone behind, so nothing here could ever bring it back.
 *
 * **The scope is the server's own answer.** The caller hands this module the scopes the device may read, and the control
 * plane derives them from the device's own identity and from the records of the work it really does. A device never
 * names a scope, and this module never asks which scope it may read.
 *
 * **The snapshot is the version of that projection.** It is a digest over the device, the scopes it may read and the
 * ordered list of the memories it may read with their fingerprints. Every request after the first carries it, and the
 * control plane recomputes it in the very transaction that serves the request: a projection that changed in between is a
 * conflict, and the device starts the round again with a fresh manifest. Nothing is written down to keep a snapshot
 * alive — it is a fact about the data, so a restart of the control plane does not change it and a deletion does.
 *
 * **A page is a page.** The manifest is ordered by the memory id in binary order and every page is bounded. A device
 * that wants more asks for the next page with the id of the last entry it received. The order is the server's own, so
 * the order a device asks for is never believed, and a body that is not in the projection is never handed out.
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { scopeKey, type MemoryScope, type MemoryScopeType } from './memory-scope.ts'

/** The version of the snapshot this control plane speaks. */
export const MEMORY_DOWNLINK_VERSION = 1

/** The most entries one page of the manifest may hold. */
export const MEMORY_MANIFEST_PAGE_LIMIT = 256

/** The most bodies one request may ask for. */
export const MEMORY_BODY_BATCH_LIMIT = 64

/** The longest memory id one request may carry. */
export const MEMORY_ID_LIMIT = 128

/** The longest snapshot one request may carry. */
export const MEMORY_SNAPSHOT_LIMIT = 128

/** How many rows one read of the projection holds at a time, so a round never holds the whole view in memory. */
const CHUNK = 512

/** One memory of the manifest: what a device reconciles against. */
export interface MemoryManifestEntry {
  /** The stable id of the memory. */
  readonly memoryId: string
  /** The fingerprint of its body; the device uses it to know which body it still has. */
  readonly fingerprint: string
  /** The kind of scope the memory belongs to. */
  readonly scopeType: MemoryScopeType
  /** The id of that scope. */
  readonly scopeId: string
}

/** One memory of the body batch: the words themselves. */
export interface MemoryBodyRecord extends MemoryManifestEntry {
  /** The body of the memory, as the control plane wrote it down. */
  readonly content: string
}

/** One page of the manifest. */
export interface MemoryManifestPage {
  /** The version of the view this page belongs to. */
  readonly snapshot: string
  /** The entries of this page, in the server's own order. */
  readonly entries: readonly MemoryManifestEntry[]
  /** The id of the last entry, when a further page follows this one. */
  readonly nextAfter?: string
}

/** One batch of bodies. */
export interface MemoryBodyBatch {
  /** The version of the view these bodies belong to. */
  readonly snapshot: string
  /** The bodies themselves, in the server's own order. */
  readonly records: readonly MemoryBodyRecord[]
}

/** Why a downlink request was refused. */
export type MemoryDownlinkCode =
  | 'invalid_request'
  | 'node_not_android'
  | 'snapshot_changed'
  | 'memory_not_found'

/** The answer of a manifest request. */
export type MemoryManifestOutcome =
  | { readonly ok: true; readonly page: MemoryManifestPage }
  | { readonly ok: false; readonly code: MemoryDownlinkCode; readonly reason: string }

/** The answer of a body request. */
export type MemoryBodyOutcome =
  | { readonly ok: true; readonly batch: MemoryBodyBatch }
  | { readonly ok: false; readonly code: MemoryDownlinkCode; readonly reason: string }

/** The clause that holds the scopes a reader may read, and no other. */
function scopeClauseOf(scopes: readonly MemoryScope[]): { readonly sql: string; readonly params: SQLInputValue[] } {
  if (scopes.length === 0) return { sql: '1 = 0', params: [] }
  const values = scopes.map(() => '(?, ?)').join(', ')
  const params: SQLInputValue[] = []
  for (const scope of scopes) params.push(scope.scopeType, scope.scopeId)
  return { sql: `(scope_type, scope_id) IN (VALUES ${values})`, params }
}

/** The keys of the scopes a reader may read, in one order whatever order they were given in. */
function scopeKeysOf(scopes: readonly MemoryScope[]): string[] {
  return scopes.map(scope => scopeKey(scope)).sort()
}

/**
 * The downlink of one control plane.
 *
 * It reads the long-term memory of the control plane it belongs to and hands out what one device may read of it. It
 * writes nothing, starts no Session and calls no model: the only thing it does is read the rows of the memory table and
 * say which of them the device may have.
 */
export class MemoryDownlink {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * The manifest of the memories one device may read.
   *
   * The first request of a round carries neither a snapshot nor a cursor: it names the whole view and hands out its
   * first page. Every request after that carries the snapshot of that view and the id of the last entry it received, and
   * it is answered with the page that follows — or with a conflict when the view changed in between.
   *
   * **The cursor and the snapshot travel together.** A cursor alone names a place in a view the server cannot check, and
   * a snapshot alone names no page at all, so neither is a request this door answers.
   */
  manifest(nodeId: string, scopes: readonly MemoryScope[], snapshot: string | undefined,
    after: string | undefined): MemoryManifestOutcome {
    if (snapshot === undefined && after !== undefined) {
      return { ok: false, code: 'invalid_request',
        reason: 'A page of the manifest travels with the snapshot it belongs to' }
    }
    if (snapshot !== undefined && after === undefined) {
      return { ok: false, code: 'invalid_request',
        reason: 'A page of the manifest names the entry it continues after' }
    }
    const current = this.snapshotOf(nodeId, scopes)
    if (snapshot !== undefined && snapshot !== current) {
      // The view changed between the two requests: the page would be a page of a world that is not there any more. The
      // device is told to read the whole manifest again rather than to reconcile against a half-truth.
      return { ok: false, code: 'snapshot_changed',
        reason: 'The view of the memories changed; read the whole manifest again' }
    }
    if (after !== undefined && !this.holds(scopes, after)) {
      // The cursor names an entry of the view. One that names nothing is a guess, and a guess is refused like any other
      // malformed request: the answer never says whether the id it guessed was ever a memory.
      return { ok: false, code: 'invalid_request', reason: 'The manifest does not continue after such an entry' }
    }
    const page = this.pageOf(scopes, after)
    return {
      ok: true,
      page: {
        snapshot: current,
        entries: page.entries,
        ...(page.nextAfter === undefined ? {} : { nextAfter: page.nextAfter }),
      },
    }
  }

  /**
   * The bodies of the memories one device may read.
   *
   * The request names the snapshot the bodies are wanted for and the ids it wants. The whole batch is answered or none
   * of it is: a body that is not in the view is not handed out beside the bodies that are, because a partial answer
   * would let a device reconcile against a list it never really saw.
   *
   * **The order is the server's own.** The order the device asked for is never believed, and neither is anything else
   * about the request: the ids are the only thing it may carry.
   */
  bodies(nodeId: string, scopes: readonly MemoryScope[], snapshot: string, memoryIds: readonly string[]): MemoryBodyOutcome {
    for (const id of memoryIds) {
      if (typeof id !== 'string' || id === '' || id.length > MEMORY_ID_LIMIT) {
        return { ok: false, code: 'invalid_request', reason: 'A memory id is a short name of its own' }
      }
    }
    const current = this.snapshotOf(nodeId, scopes)
    if (snapshot !== current) {
      return { ok: false, code: 'snapshot_changed',
        reason: 'The view of the memories changed; read the whole manifest again' }
    }
    const wanted = [...new Set(memoryIds)]
    if (wanted.length > MEMORY_BODY_BATCH_LIMIT) {
      return { ok: false, code: 'invalid_request',
        reason: `A batch may carry at most ${MEMORY_BODY_BATCH_LIMIT} memory ids` }
    }
    const records = this.recordsOf(scopes, wanted)
    if (records.length !== wanted.length) {
      // A memory that is not there and a memory of another scope are answered in exactly the same way: the answer never
      // says whether the id that was asked about was ever a memory of this device.
      return { ok: false, code: 'memory_not_found', reason: 'There is no such memory' }
    }
    return { ok: true, batch: { snapshot: current, records } }
  }

  /**
   * The version of the view: the device, the scopes it may read and the ordered memories it may read.
   *
   * The snapshot also covers the exact body. A formatting-only change can preserve the deduplication fingerprint.
   */
  private snapshotOf(nodeId: string, scopes: readonly MemoryScope[]): string {
    const hash = createHash('sha256')
    hash.update(JSON.stringify([MEMORY_DOWNLINK_VERSION, nodeId, scopeKeysOf(scopes)]))
    let after: string | undefined
    for (;;) {
      const chunk = this.chunkOf(scopes, after)
      if (chunk.length === 0) break
      for (const row of chunk) {
        hash.update(`\n${JSON.stringify([row.memoryId, row.scopeType, row.scopeId, row.fingerprint, row.content])}`)
      }
      after = chunk[chunk.length - 1]!.memoryId
      if (chunk.length < CHUNK) break
    }
    return hash.digest('hex')
  }

  /** One chunk of the ordered memories the reader may read. */
  private chunkOf(scopes: readonly MemoryScope[], after: string | undefined):
    readonly MemoryBodyRecord[] {
    const clause = scopeClauseOf(scopes)
    const params: SQLInputValue[] = [...clause.params]
    let sql = "SELECT memory_id, scope_type, scope_id, content_fingerprint, content FROM long_term_memories WHERE status = 'active' "
      + `AND (${clause.sql})`
    if (after !== undefined) {
      sql += ' AND memory_id > ?'
      params.push(after)
    }
    sql += ' ORDER BY memory_id LIMIT ?'
    params.push(CHUNK)
    const rows = this.db.prepare(sql).all(...params) as Record<string, SQLInputValue>[]
    return rows.map(row => ({
      memoryId: String(row.memory_id ?? ''),
      fingerprint: String(row.content_fingerprint ?? ''),
      scopeType: String(row.scope_type ?? '') as MemoryScopeType,
      scopeId: String(row.scope_id ?? ''),
      content: String(row.content ?? ''),
    }))
  }

  /** One page of the manifest. */
  private pageOf(scopes: readonly MemoryScope[], after: string | undefined):
    { readonly entries: readonly MemoryManifestEntry[]; readonly nextAfter?: string } {
    const clause = scopeClauseOf(scopes)
    const params: SQLInputValue[] = [...clause.params]
    let sql = "SELECT memory_id, scope_type, scope_id, content_fingerprint FROM long_term_memories "
      + `WHERE status = 'active' AND (${clause.sql})`
    if (after !== undefined) {
      sql += ' AND memory_id > ?'
      params.push(after)
    }
    sql += ' ORDER BY memory_id LIMIT ?'
    // One row more than a page holds: that is how the server knows whether a further page follows this one.
    params.push(MEMORY_MANIFEST_PAGE_LIMIT + 1)
    const rows = this.db.prepare(sql).all(...params) as Record<string, SQLInputValue>[]
    const entries = rows.slice(0, MEMORY_MANIFEST_PAGE_LIMIT).map(row => ({
      memoryId: String(row.memory_id ?? ''),
      fingerprint: String(row.content_fingerprint ?? ''),
      scopeType: String(row.scope_type ?? '') as MemoryScopeType,
      scopeId: String(row.scope_id ?? ''),
    }))
    const more = rows.length > MEMORY_MANIFEST_PAGE_LIMIT
    return { entries, ...(more ? { nextAfter: entries[entries.length - 1]!.memoryId } : {}) }
  }

  /** Whether the reader may read the memory of that id. */
  private holds(scopes: readonly MemoryScope[], memoryId: string): boolean {
    const clause = scopeClauseOf(scopes)
    const row = this.db.prepare(
      "SELECT 1 FROM long_term_memories WHERE status = 'active' AND " + `(${clause.sql}) AND memory_id = ? LIMIT 1`)
      .get(...clause.params, memoryId)
    return row !== undefined
  }

  /** The bodies of the named memories the reader may read, in the server's own order. */
  private recordsOf(scopes: readonly MemoryScope[], ids: readonly string[]): readonly MemoryBodyRecord[] {
    if (ids.length === 0) return []
    const clause = scopeClauseOf(scopes)
    const placeholders = ids.map(() => '?').join(', ')
    const rows = this.db.prepare(
      'SELECT memory_id, scope_type, scope_id, content_fingerprint, content FROM long_term_memories '
      + `WHERE status = 'active' AND (${clause.sql}) AND memory_id IN (${placeholders}) ORDER BY memory_id`)
      .all(...clause.params, ...ids) as Record<string, SQLInputValue>[]
    return rows.map(row => ({
      memoryId: String(row.memory_id ?? ''),
      fingerprint: String(row.content_fingerprint ?? ''),
      scopeType: String(row.scope_type ?? '') as MemoryScopeType,
      scopeId: String(row.scope_id ?? ''),
      content: String(row.content ?? ''),
    }))
  }
}
