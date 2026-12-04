import { execFileSync } from 'node:child_process'
import { createPublicKey,generateKeyPairSync,randomBytes,sign,verify,X509Certificate } from 'node:crypto'
import { mkdtempSync,readFileSync,rmSync } from 'node:fs'
import { request as http } from 'node:http'
import { createServer,request } from 'node:https'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import type { TLSSocket } from 'node:tls'
import { join } from 'node:path'
import { expect,it } from 'vitest'
import { startControlPlane,type StartedControlPlane } from '../src/control/start.ts'
import { pairChallenge,pairCode,pairCommit,pairPoll,pairReveal,type Challenge } from '../src/control/phone-pairing-code.ts'
import { trustedPhoneLeaf } from '../src/control/phone-pairing-tls.ts'
import { FakeBackendAdapter } from '../src/node/adapters/fake-backend-adapter.ts'
import { DshNodePort } from '../src/node/dsh-port.ts'
import { startFetchNodeServer } from './fixtures/fetch-servers.ts'
import { rotateThroughConsole } from './fixtures/phone-pairing-ui.ts'

const openssl=process.env.SUPERAGENT_E2E_OPENSSL
const edge=process.env.SUPERAGENT_E2E_EDGE
it.skipIf(process.platform!=='win32'||!openssl)('enrolls from verified HTTPS + Windows UI, survives restart, revokes only that node',async()=>{
  const temp=mkdtempSync(join(tmpdir(),'sa-code-pair-e2e-'))
  let control:StartedControlPlane|undefined
  let desktop:Awaited<ReturnType<typeof startFetchNodeServer>>|undefined
  const certFile=join(temp,'test-leaf.pem')
  const keyFile=join(temp,'test-key.pem')
  const operator='fixture-operator-bearer-12345'
  const viewer='fixture-viewer-bearer-12345'
  const desktopToken='fixture-desktop-bearer-12345'
  const adminPath='/v1/console/android-code-pairing'
  const nonce=()=>randomBytes(32).toString('base64url')
  execFileSync(openssl!,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-nodes','-keyout',keyFile,'-out',certFile,'-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{windowsHide:true,stdio:'ignore'})
  const cert=readFileSync(certFile)
  const leaf=new X509Certificate(cert).fingerprint256.replaceAll(':','').toLowerCase()
  // Mirrors the real boundary: private HTTPS proxy in front, HTTP control on loopback.
  const proxy=createServer({key:readFileSync(keyFile), cert},(incoming,outgoing)=>{
    const upstream=http(control!.address.url+incoming.url,{ method:incoming.method!,headers:incoming.headers },reply=>{
      outgoing.writeHead(reply.statusCode!,reply.headers); reply.pipe(outgoing)
    })
    upstream.on('error',()=>{if(!outgoing.headersSent) outgoing.writeHead(502);outgoing.end()})
    outgoing.once('close',()=>upstream.destroy())
    incoming.pipe(upstream)
  })
  try {
    await new Promise<void>((resolve,reject)=>{proxy.once('error',reject);proxy.listen(0,'127.0.0.1',resolve)})
    const port=(proxy.address() as {port:number}).port
    const origin='https://127.0.0.1:'+port
    expect(await trustedPhoneLeaf(origin)).toBeUndefined() // private leaf not silently trusted by Windows
    expect(await trustedPhoneLeaf(origin,certFile)).toBe(leaf)
    expect(await trustedPhoneLeaf('https://localhost:'+port,certFile)).toBe(leaf)
    expect(await trustedPhoneLeaf('https://wrong.invalid:'+port,certFile)).toBeUndefined()
    desktop=await startFetchNodeServer({ host:'127.0.0.1',token:desktopToken,
      node:new DshNodePort({ nodeId:'desktop',root:join(temp,'desktop'),adapter:new FakeBackendAdapter({
        nodeId:'desktop',backendId:'dsh',kind:'dsh',backendSessionId:'test-router',
        capabilities:{turnInterrupt:true,twoStageReceipt:true,sessionResume:true,gitReviewDiff:true},
      }) }) })
    function start(){
      return startControlPlane({ env:{ SUPERAGENT_CONTROL_TOKEN:operator,SUPERAGENT_CONTROL_VIEWER_TOKEN:viewer,
        SUPERAGENT_CONTROL_DB:join(temp,'control.sqlite'),SUPERAGENT_CONSOLE_DB:join(temp,'console.sqlite'),
        SUPERAGENT_WORKSPACE_ROOT:join(temp,'workspaces'),SUPERAGENT_NODE_ROOT:temp,
        SUPERAGENT_CONTROL_PORT:'0',SUPERAGENT_SCHEDULER_TICK_MS:'0',SUPERAGENT_PHONE_TRIAL:'1',
        SUPERAGENT_TRIAL_CODE_PAIRING:'1',SUPERAGENT_PHONE_ORIGIN:origin,SUPERAGENT_PHONE_TLS_CERT_FILE:certFile,
        SUPERAGENT_NODES:JSON.stringify([{nodeId:'desktop',url:desktop!.url,token:desktopToken,backendId:'dsh',isPrimary:true}]),
      },heartbeatMs:0 })
    }
    control=await start()
    function admin(token:string,body?:object,tooFar=false){
      return fetch(control!.address.url+adminPath,{ method:body?'POST':'GET',
        headers:{ authorization:'Bearer '+token,...(body?{'content-type':'application/json',origin:tooFar?'https://other.invalid':control!.address.url,
          'x-superagent-console':'android-pairing','sec-fetch-site':'same-origin'}:{}) },
        ...(body?{body:JSON.stringify(body)}:{}) })
    }
    function https(where:string,body?:object,token?:string) {
      return new Promise<{ status:number; body:any; pin:string|undefined }>((resolve,reject)=>{
        const req=request(origin+where,{ca:cert,agent:false,method:body?'POST':'GET',
          headers:{...(body?{'content-type':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{})}},res=>{
          const peer=(res.socket as TLSSocket).getPeerCertificate()
          const pin=peer.raw ? new X509Certificate(peer.raw).fingerprint256.replaceAll(':','').toLowerCase() : undefined
          // The SSE registration is enough here; use no ongoing socket after authentication.
          if (where.endsWith('/commands') && res.statusCode===200) { resolve({status:200,body:{},pin});res.destroy();return }
          let text='';res.on('data',chunk=>text+=String(chunk));res.on('end',()=>resolve({status:res.statusCode!,body:JSON.parse(text),pin}))
        })
        req.on('error',reject)
        req.end(body?JSON.stringify(body):undefined)
      })
    }
    const phoneKeys=generateKeyPairSync('ec',{namedCurve:'prime256v1'})
    const identity={installationId:'fixture-installation',keyId:'fixture-key',label:'合成一加手机',
      publicKey:phoneKeys.publicKey.export({format:'der',type:'spki'}).toString('base64url')}
    const phoneSign=(x:string)=>sign('sha256',Buffer.from(x),phoneKeys.privateKey).toString('base64url')
    const phoneNonce=nonce(), commitment=pairCommit(identity,phoneNonce)
    const begun=await https('/v1/android-pairing/begin',{commitment})
    expect(begun.status).toBe(200)
    const challenge=begun.body as Challenge
    expect(challenge).toMatchObject({origin,tlsSha256:leaf})
    expect(begun.pin).toBe(leaf)
    const canonical=pairChallenge(challenge,commitment), revealed=pairReveal(canonical,identity,phoneNonce), code=pairCode(revealed)
    const serverKey=createPublicKey({key:Buffer.from(challenge.serverPublicKey,'base64url'),format:'der',type:'spki'})
    expect(verify('sha256',Buffer.from(canonical),serverKey,Buffer.from(challenge.serverSignature,'base64url'))).toBe(true)
    expect((await https('/v1/android-pairing/reveal',{id:challenge.id,...identity,phoneNonce,signature:phoneSign(revealed)})).status).toBe(200)
    expect((await admin(viewer)).status).toBe(403)
    expect((await admin(operator)).headers.get('cache-control')).toBe('no-store')
    const pending=await (await admin(operator)).json()
    expect(pending).toMatchObject({enabled:true,pending:[{id:challenge.id,code,label:identity.label}]})
    const answer={action:'approve',id:challenge.id}
    expect((await admin(viewer,answer)).status).toBe(403)
    expect((await admin(operator,answer,true)).status).toBe(403)
    if (edge) await rotateThroughConsole(edge,join(temp,'edge-profile'),control.address.url,operator,viewer,code)
    else expect((await admin(operator,answer)).status).toBe(200)
    const pollNonce=nonce(), poll={id:challenge.id,pollNonce,signature:phoneSign(pairPoll(canonical,pollNonce))}
    const receipt=await https('/v1/android-pairing/poll',poll)
    expect(receipt).toMatchObject({status:200,body:{state:'approved',endpoint:origin,tlsSha256:leaf}})
    const {nodeId,token}=receipt.body
    expect(token).toMatch(/^[\w-]{43}$/)
    const ledger=new DatabaseSync(join(temp,'control.sqlite'),{ readOnly:true })
    try {
      expect(ledger.prepare('SELECT installation_id,key_id,public_key FROM memory_ingress_keys WHERE node_id=?').get(nodeId))
        .toMatchObject({installation_id:identity.installationId,key_id:identity.keyId,public_key:identity.publicKey})
    } finally { ledger.close() }
    expect((await https('/v1/android-pairing/poll',poll)).body).toEqual({state:'expired'})
    expect((await https('/v1/nodes/'+nodeId+'/commands',undefined,token)).status).toBe(200)
    expect((await https('/v1/nodes/desktop/commands',undefined,token)).status).toBe(403)
    expect((await admin(token)).status).toBe(401)
    expect((await (await admin(operator)).text())).not.toContain(token)
    await control.close();control=await start()
    expect((await https('/v1/nodes/'+nodeId+'/commands',undefined,token)).status).toBe(200)
    expect((await admin(operator,{action:'revoke',id:nodeId})).status).toBe(200)
    expect((await https('/v1/nodes/'+nodeId+'/commands',undefined,token)).status).toBe(401)
    expect((await fetch(control.address.url+'/health')).status).toBe(200)
  }finally{
    proxy.closeAllConnections();await new Promise<void>(resolve=>proxy.close(()=>resolve()))
    await control?.close();await desktop?.close()
    rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:200})
  }
},60_000)
