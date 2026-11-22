/**
 * The node's resolution of a logical workspace, and its description of the files inside one.
 *
 * Two machines do not share a file system: the drive letters and the directory levels of one Windows are not the ones of
 * the other. A Ticket that runs on machine B therefore cannot be given a path — the control plane names a **logical
 * workspace key** instead (`standalone/<ticketId>`), and the node resolves it against its own root.
 *
 * The resolution is a boundary, and it is the same boundary the node has always kept for an absolute path: the resolved
 * directory has to stay inside the node's own root, even after the links are resolved. A key that climbs out with `..`, a
 * key that names a drive or a UNC path, a key with a backslash in it, a key that is not a safe name at all and a link
 * that leaves the root are all refused.
 *
 * The description of a file is narrow as well: it names the node, the logical workspace and the file's name **relative
 * to that workspace**, and it adds the size, the hash and the timestamp so a reader may check the file. It never returns
 * an absolute path and never returns a URL, so a report cannot point a reader at a file outside the workspace it belongs
 * to. Nothing is copied: the file stays where the Worker wrote it.
 */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ArtifactRef } from '../shared/protocol.ts'
import { workspaceDirectory } from '../shared/workspace-path.ts'

/** The scope every independent Ticket of this control plane has. */
export const STANDALONE_SCOPE = 'standalone'

/** The longest key the resolver reads. */
const MAX_KEY_LENGTH = 200
/** The longest name one segment of a key may have. */
const MAX_SEGMENT_LENGTH = 80
/** The longest relative path a file may be named by. */
const MAX_RELATIVE_PATH = 400
/** The largest file the resolver hashes; a bigger one is not described. */
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024

/**
 * The names Windows keeps for itself.
 *
 * A directory may not carry one of them, whatever its extension: `CON` is the console, not a Ticket's workspace.
 */
const RESERVED_NAMES = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8',
  'com9', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'])

/**
 * The refusal of a key the resolver will not resolve.
 *
 * It is its own error and never a general failure: a caller that gets it knows the key was refused and not that the
 * node happened to be busy.
 */
export class WorkspaceKeyError extends Error {
  constructor(readonly code: 'invalid_key' | 'outside_root', message: string) {
    super(message)
    this.name = 'WorkspaceKeyError'
  }
}

/**
 * Whether a name is safe to use as one segment of a path.
 *
 * It is checked against the characters a Windows path really allows: no separator of either kind, no control character,
 * no character a path may not carry, and none of the names Windows keeps for itself. A name that ends in a space or a dot
 * is refused as well: Windows drops them silently, so two different names would be one directory.
 */
export function isSafeSegment(name: string): boolean {
  if (name === '' || name.length > MAX_SEGMENT_LENGTH) return false
  if (name === '.' || name === '..') return false
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) return false
  if (/[. ]$/.test(name)) return false
  const stem = name.split('.')[0]!.toLowerCase()
  if (RESERVED_NAMES.has(stem)) return false
  return true
}

/**
 * The logical workspace key of one scope.
 *
 * The scope is the Ticket id of an independent Ticket. It is written as it is: the id is the control plane's own and it
 * is already a safe name, and the resolver checks it again on the other side.
 */
export function logicalWorkspaceKey(scope: string): string {
  return `${STANDALONE_SCOPE}/${scope}`
}

/**
 * The scope a logical workspace key names, when it names one.
 *
 * A key of another shape is not a key this resolver knows, and it is refused rather than guessed at.
 */
export function scopeOfLogicalKey(key: string): string | undefined {
  const parts = key.split('/')
  if (parts.length !== 2) return undefined
  if (parts[0] !== STANDALONE_SCOPE) return undefined
  const scope = parts[1]!
  if (!isSafeSegment(scope)) return undefined
  return scope
}

/** Resolves the links in the existing part of a directory path, including Windows junctions. */
function resolveDirectory(path: string): string {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    const parent = resolve(path, '..')
    if (parent === path) throw new Error('The workspace drive is not available')
    return join(resolveDirectory(parent), basename(path))
  }
  const canonical = realpathSync.native(path)
  if (!statSync(canonical).isDirectory()) throw new Error('The workspace path must point to a directory')
  return canonical
}

/** Whether a path stays inside a root, after the links were resolved. */
function within(root: string, path: string): boolean {
  const difference = relative(root, path)
  return difference === '' || (difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference))
}

/**
 * Resolve one logical workspace key against the node's own root.
 *
 * The key names a scope, the scope names a directory under the root, and the directory is created when it is not there
 * yet: a Worker of a Ticket that runs on this machine needs its own directory, and the node is the only one that knows
 * where that is.
 *
 * The resolved directory has to stay inside the node root, and it has to stay there after the links are resolved: a
 * junction that points out of the root is refused even though the key itself is harmless. The check runs **before**
 * anything is created, so a node never writes a directory into a place that turns out to be outside its own root.
 */
