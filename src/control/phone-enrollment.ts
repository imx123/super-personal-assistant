import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { packagePath } from '../infra/paths.ts'
import type { NodeRegistry } from './node-registry.ts'

export interface PhoneEnrollmentIdentity {
  installationId: string
  keyId: string
  publicKey: string
  label: string
}
interface Enrolled extends PhoneEnrollmentIdentity { nodeId: string; token: string }
const MAX_DEVICES = 32
const MAX_PLAIN = 32_768
const MAX_SEALED = 65_536
const id = /^[A-Za-z0-9._-]{1,96}$/
const phone = /^phone-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const tokenPattern = /^[A-Za-z0-9_-]{43}$/

function invalid(): never { throw new Error('Invalid phone enrollment store or identity') }
function identityValid(value: PhoneEnrollmentIdentity): boolean {
  if (!value || typeof value.installationId !== 'string' || !id.test(value.installationId)
      || typeof value.keyId !== 'string' || !id.test(value.keyId) || typeof value.publicKey !== 'string'
      || !/^[A-Za-z0-9_-]{122}$/.test(value.publicKey) || typeof value.label !== 'string' || !value.label
      || value.label.trim() !== value.label || value.label.length > 48 || /[\p{C}\u2028\u2029]/u.test(value.label)) return false
  try {
    const bytes = Buffer.from(value.publicKey, 'base64url')
    const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
      && key.export({ type:'spki',format:'der' }).toString('base64url') === value.publicKey
  } catch { return false }
}
function checkRecords(rows: unknown): asserts rows is Enrolled[] {
  if (!Array.isArray(rows) || rows.length > MAX_DEVICES) invalid()
  for (const r of rows) {
    if (!identityValid(r) || typeof r.nodeId !== 'string' || !phone.test(r.nodeId)
        || typeof r.token !== 'string' || !tokenPattern.test(r.token)) invalid()
  }
  for (const k of ['nodeId','installationId','publicKey','token'] as const) {
    if (new Set(rows.map(r => r[k])).size !== rows.length) invalid()
  }
}

/** Bounded read; only a genuinely absent store means "no paired phones". */
function sealedFile(file: string): Buffer | undefined {
  let fd: number
  try { fd = openSync(file,'r') } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_SEALED) invalid()
    const bytes = readFileSync(fd)
    if (bytes.length !== stat.size) invalid()
    return bytes
  } finally { closeSync(fd) }
}

function dpapi(op: 'protect'|'unprotect', data: Buffer, scope: string): Buffer {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !isAbsolute(root)) throw new Error('Windows user protection unavailable')
  const shell = join(root,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const mask = op === 'unprotect' ? randomBytes(MAX_PLAIN) : undefined
  try {
    const out = execFileSync(shell,['-NoProfile','-NonInteractive','-NoLogo','-File',packagePath('examples','PhoneEnrollmentProtection.ps1')], {
      input:JSON.stringify({ op, scope, data:data.toString('base64'), mask:mask?.toString('base64') }),
      // Fixed executable and script; pipe ASCII only. Never propagate operator/provider keys into the child.
      env:{ SystemRoot:root, WINDIR:root, TEMP:process.env.TEMP, TMP:process.env.TMP, LOCALAPPDATA:process.env.LOCALAPPDATA,
        USERPROFILE:process.env.USERPROFILE, APPDATA:process.env.APPDATA, SystemDrive:process.env.SystemDrive },
      stdio:['pipe','pipe','ignore'], encoding:'ascii', windowsHide:true, timeout:10_000, maxBuffer:100_000,
    })
    if (!out || !/^[A-Za-z0-9+/]+={0,2}$/.test(out) || out.length % 4 !== 0) invalid()
    const bytes = Buffer.from(out,'base64')
    if (bytes.length > (mask ? MAX_PLAIN : MAX_SEALED)) invalid()
    if (mask) for (let i = 0; i < bytes.length; ++i) bytes[i] = bytes[i]! ^ mask[i]!
    return bytes
  } catch { throw new Error('Windows could not protect or open the phone enrollment store') }
  finally { mask?.fill(0) }
}

/** The control process holds the existing per-data-directory lifetime lock. No secret leaves this Windows user. */
export class PhoneEnrollmentStore {
  private constructor(private readonly file: string, private readonly scope: string, private rows: Enrolled[],
    private previousBlob: Buffer | undefined) {}

