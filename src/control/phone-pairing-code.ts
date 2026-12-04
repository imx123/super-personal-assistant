import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, timingSafeEqual, verify } from 'node:crypto'

const domain = (tag: string) => 'superagent.phone-pair.' + tag + '.v1'
const hash = (value: string) => createHash('sha256').update(value,'utf8').digest()
const encode = (values: readonly (string | number)[]) => JSON.stringify(values)
const nonce = () => randomBytes(32).toString('base64url')
const bounded = /^[a-zA-Z0-9._-]{1,96}$/
const uuid = /^[a-f0-9-]{36}$/
const pinPattern = /^[a-f0-9]{64}$/
const TTL = 3 * 60_000
const WINDOW = 60_000
const MAX_ATTEMPTS = 6
const MAX_PENDING = 12

export interface PairIdentity { installationId: string; keyId: string; publicKey: string; label: string }
export interface PairGrant { nodeId: string; token: string }
type Failure = { status: number; body: { code: string } }
const failure = (status: number, code: string): Failure => ({ status, body: { code } })
const ok = <T>(body: T) => ({ status: 200, body })
const expired = () => ok({ state: 'expired' as const })
function b64(value: unknown, length?: number): Buffer | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) return
  const bytes = Buffer.from(value, 'base64url')
  return bytes.toString('base64url') === value && (length === undefined || length === bytes.length) ? bytes : undefined
}
function fields(body: object, keys: string[]): boolean {
  return Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key))
}
export function pairCommit(i: PairIdentity, phoneNonce: string): string {
  return hash(encode([domain('commit'),i.installationId,i.keyId,i.publicKey,i.label,phoneNonce])).toString('base64url')
}
export function pairChallenge(q: Omit<Challenge,'serverSignature'>, commitment: string): string {
  return encode([domain('challenge'),q.id,commitment,q.serverNonce,q.expiresAt,q.origin,q.tlsSha256,q.serverPublicKey])
}
export function pairReveal(challenge: string, i: PairIdentity, phoneNonce: string): string {
  return encode([domain('reveal'),challenge,i.installationId,i.keyId,i.publicKey,i.label,phoneNonce])
}
export function pairPoll(challenge: string, pollNonce: string): string {
  return encode([domain('poll'),challenge,pollNonce])
}
export function pairCode(reveal: string): string {
  // Display-only Short Authentication String. No route accepts it as device authentication.
  return String(hash(encode([domain('code'),reveal])).readUInt32BE(0) % 1_000_000).padStart(6,'0')
}
export interface Challenge {
  id: string; serverNonce: string; expiresAt: number; origin: string
  tlsSha256: string; serverPublicKey: string; serverSignature: string
}
type State = 'committed' | 'pending' | 'allowed' | 'rejected' | 'delivered'
interface Session {
  commitment: string; challenge: Challenge; canonical: string; state: State
  identity?: PairIdentity; publicKey?: ReturnType<typeof createPublicKey>; code?: string; pollCount: number; nextPollAt: number; usedPoll: Set<string>
}
function safeOrigin(origin: string): boolean {
  try { const url = new URL(origin); return url.origin === origin && url.protocol === 'https:' && !url.username && !url.password }
  catch { return false }
}
function identity(body: Record<string, unknown>): { parts: PairIdentity; publicKey: ReturnType<typeof createPublicKey> } | undefined {
  const { installationId, keyId, publicKey, label } = body
  if (typeof installationId !== 'string' || !bounded.test(installationId) || typeof keyId !== 'string' || !bounded.test(keyId)
    || typeof publicKey !== 'string' || typeof label !== 'string' || label.length < 1 || label.length > 48
    || label.trim() !== label || /[\p{C}\u2028\u2029]/u.test(label)) return
  const der = b64(publicKey)
  if (!der || der.length !== 91) return // canonical DER SPKI P-256
  try {
    const key = createPublicKey({ key: der, type:'spki', format:'der' })
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
        || !der.equals(key.export({type:'spki',format:'der'}))) return
    return { parts: { installationId,keyId,publicKey,label }, publicKey: key }
  } catch { return }
}

