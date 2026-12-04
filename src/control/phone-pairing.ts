import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { packagePath } from '../infra/paths.ts'
import type { NodeRegistry } from './node-registry.ts'

export interface PhonePairingStore {
  nodeId: string
  save(previous: string, next: string): void
}

/** In-process serialization: disk replace and in-memory activation happen in one synchronous request. */
export class PhonePairingRotation {
  private revision = randomUUID()
  constructor(private readonly registry: NodeRegistry, private readonly store: PhonePairingStore,
    private readonly reserved: readonly string[] = []) {}

  view() { return { nodeId: this.store.nodeId, revision: this.revision } }

  rotate(expected: string) {
    if (expected !== this.revision) return undefined
    const revision = randomUUID()
    let token: string
    do { token = randomBytes(32).toString('base64url') }
    while (this.reserved.includes(token) || this.registry.nodeOfCredential(token) !== undefined)
    this.registry.rotateAndroidBearer(this.store.nodeId, token, previous => this.store.save(previous, token))
    this.revision = revision
    return { ...this.view(), token }
  }
}

/** Reuses the launcher's DPAPI file. No fallback to an older token when a live write fails. */
export function trialWindowsPairingStore(env: Record<string, string | undefined>, dbPath: string): PhonePairingStore | undefined {
  const origin = env.SUPERAGENT_PHONE_ORIGIN
  const windows = process.env.SystemRoot
  if (process.platform !== 'win32' || env.SUPERAGENT_PHONE_TRIAL !== '1' || env.SUPERAGENT_TRIAL_LIVE_PHONE_PAIRING !== '1'
      || !origin || !isAbsolute(dbPath) || !windows || !isAbsolute(windows)) return undefined
  const shell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const bridge = packagePath('examples', 'PhoneTrialPairingBridge.ps1')
  const path = join(dirname(dbPath), 'android-pairing.dpapi')
  const nodeId = 'trial-phone'
  return { nodeId, save(previous, token) {
    // Fixed executable and file; only the sealed blob comes out. The child never writes to disk.
    const staging = path + '.' + randomUUID() + '.tmp'
    try {
      const sealed = execFileSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', bridge], {
        // Windows PowerShell's redirected input code page may vary. Keep the JSON wire ASCII.
        input: JSON.stringify({ path, origin, nodeId, previous, token }).replace(/[\u007f-\uffff]/g,
          char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')), windowsHide: true,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('SUPERAGENT_'))),
        stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 8_192, timeout: 5_000, encoding: 'ascii',
      })
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(sealed) || sealed.length % 4 !== 0) throw new Error('Invalid DPAPI result')
      writeFileSync(staging, Buffer.from(sealed, 'base64'), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(staging, path)
    } catch {
      try { rmSync(staging, { force: true }) } catch { /* preserve the original failure */ }
      throw new Error('Android pairing could not be written')
    }
  } }
}