export function resolveLogicalWorkspace(root: string, key: string): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new WorkspaceKeyError('invalid_key', 'The logical workspace key is missing or too long')
  }
  // A backslash is a separator on Windows and a plain character elsewhere: a key that carries one is ambiguous, and an
  // ambiguous key is refused rather than read in one of the two ways.
  if (key.includes('\\')) {
    throw new WorkspaceKeyError('invalid_key', 'The logical workspace key may not carry a backslash')
  }
  // A drive letter or a UNC path is an absolute path in disguise: it names a place outside the node's root by itself.
  if (key.includes(':') || key.startsWith('//') || key.startsWith('/')) {
    throw new WorkspaceKeyError('invalid_key', 'The logical workspace key may not be an absolute path')
  }
  const scope = scopeOfLogicalKey(key)
  if (scope === undefined) {
    throw new WorkspaceKeyError('invalid_key', `The logical workspace key ${key} names no scope this node knows`)
  }
  const base = resolve(root)
  const relative = `${STANDALONE_SCOPE}/${scope}`
  const target = resolve(base, STANDALONE_SCOPE, scope)
  if (!within(base, target)) {
    throw new WorkspaceKeyError('outside_root', `The logical workspace key ${key} leaves the node root`)
  }
  // The preflight runs before anything is created: the helper resolves the links of the part that is already there, so a
  // directory that is only reachable through a junction out of the root is refused before the node writes into it.
  try {
    workspaceDirectory(base, relative, `The workspace of ${key} leaves the node root`)
  } catch (error) {
    throw new WorkspaceKeyError('outside_root', error instanceof Error ? error.message : String(error))
  }
  try {
    mkdirSync(target, { recursive: true })
  } catch (error) {
    throw new WorkspaceKeyError('outside_root', `The workspace of ${key} could not be created: ${
      error instanceof Error ? error.message : String(error)}`)
  }
  // The link check comes after the directory exists, so the real path of both the root and the target can be read.
  if (!within(resolveDirectory(base), resolveDirectory(target))) {
    throw new WorkspaceKeyError('outside_root', `The workspace of ${key} leaves the node root through a link`)
  }
  return target
}

/**
 * Resolve the workspace of a Session, in the way the node has always done it.
 *
 * A command that carries an absolute path keeps the older meaning: the path is checked against the node root and
 * refused when it leaves it. A command that carries a logical key is resolved as one. A command that carries neither
 * gets the node's own default directory for the Session.
 */
export function resolveSessionWorkspace(root: string, workspace: string | undefined, logicalKey: string | undefined): string {
  if (logicalKey !== undefined && logicalKey !== '') return resolveLogicalWorkspace(root, logicalKey)
  if (workspace === undefined || workspace === '') {
    throw new WorkspaceKeyError('invalid_key', 'The command names no workspace')
  }
  return workspaceDirectory(root, workspace, `Workspace escapes the node root: ${workspace}`)
}

/**
 * Describe one file of a logical workspace.
 *
 * The name is relative to the workspace, and it has to stay inside it: a name that climbs out with `..`, a name that is
 * absolute and a name that points at a directory are all refused. Every segment of the name has to be a name a file may
 * really carry, so a name Windows would read differently — one with a drive letter, a reserved name, a name that ends in
 * a dot or a space — is refused as well.
 *
 * The file is checked against the **canonical** path of the workspace before it is read: a parent that is a link out of
 * the workspace makes the name point at a file that does not belong to this work, and the name alone does not show that.
 * The file itself is read to compute its hash, and a file that is too large to hash is not described at all rather than
 * described without its hash.
 *
 * The answer names the node, the logical workspace and the relative name — and nothing else. There is no absolute path in
 * it and no URL, so it cannot be used to reach a file outside the workspace.
 */
export function describeArtifact(nodeId: string, workspace: string, logicalWorkspaceKey: string,
  relativePath: string): ArtifactRef | undefined {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') return undefined
  const name = relativePath.trim()
  if (name.length > MAX_RELATIVE_PATH) return undefined
  if (name.includes('\u0000')) return undefined
  // An absolute path or a drive letter is not a name inside the workspace.
  if (isAbsolute(name) || name.includes(':')) return undefined
  const parts = name.split(/[\\/]/)
  // Every segment has to be a name a file may really carry: no `.` and no `..`, no empty segment, and none of the
  // names Windows keeps for itself.
  if (parts.length === 0 || parts.some(part => !isSafeSegment(part))) return undefined
  const base = resolve(workspace)
  const target = resolve(base, ...parts)
  if (!within(base, target)) return undefined
  let stats
  try {
    stats = lstatSync(target)
  } catch {
    return undefined
  }
  // A link is not a file of the workspace: it may point anywhere, and the workspace's own boundary is about the files
  // that really live in it.
  if (!stats.isFile()) return undefined
  if (stats.size > MAX_ARTIFACT_BYTES) return undefined
  // The canonical path is checked before the file is read: a parent that is a link out of the workspace makes the name
  // point at a file that does not belong to this work, and the leaf alone does not show that.
  let canonicalBase: string
  let canonicalTarget: string
  try {
    canonicalBase = realpathSync.native(base)
    canonicalTarget = realpathSync.native(target)
  } catch {
    return undefined
  }
  if (!within(canonicalBase, canonicalTarget)) return undefined
  let content: Buffer
  try {
    content = readFileSync(target)
  } catch {
    return undefined
  }
  return {
    nodeId,
    logicalWorkspaceKey,
    relativePath: parts.join('/'),
    sizeBytes: content.byteLength,
    sha256: createHash('sha256').update(content).digest('hex'),
    updatedAt: new Date(stats.mtimeMs).toISOString(),
  }
}