export class PhoneShortPairing {
  private readonly sessions = new Map<string,Session>()
  private readonly signer = generateKeyPairSync('ec',{ namedCurve: 'prime256v1' })
  private readonly serverPublicKey = this.signer.publicKey.export({ type:'spki',format:'der' }).toString('base64url')
  // The loopback TLS proxy may be the only peer IP. Global throttling intentionally doesn't trust forwarded-IP headers.
  private readonly begins: number[] = []
  constructor(readonly origin: string, readonly tlsSha256: string, private readonly grant: (i: PairIdentity) => PairGrant,
    private readonly now: () => number = () => Date.now()) {
    if (!safeOrigin(origin) || !pinPattern.test(tlsSha256)) throw new Error('Invalid phone pairing TLS endpoint')
  }
  private sweep(at: number): void {
    for (const [id,value] of this.sessions) if (value.challenge.expiresAt <= at) this.sessions.delete(id)
    while (this.begins[0] !== undefined && this.begins[0] + WINDOW <= at) this.begins.shift()
  }
  handle(step: string, body: Record<string,unknown>) {
    const now = this.now()
    this.sweep(now)
    if (step === 'begin') {
      if (typeof body.commitment !== 'string' || !fields(body,['commitment']) || !b64(body.commitment,32)) return failure(400,'bad_commitment')
      if (this.begins.length >= MAX_ATTEMPTS || this.sessions.size >= MAX_PENDING) return failure(429,'pairing_busy')
      // Even if the caller reuses a commitment, all issued challenges count against the limit.
      this.begins.push(now)
      const value = { id:randomUUID(), serverNonce:nonce(), expiresAt:now+TTL, origin:this.origin,
        tlsSha256:this.tlsSha256, serverPublicKey:this.serverPublicKey }
      const canonical = pairChallenge(value,body.commitment)
      const challenge = { ...value, serverSignature: sign('sha256',Buffer.from(canonical),this.signer.privateKey).toString('base64url') }
      this.sessions.set(value.id,{ commitment:body.commitment, challenge, canonical, state:'committed', pollCount:0,nextPollAt:0,usedPoll:new Set() })
      return ok(challenge)
    }
    if (typeof body.id !== 'string' || !uuid.test(body.id)) return failure(400,'bad_pairing_id')
    const session = this.sessions.get(body.id)
    if (session === undefined || session.state === 'delivered') return expired()
    if (step === 'reveal') {
      if (session.state !== 'committed') return failure(409,'challenge_used')
      // A commitment can only be opened once, even on invalid proof.
      session.state = 'rejected'
      const who = identity(body)
      const sig = b64(body.signature)
      if (!fields(body,['id','installationId','keyId','publicKey','label','phoneNonce','signature']) || !who
          || typeof body.phoneNonce !== 'string' || !b64(body.phoneNonce,32) || !sig) return failure(400,'bad_reveal')
      const actual = pairCommit(who.parts,body.phoneNonce)
      const revealed = pairReveal(session.canonical,who.parts,body.phoneNonce)
      if (!timingSafeEqual(Buffer.from(actual),Buffer.from(session.commitment))
          || !verify('sha256',Buffer.from(revealed),who.publicKey,sig)) return failure(403,'proof_refused')
      const code = pairCode(revealed)
      const live=[...this.sessions.values()].filter(s=>s.state==='pending'||s.state==='allowed')
      const old=live.find(s=>s.identity?.installationId===who.parts.installationId)
      if (live.some(s=>s.code===code) || (old && (old.identity?.publicKey!==who.parts.publicKey
          || old.identity?.keyId!==who.parts.keyId))) return failure(409,'retry_pairing')
      // Cancel/reopen has no privileged cancel request: only possession of the exact same installation key,
      // proven against a fresh commitment, can replace its still-undelivered pending/accepted code.
      if (old) old.state = 'rejected'
      session.identity = who.parts
      session.publicKey = who.publicKey
      session.code = code
      session.state = 'pending'
      return ok({ state:'pending' as const })
    }
    if (step !== 'poll') return failure(404,'unsupported')
    if (!fields(body,['id','pollNonce','signature']) || typeof body.pollNonce !== 'string' || !b64(body.pollNonce,32)) {
      return failure(400,'bad_poll')
    }
    // Invalid signatures cannot force unlimited public-key ops on one challenge. They never reveal its state.
    if (now < session.nextPollAt || session.pollCount >= 115) return failure(429,'poll_slowly')
    session.nextPollAt = now+1_000
    session.pollCount++
    if (session.usedPoll.has(body.pollNonce)) return failure(409,'poll_already_used')
    const sig = b64(body.signature)
    if (!sig || !session.publicKey || !verify('sha256',Buffer.from(pairPoll(session.canonical,body.pollNonce)),session.publicKey,sig)) {
      return failure(403,'proof_refused')
    }
    session.usedPoll.add(body.pollNonce)
    if (session.state === 'rejected') return ok({ state:'rejected' as const })
    if (session.state !== 'allowed') return ok({ state:'pending' as const })
    session.state = 'delivered' // One issuance, including failed store commits. Never retry writes or return an old bearer.
    try {
      const enrolled = this.grant(session.identity!)
      return ok({ state:'approved' as const, endpoint:this.origin, tlsSha256:this.tlsSha256, ...enrolled })
    } catch { return failure(503,'enrollment_not_confirmed') }
  }
  pending() {
    this.sweep(this.now())
    return [...this.sessions.values()].filter(s => s.state === 'pending').map(s => ({
      id:s.challenge.id, code:s.code!, label:s.identity!.label, expiresAt:s.challenge.expiresAt,
    }))
  }
  invalidateInstallation(installationId: string): void {
    for (const s of this.sessions.values()) {
      if (s.identity?.installationId===installationId && (s.state==='pending' || s.state==='allowed')) s.state='rejected'
    }
  }
  decide(id: string, matches: boolean): boolean {
    this.sweep(this.now())
    const s = this.sessions.get(id)
    if (!s || s.state !== 'pending') return false
    s.state = matches ? 'allowed' : 'rejected'
    return true
  }
}
