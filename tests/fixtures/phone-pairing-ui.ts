import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, vi } from 'vitest'

/** Optional browser smoke against the built console. Uses only a blank temporary browser profile. */
export async function rotateThroughConsole(edge: string, profile: string, url: string, operator: string,
  viewer: string, shortCode?: string): Promise<string> {
  const child = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + profile, 'about:blank'],
  { windowsHide: true, stdio: 'ignore' })
  let startupError: Error | undefined
  child.once('error', error => { startupError = error })
  let ws: WebSocket | undefined
  try {
    let port = ''
    await vi.waitFor(() => {
      if (startupError) throw startupError
      expect(child.exitCode).toBeNull()
      port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\s/)[0]!
      expect(port).toMatch(/^\d+$/)
    }, { timeout: 15_000 })
    const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as
      { type: string; webSocketDebuggerUrl: string }[]
    ws = new WebSocket(tabs.find(tab => tab.type === 'page')!.webSocketDebuggerUrl)
    const socket = ws
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true })
      socket.addEventListener('error', () => reject(new Error('DevTools connection failed')), { once: true })
    })
    let sequence = 0
    function send(method: string, params: object = {}) {
      return new Promise<any>((resolve, reject) => {
        const id = ++sequence
        function receive(event: MessageEvent) {
          const answer = JSON.parse(String(event.data))
          if (answer.id !== id) return
          socket.removeEventListener('message', receive)
          if (answer.error) reject(new Error(answer.error.message))
          else resolve(answer.result)
        }
        socket.addEventListener('message', receive)
        socket.send(JSON.stringify({ id, method, params }))
      })
    }
    const evaluate = async (expression: string) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value
    const query = (label: string) => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)})`
    async function button(label: string) {
      await vi.waitFor(async () => { expect(await evaluate('Boolean(' + query(label) + ')')).toBe(true) })
      await evaluate(query(label) + '.click()')
    }
    async function signIn(value: string) {
      await vi.waitFor(async () => { expect(await evaluate("Boolean(document.querySelector('#control-key'))")).toBe(true) })
      await evaluate(`(()=>{const i=document.querySelector('#control-key'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(value)}); i.dispatchEvent(new Event('input',{bubbles:true}));})()`)
      await button('连接')
    }
    await send('Page.navigate', { url: url + '/console#/nodes' })
    await signIn(viewer)
    await vi.waitFor(async () => { expect(await evaluate('document.body.innerText.includes("执行节点")')).toBe(true) })
    expect(await evaluate('Boolean(' + query(shortCode ? '号码一致，同意' : '轮换 Android 配对密钥') + ')')).toBe(false)
    await evaluate('sessionStorage.clear()')
    await send('Page.reload', { ignoreCache: true })
    await signIn(operator)
    if (shortCode !== undefined) {
      await vi.waitFor(async () => {
        expect(await evaluate(query('号码一致，同意') + '?.getAttribute("aria-label")')).toBe(`手机上的配对码是 ${shortCode}，同意配对`)
      })
      await button('号码一致，同意')
      await vi.waitFor(async () => { expect(await evaluate('document.body.innerText.includes("已同意，等待手机领取配对结果。")')).toBe(true) })
      await send('Browser.close').catch(()=>undefined)
      return ''
    }
    await button('轮换 Android 配对密钥')
    await button('确认轮换')
    let token = ''
    await vi.waitFor(async () => {
      token = await evaluate('document.querySelector("[aria-label=手机节点配对] code")?.textContent') ?? ''
      if (!/^[\w-]{43}$/.test(token)) {
        const status = await evaluate('document.querySelector("[aria-label=手机节点配对] [role=status]")?.firstChild?.textContent')
        throw new Error(typeof status === 'string' && !token ? status : 'No replacement bearer in the panel')
      }
    }, { timeout: 10_000 })
    expect(await evaluate(`[localStorage,sessionStorage].some(s=>JSON.stringify(s).includes(${JSON.stringify(token)}))`)).toBe(false)
    await button('完成并隐藏')
    expect(await evaluate(`document.body.innerText.includes(${JSON.stringify(token)})`)).toBe(false)
    await send('Browser.close').catch(() => undefined)
    return token
  } finally {
    ws?.close()
    if (child.exitCode === null && child.pid !== undefined) child.kill()
    if (child.exitCode === null && child.pid !== undefined) {
      await new Promise<void>(resolve => child.once('exit', () => resolve()))
    }
  }
}
