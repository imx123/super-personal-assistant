import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { checkServerIdentity, connect } from 'node:tls'

/** Reverse proxy TLS is an explicit trust boundary. Never use forwarded headers or a TOFU network lookup here. */
export async function trustedPhoneLeaf(origin: string, certificateFile?: string): Promise<string | undefined> {
  let url: URL
  try {
    url = new URL(origin)
    if (url.origin !== origin || url.protocol !== 'https:') return
  } catch { return }
  const hostname = url.hostname.replace(/^\[|\]$/g,'')
  const port = Number(url.port || 443)
  function accepted(cert: X509Certificate): string | undefined {
    if ((isIP(hostname) ? cert.checkIP(hostname) : cert.checkHost(hostname)) === undefined
        || Date.parse(cert.validFrom) > Date.now() || Date.parse(cert.validTo) < Date.now()) return
    return cert.fingerprint256.replaceAll(':','').toLowerCase()
  }
  if (certificateFile) {
    try { return accepted(new X509Certificate(readFileSync(certificateFile))) } catch { return }
  }
  // An existing Tailnet DNS/TLS or externally trusted reverse proxy only needs its configured origin.
  return await new Promise<string | undefined>(resolve => {
    try {
      const socket = connect({ host:hostname,port,...(isIP(hostname) ? {} : { servername:hostname }),
        rejectUnauthorized:true, checkServerIdentity:(_ignored,peer)=>checkServerIdentity(hostname,peer) })
      const done = (pin?: string): void => { socket.destroy(); resolve(pin) }
      const deadline = setTimeout(() => done(), 2_500)
      socket.once('close', () => { clearTimeout(deadline); resolve(undefined) })
      socket.on('error', () => done())
      socket.once('secureConnect', () => {
        try {
          const raw = socket.getPeerCertificate().raw
          done(socket.authorized && raw ? accepted(new X509Certificate(raw)) : undefined)
        } catch { done() }
      })
    } catch { resolve(undefined) }
  })
}
