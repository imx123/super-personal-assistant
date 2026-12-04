import { useEffect, useRef, useState, type ReactElement } from 'react'
import { ConsoleApiError, messageOf, readAndroidPairing, rotateAndroidPairing, type AndroidPairingView } from './api.ts'

/** The replacement bearer is response-only and held solely in this mounted panel. */
export function AndroidPairingControl(): ReactElement | null {
  const [view, setView] = useState<AndroidPairingView>()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [token, setToken] = useState('')
  const [status, setStatus] = useState('')
  const pending = useRef(false)
  const active = useRef(false)
  const local = typeof location !== 'undefined' && location.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)

  useEffect(() => {
    if (!local) return
    active.current = true
    void readAndroidPairing().then(data => { if (active.current) setView(data) }, () => {})
    return () => { active.current = false }
  }, [local])

  if (!view) return null

  function rotate(current: AndroidPairingView) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setStatus('')
    void rotateAndroidPairing(current.revision).then(result => {
      if (!active.current) return
      setView({ nodeId: result.nodeId, revision: result.revision })
      setToken(result.token)
      setConfirm(false)
    }).catch((error: unknown) => {
      if (!active.current) return
      setConfirm(false)
      setStatus(error instanceof ConsoleApiError ? messageOf(error)
        : '没有收到轮换结果，不要假定旧密钥仍有效。刷新后如有需要，可以重新轮换。')
      // A stale or lost response must never automatically rotate again.
      void readAndroidPairing().then(data => { if (active.current) setView(data) }, () => {})
    }).finally(() => {
      pending.current = false
      if (active.current) setBusy(false)
    })
  }

  return <section className="memory-block" aria-label="手机节点配对">
    <h3>旧版手机配对凭据：{view.nodeId}</h3>
    <p className="quiet">立即更换这个 Android 节点的连接密钥，无需重启 Windows 控制面，不变更安装公钥或历史任务。</p>
    {!confirm && !token ? <button type="button" className="action" disabled={busy}
      onClick={() => { setStatus(''); setConfirm(true) }}>轮换 Android 配对密钥</button> : null}
    {confirm ? <div>
      <p>确认后旧密钥立即失效，手机会断开。请在手机「Windows 配对 / 网络」只替换 Bearer，保留原地址、指纹和安装公钥，再保存或连接。</p>
      <button type="button" className="action" disabled={busy} onClick={() => rotate(view)}>确认轮换</button>
      <button type="button" className="action" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
    </div> : null}
    {token ? <div role="status">
      <p>轮换已生效。这是新 Bearer，仅在本次成功响应中显示；关闭或离开后无法再次读取。</p>
      <code style={{ overflowWrap: 'anywhere', userSelect: 'all' }}>{token}</code>
      <p><button type="button" className="action" onClick={() => { setToken(''); setStatus('已隐藏新密钥。') }}>完成并隐藏</button></p>
    </div> : null}
    {status ? <p role="status">{status}</p> : null}
  </section>
}
