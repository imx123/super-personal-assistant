import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { expect,it,vi } from 'vitest'
import { PhoneShortPairing,pairChallenge,pairCode,pairCommit,pairPoll,pairReveal,type Challenge,type PairIdentity } from '../src/control/phone-pairing-code.ts'

const origin='https://trial.example'
const pin='5'.repeat(64)
const fresh=()=>randomBytes(32).toString('base64url')
function device(i: string) {
  const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'})
  const identity = { installationId:'install-'+i,keyId:'key-'+i,label:'合成手机 '+i,
    publicKey:keys.publicKey.export({type:'spki',format:'der'}).toString('base64url') }
  return {identity,sign:(s:string)=>sign('sha256',Buffer.from(s),keys.privateKey).toString('base64url')}
}
function exchange(hub:PhoneShortPairing, i = 'one', claimant=device(i)) {
  const phoneNonce=fresh()
  const commitment=pairCommit(claimant.identity,phoneNonce)
  const started=hub.handle('begin',{commitment})
  expect(started.status).toBe(200)
  const challenge=started.body as Challenge
  const canonical=pairChallenge(challenge,commitment)
  const serverKey=createPublicKey({type:'spki',format:'der',key:Buffer.from(challenge.serverPublicKey,'base64url')})
  expect(verify('sha256',Buffer.from(canonical),serverKey,Buffer.from(challenge.serverSignature,'base64url'))).toBe(true)
  expect(verify('sha256',Buffer.from(pairChallenge({...challenge,tlsSha256:'6'.repeat(64)},commitment)),serverKey,
    Buffer.from(challenge.serverSignature,'base64url'))).toBe(false)
  const reveal=pairReveal(canonical,claimant.identity,phoneNonce)
  const sendReveal=(over:Record<string,unknown>={})=>hub.handle('reveal',{
    id:challenge.id,...claimant.identity,phoneNonce,signature:claimant.sign(reveal),...over,
  })
  const poll=(other=claimant, pollNonce=fresh())=>hub.handle('poll',{
    id:challenge.id,pollNonce,signature:other.sign(pairPoll(canonical,pollNonce)),
  })
  return {claimant, challenge,canonical,reveal,sendReveal,poll,code:pairCode(reveal)}
}

it('agrees with the Android Kotlin commitment and short-code vector',()=>{
  const i={installationId:'install-test',keyId:'key-test',publicKey:'PUB',label:'手机 OnePlus'}
  const n='0'.repeat(43) // This is a serialization fixture only, not an admissible nonce or key.
  expect(pairCommit(i,n)).toBe('IWBE3JFJjs_4muQaCHWfv5G1EVVbxZWzSOiVD3SxrQY')
  expect(pairCode(pairReveal('synthetic-challenge',i,n))).toBe('352835')
})

it('commits identity before both keys are fixed, confirms matching codes and grants exactly once to the installed key',()=>{
  let now=1_808_000_000_000, sequence=0
  const grant=vi.fn((identity:PairIdentity)=>({nodeId:identity.installationId,token:'fixture-'+ ++sequence}))
  const hub=new PhoneShortPairing(origin,pin,grant,()=>now)
  const a=exchange(hub)
  const b=exchange(hub,'other')
  expect(hub.pending()).toEqual([])
  expect(a.sendReveal()).toMatchObject({status:200,body:{state:'pending'}})
  expect(a.sendReveal().status).toBe(409)
  expect(b.sendReveal()).toMatchObject({status:200,body:{state:'pending'}})
  expect(hub.pending()).toEqual([
    { id:a.challenge.id,code:a.code,label:a.claimant.identity.label,expiresAt:a.challenge.expiresAt },
    { id:b.challenge.id,code:b.code,label:b.claimant.identity.label,expiresAt:b.challenge.expiresAt },
  ])
  const reused=fresh()
  expect(a.poll(a.claimant,reused).body).toEqual({state:'pending'})
  expect(hub.decide(a.challenge.id,true)).toBe(true)
  expect(hub.decide(a.challenge.id,true)).toBe(false)
  expect(a.poll(b.claimant).status).toBe(429)
  now+=1001
  expect(a.poll(b.claimant).status).toBe(403)
  now+=1001
  expect(a.poll(a.claimant,reused).status).toBe(409)
  now+=1001
  expect(a.poll().body).toEqual({ state:'approved',endpoint:origin, tlsSha256:pin, nodeId:'install-one',token:'fixture-1' })
  expect(a.poll().body).toEqual({state:'expired'})
  expect(grant).toHaveBeenCalledOnce()
  expect(hub.decide(b.challenge.id,false)).toBe(true)
  expect(b.poll().body).toEqual({state:'rejected'})
})
it('refuses changed commitments/labels and a fresh restart cannot revive old approvals',()=>{
  let now=1_808_000_000_000
  const grant=vi.fn(()=>({nodeId:'phone',token:'internal-fixture'}))
  const hub=new PhoneShortPairing(origin,pin,grant,()=>now)
  const a=exchange(hub)
  expect(a.sendReveal({label:'changed device'}).status).toBe(403)
  expect(a.sendReveal().status).toBe(409)
  expect(hub.decide(a.challenge.id,true)).toBe(false)
  const b=exchange(hub,'real')
  expect(b.sendReveal().status).toBe(200)
  expect(hub.decide(b.challenge.id,true)).toBe(true)
  const afterRestart = new PhoneShortPairing(origin,pin,grant,()=>now)
  const n=fresh()
  expect(afterRestart.handle('poll',{id:b.challenge.id,pollNonce:n,signature:b.claimant.sign(pairPoll(b.canonical,n))}).body)
    .toEqual({state:'expired'})
  now+=3*60_000
  expect(b.poll().body).toEqual({state:'expired'})
  expect(grant).not.toHaveBeenCalled()
})
it('only a new proof of the same installation key can replace an old, undelivered code',()=>{
  const grant=vi.fn(()=>({nodeId:'phone',token:'fixture'}))
  const hub=new PhoneShortPairing(origin,pin,grant)
  const a=exchange(hub), other=exchange(hub)
  expect(a.sendReveal().status).toBe(200)
  expect(hub.decide(a.challenge.id,true)).toBe(true)
  expect(other.sendReveal().status).toBe(409)
  const retry=exchange(hub,'one',a.claimant)
  expect(retry.sendReveal().status).toBe(200)
  expect(a.poll().body).toEqual({state:'rejected'})
  expect(hub.decide(a.challenge.id,true)).toBe(false)
  expect(hub.decide(retry.challenge.id,true)).toBe(true)
  expect(retry.poll().body).toMatchObject({state:'approved'})
  expect(grant).toHaveBeenCalledOnce()
})

it('bounds new attempts and treats a failed issuance as terminal',()=>{
  let now=1_808_000_000_000
  const broken=vi.fn(()=>{throw new Error('test secret never returned')})
  const hub=new PhoneShortPairing(origin,pin,broken,()=>now)
  for(let i=0;i<6;i++) expect(hub.handle('begin',{commitment:fresh()}).status).toBe(200)
  expect(hub.handle('begin',{commitment:fresh()}).status).toBe(429)
  now+=60_001
  const a=exchange(hub)
  expect(a.sendReveal().status).toBe(200)
  expect(hub.decide(a.challenge.id,true)).toBe(true)
  expect(a.poll()).toEqual({status:503,body:{code:'enrollment_not_confirmed'}})
  expect(a.poll().body).toEqual({state:'expired'})
  expect(broken).toHaveBeenCalledOnce()
})