  static open(file: string, origin: string): PhoneEnrollmentStore {
    if (!isAbsolute(file) || process.platform !== 'win32') invalid()
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin) invalid()
    const path = resolve(file)
    const scope = createHash('sha256').update(JSON.stringify(['superagent.enrolled-phones.v1',origin,path.toLowerCase()])).digest('base64')
    const blob = sealedFile(path)
    if (!blob) return new PhoneEnrollmentStore(path,scope,[],undefined)
    const plain = dpapi('unprotect',blob,scope)
    try {
      const body: unknown = JSON.parse(plain.toString('utf8'))
      if (!body || typeof body !== 'object' || !('version' in body) || body.version !== 1 || !('phones' in body)) invalid()
      checkRecords(body.phones)
      return new PhoneEnrollmentStore(path,scope,body.phones,blob)
    } catch { return invalid() } finally { plain.fill(0) }
  }

  list() { return this.rows.map(({ nodeId,label,installationId,keyId }) => ({ nodeId,label,installationId,keyId })) }

  restore(registry: NodeRegistry, reserved: readonly string[] = []): void {
    if (this.rows.some(row => reserved.includes(row.token))) throw new Error('Phone credential collides with a reserved role')
    const added: string[] = []
    try {
      for (const row of this.rows) { registry.addEnrolledAndroid(row.nodeId,row.label,row.token); added.push(row.nodeId) }
    } catch (e) { for (const id of added) registry.removeEnrolledAndroid(id); throw e }
  }

  /** Persist only after key registration. A ledger row left after an I/O failure names an unreachable, never reused UUID. */
  enroll(identity: PhoneEnrollmentIdentity, registry: NodeRegistry,
    registerKey: (nodeId: string, identity: PhoneEnrollmentIdentity) => boolean, reserved: readonly string[] = []): { nodeId: string; token: string } {
    if (!identityValid(identity)) invalid()
    const { installationId,keyId,publicKey,label } = identity
    const prior = this.rows.find(r => r.installationId === installationId)
    if (prior ? prior.publicKey !== publicKey || prior.keyId !== keyId
        : this.rows.length >= MAX_DEVICES || this.rows.some(r => r.publicKey === publicKey)) invalid()
    const nodeId = prior?.nodeId ?? 'phone-' + randomUUID()
    let token: string
    do { token = randomBytes(32).toString('base64url') }
    while (reserved.includes(token) || registry.nodeOfCredential(token) !== undefined)
    const row = { nodeId,installationId,keyId,publicKey,label,token }
    const next = prior ? this.rows.map(r => r === prior ? row : r) : [...this.rows,row]
    if (prior) {
      if (!registry.isEnrolledAndroid(nodeId) || registry.nodeOfCredential(prior.token) !== nodeId) invalid()
      registry.rotateAndroidBearer(nodeId,token,() => {
        if (!registerKey(nodeId,identity)) throw new Error('Signing identity unavailable')
        this.save(next)
      })
      const entry = registry.entry(nodeId)!
      entry.config = { ...entry.config, displayName:label }
    } else {
      // Registering the signing key requires the outbound node to exist. This synchronous section never serves requests.
      registry.addEnrolledAndroid(nodeId,label,token)
      try {
        if (!registerKey(nodeId,identity)) throw new Error('Signing identity unavailable')
        this.save(next)
      } catch (e) { registry.removeEnrolledAndroid(nodeId); throw e }
    }
    return { nodeId,token }
  }

  revoke(nodeId: string, registry: NodeRegistry): boolean {
    if (!this.rows.some(r => r.nodeId === nodeId) || !registry.isEnrolledAndroid(nodeId)) return false
    this.save(this.rows.filter(r => r.nodeId !== nodeId))
    return registry.removeEnrolledAndroid(nodeId)
  }

  private save(next: Enrolled[]): void {
    checkRecords(next)
    const plain = Buffer.from(JSON.stringify({ version:1,phones:next }))
    let fd: number | undefined, ownStage = false
    const stage = this.file + '.' + randomUUID() + '.tmp'
    try {
      if (plain.length > MAX_PLAIN) invalid()
      const blob = dpapi('protect',plain,this.scope)
      const current = sealedFile(this.file)
      if (this.previousBlob ? !current?.equals(this.previousBlob) : current !== undefined) {
        throw new Error('Store changed outside this control process')
      }
      fd = openSync(stage,'wx',0o600); ownStage = true
      writeFileSync(fd,blob); fsyncSync(fd); closeSync(fd); fd = undefined
      renameSync(stage,this.file); ownStage = false
      this.previousBlob = blob
      this.rows = next
    } catch { throw new Error('Phone enrollment change was not saved') }
    finally {
      plain.fill(0)
      if (fd !== undefined) { try { closeSync(fd) } catch { /* failed write */ } }
      if (ownStage) { try { unlinkSync(stage) } catch { /* ciphertext only */ } }
    }
  }
}
