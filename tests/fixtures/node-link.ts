/**
 * A cuttable link in front of one execution node.
 *
 * The node keeps its own address and its own port: the test cuts the link by closing every connection and refusing to
 * open new ones, and restores it by letting them through again. That is what a machine that lost its network looks like
 * from the other side, and it leaves the deployment itself untouched — the control plane talks to the same address before,
 * during and after the outage.
 *
 * The link is a **TCP** proxy, not an HTTP one: it moves bytes between two sockets and never parses a request. A proxy
 * that understood HTTP would have to answer for the node while the link was cut, and the outage would then look like a
 * working node that says nothing. A raw proxy cannot: while the link is cut the connection is simply gone.
 */
import { connect, createServer, type Server, type Socket } from 'node:net'
import { listenOnFetchPort } from './fetch-port.ts'

export class NodeLink {
  private readonly server: Server
  private readonly pairs = new Set<{ readonly client: Socket; readonly upstream: Socket }>()
  /** Every socket this link owns, so the close really releases the port. */
  private readonly sockets = new Set<Socket>()
  private cut = false

  constructor(private readonly targetPort: number, private readonly targetHost = '127.0.0.1') {
    this.server = createServer(client => { this.accept(client) })
  }

  /** Listen on a free port and answer with the address the control plane may use. */
  async listen(): Promise<{ url: string; port: number }> {
    const binding = await listenOnFetchPort(() => new Promise<{ port: number }>((resolve, reject) => {
      const failed = (error: Error): void => { this.server.off('error', failed); reject(error) }
      this.server.once('error', failed)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', failed)
        const address = this.server.address()
        resolve({ port: typeof address === 'object' && address !== null ? address.port : 0 })
      })
    }), () => new Promise<void>((resolve, reject) => {
      this.server.close(error => error ? reject(error) : resolve())
    }))
    return { url: `http://127.0.0.1:${binding.port}`, port: binding.port }
  }

  /** Cut the link: every connection dies and no new one is accepted. */
  cutLink(): void {
    this.cut = true
    for (const pair of [...this.pairs]) {
      pair.client.destroy()
      pair.upstream.destroy()
    }
    this.pairs.clear()
  }

  /** Let the link through again. */
  restore(): void {
    this.cut = false
  }

  /** Whether the link is cut right now. */
  get isCut(): boolean {
    return this.cut
  }

  /**
   * Close the link for good.
   *
   * Every socket is destroyed first: a TCP server waits for its connections to end, so a close that only stopped the
   * listener would keep the port — and the temporary directory behind it — busy. The listener closes after that.
   */
  async close(): Promise<void> {
    this.cutLink()
    for (const socket of [...this.sockets]) socket.destroy()
    this.sockets.clear()
    if (!this.server.listening) return
    await new Promise<void>((resolve, reject) => {
      this.server.close(error => error ? reject(error) : resolve())
    })
  }

  private accept(client: Socket): void {
    this.sockets.add(client)
    client.on('close', () => { this.sockets.delete(client) })
    if (this.cut) {
      client.destroy()
      return
    }
    const upstream = connect(this.targetPort, this.targetHost)
    this.sockets.add(upstream)
    upstream.on('close', () => { this.sockets.delete(upstream) })
    const pair = { client, upstream }
    this.pairs.add(pair)
    client.on('close', () => { this.pairs.delete(pair); upstream.destroy() })
    upstream.on('close', () => { this.pairs.delete(pair); client.destroy() })
    client.on('error', () => { /* the close handler cleans up */ })
    upstream.on('error', () => { /* the close handler cleans up */ })
    client.pipe(upstream)
    upstream.pipe(client)
  }
}
