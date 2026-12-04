import { generateKeyPairSync } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { NodeRegistry } from '../src/control/node-registry.ts'
import { PhoneEnrollmentStore } from '../src/control/phone-enrollment.ts'
import { ANDROID_BACKEND_ID } from '../src/shared/protocol.ts'

const origin = 'https://synthetic-pair.invalid:4310'
const registry = () => new NodeRegistry({ nodes:[
  { nodeId:'pc', displayName:'Synthetic desktop', url:'http://127.0.0.1:1', backendId:'dsh', token:'for-test-pc', isPrimary:true },
  { nodeId:'trial-phone',displayName:'Legacy phone',backendId:ANDROID_BACKEND_ID,kind:'android',token:'for-test-trial',isPrimary:false },
] })
const identity = (i: string) => ({ installationId:'install-'+i,keyId:'key-'+i,label:'合成手机 '+i,
  publicKey:generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey.export({type:'spki',format:'der'}).toString('base64url') })

it.skipIf(process.platform !== 'win32')('seals separate devices, rotates only the same key, restores, and revokes without reviving or stealing a legacy port', () => {
  const dir = mkdtempSync(join(tmpdir(),'phone-store-测试-'))
  const file = join(dir,'phones.dpapi'), first = registry(), second = registry(), third = registry()
  try {
    const store = PhoneEnrollmentStore.open(file,origin), a = identity('a'), b = identity('b')
    const record = vi.fn((nodeId: string) => !!first.androidPort(nodeId))
    const old = store.enroll(a,first,record), other = store.enroll(b,first,record)
    expect(old.nodeId).not.toBe(other.nodeId)
    expect(store.list()).toEqual([{nodeId:old.nodeId,label:a.label,installationId:a.installationId,keyId:a.keyId},
      {nodeId:other.nodeId,label:b.label,installationId:b.installationId,keyId:b.keyId}])
    expect(JSON.stringify(store.list())).not.toContain(old.token)
    const blob = readFileSync(file)
    for (const secret of [old.token,other.token,a.publicKey,a.label,old.nodeId]) expect(blob.includes(Buffer.from(secret))).toBe(false)
    expect(() => store.enroll({...a,publicKey:b.publicKey},first,record)).toThrow()
    expect(() => store.enroll({...a,installationId:'impostor'},first,record)).toThrow()
    expect(() => store.enroll({...a,keyId:'different'},first,record)).toThrow()
    expect(() => store.enroll(a,first,() => false)).toThrow()
    expect(() => store.enroll(identity('no-ledger'),first,() => false)).toThrow()
    expect(first.all()).toHaveLength(4)
    expect(first.nodeOfCredential(old.token)).toBe(old.nodeId)
    const end = vi.fn()
    first.androidPort(old.nodeId)!.openStream('lease-a',{ write:()=>{},end })
    const next = store.enroll({...a,label:'修改名称'},first,record)
    expect(next.nodeId).toBe(old.nodeId); expect(next.token).not.toBe(old.token)
    expect(end).toHaveBeenCalledOnce()
    expect(first.nodeOfCredential(old.token)).toBeUndefined(); expect(first.nodeOfCredential(other.token)).toBe(other.nodeId)
    expect(first.entry(old.nodeId)?.config.displayName).toBe('修改名称')
    const onRestart = PhoneEnrollmentStore.open(file,origin)
    expect(() => onRestart.restore(second,[other.token])).toThrow()
    expect(second.all()).toHaveLength(2)
    onRestart.restore(second)
    expect(second.nodeOfCredential(next.token)).toBe(old.nodeId)
    expect(second.nodeOfCredential(other.token)).toBe(other.nodeId)
    expect(second.nodeOfCredential(old.token)).toBeUndefined()
    expect(second.nodeOfCredential('for-test-trial')).toBe('trial-phone')
    expect(onRestart.revoke('trial-phone',second)).toBe(false)
    expect(second.removeEnrolledAndroid('pc')).toBe(false)
    expect(second.removeEnrolledAndroid('trial-phone')).toBe(false)
    const close = vi.fn()
    second.androidPort(old.nodeId)!.openStream('lease-b',{ write:()=>{},end:close })
    expect(onRestart.revoke(old.nodeId,second)).toBe(true)
    expect(close).toHaveBeenCalledOnce(); expect(second.androidPort(old.nodeId)).toBeUndefined()
    expect(second.nodeOfCredential(next.token)).toBeUndefined()
    PhoneEnrollmentStore.open(file,origin).restore(third)
    expect(third.nodeOfCredential(next.token)).toBeUndefined()
    expect(third.nodeOfCredential(other.token)).toBe(other.nodeId)
    expect(third.nodeOfCredential('for-test-trial')).toBe('trial-phone')
    expect(third.deviceAuthKey(old.nodeId)).toBeUndefined()
  } finally { first.close();second.close();third.close();rmSync(dir,{recursive:true,force:true}) }
},60_000)

it.skipIf(process.platform !== 'win32')('fails closed on changed scope/tampered storage; write failure cannot authenticate an unissued bearer or displace the previous one',() => {
  const dir = mkdtempSync(join(tmpdir(),'phone-store-bound-'))
  const file = join(dir,'phones.dpapi'), moved = join(dir,'moved.dpapi'), reg = registry()
  try {
    const store = PhoneEnrollmentStore.open(file,origin), a = identity('protection')
    const previous = store.enroll(a,reg,()=>true)
    copyFileSync(file,moved)
    expect(() => PhoneEnrollmentStore.open(moved,origin)).toThrow()
    expect(() => PhoneEnrollmentStore.open(file,origin.replace('4310','4443'))).toThrow()
    const blob = readFileSync(file); blob[blob.length-1] = blob[blob.length-1]! ^ 1; writeFileSync(file,blob)
    expect(() => PhoneEnrollmentStore.open(file,origin)).toThrow()
    expect(() => store.enroll(a,reg,()=>true)).toThrow()
    expect(() => store.enroll(identity('new'),reg,()=>true)).toThrow()
    expect(() => store.revoke(previous.nodeId,reg)).toThrow()
    expect(reg.nodeOfCredential(previous.token)).toBe(previous.nodeId); expect(reg.all()).toHaveLength(3)
    expect(store.list()).toHaveLength(1); expect(readFileSync(file).equals(blob)).toBe(true)
  } finally { reg.close();rmSync(dir,{recursive:true,force:true}) }
},60_000)
