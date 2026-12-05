import { useEffect, useRef, useState, type ReactElement } from 'react'
import { ConsoleApiError, messageOf, readAndroidPairing, rotateAndroidPairing, type AndroidPairingView } from './api.ts'
import { Slip, StateMark, type SlipScan, type WorkState } from './primitives.tsx'

/** How one line of a pairing reads: the state the control plane confirmed, and the word for it. */
interface Line { state: WorkState; word: string }

/** The time of a pairing record, as a person reads it. */
export function pairingClock(at: number): string {
  const moment = new Date(at)
  if (Number.isNaN(moment.getTime())) return '—'
  return moment.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * The Android node's older pairing credential, and the rotation of it.
 *
 * The credential is one record: the node it belongs to, the version of the key the control plane holds, and every scan
 * since. A rotation that came back is confirmed by the control plane's own answer; a rotation whose answer never
 * arrived leaves the old key in doubt, and the panel says so instead of pretending it still works.
 */
export function AndroidPairingControl(): ReactElement | null {
  const [view, setView] = useState<AndroidPairingView>()
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [token, setToken] = useState('')
  const [status, setStatus] = useState<{ line: Line; text: string }>()
  const [log, setLog] = useState<SlipScan[]>([])
  const pending = useRef(false)
  const active = useRef(false)
  const local = typeof location !== 'undefined' && location.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)

  useEffect(() => {
    if (!local) return
    active.current = true
    void readAndroidPairing().then(data => {
      if (!active.current) return
      setView(data)
      setLog([{ at: pairingClock(Date.now()), text: '控制面读到了这个节点的当前配对凭据', tone: 'current' }])
    }, () => {})
    return () => { active.current = false }
  }, [local])

  if (!view) return null

  function rotate(current: AndroidPairingView) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setStatus(undefined)
    void rotateAndroidPairing(current.revision).then(result => {
      if (!active.current) return
      setView({ nodeId: result.nodeId, revision: result.revision })
      setToken(result.token)
      setConfirm(false)
      setLog(previous => [...previous,
        { at: pairingClock(Date.now()), text: '轮换已生效，旧密钥立即失效', tone: 'current' }])
    }).catch((error: unknown) => {
      if (!active.current) return
      setConfirm(false)
      const refused = error instanceof ConsoleApiError
      setStatus({
        line: { state: 'flag', word: refused ? '轮换未生效' : '没有收到轮换结果' },
        text: refused ? messageOf(error)
          : '没有收到轮换结果，不要假定旧密钥仍有效。刷新后如有需要，可以重新轮换。',
      })
      setLog(previous => [...previous,
        { at: pairingClock(Date.now()), text: '没有收到轮换结果，旧密钥是否仍有效未知', tone: 'flag' }])
      // A stale or lost response must never automatically rotate again.
      void readAndroidPairing().then(data => { if (active.current) setView(data) }, () => {})
    }).finally(() => {
      pending.current = false
      if (active.current) setBusy(false)
    })
  }

  // The state of the credential as a whole: a rotation that failed asks for the person, a rotation that came back is
  // confirmed, and a rotation waiting for a signature is still waiting.
  const line: Line = status?.line.state === 'flag' ? status.line
    : token ? { state: 'live', word: '轮换已生效' }
      : confirm ? { state: 'waiting', word: '等待你确认轮换' }
        : { state: 'live', word: '当前密钥在用' }

  return <section className="section" aria-label="手机节点配对">
    <div className="section-heading">
      <h3>旧版手机配对凭据</h3>
      <StateMark state={line.state} word={line.word} />
    </div>
    <p className="quiet">立即更换这个 Android 节点的连接密钥，无需重启 Windows 控制面，不变更安装公钥或历史任务。</p>
    <Slip no={view.nodeId} title={`Android 节点 ${view.nodeId}`}
      fields={[
        { label: '节点标识', value: view.nodeId },
        { label: '密钥版本', value: view.revision },
        { label: '状态', value: line.word },
      ]}
      log={log}
      note="面单只记录控制面自己的事实；手机是否已经连上不在这里。" />
    {!confirm && !token ? <div className="detail-actions">
      <button type="button" className="action" disabled={busy}
        onClick={() => { setStatus(undefined); setConfirm(true) }}>轮换 Android 配对密钥</button>
    </div> : null}
    {confirm ? <div>
      <p className="settings-description">确认后旧密钥立即失效，手机会断开。请在手机「Windows 配对 / 网络」只替换 Bearer，保留原地址、指纹和安装公钥，再保存或连接。</p>
      <div className="detail-actions">
        <button type="button" className="action" disabled={busy} onClick={() => rotate(view)}>确认轮换</button>
        <button type="button" className="action" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
      </div>
    </div> : null}
    {token ? <div role="status">
      <p>轮换已生效。这是新 Bearer，仅在本次成功响应中显示；关闭或离开后无法再次读取。</p>
      <code style={{ overflowWrap: 'anywhere', userSelect: 'all' }}>{token}</code>
      <div className="detail-actions">
        <button type="button" className="action" onClick={() => { setToken(''); setStatus({ line: { state: 'live', word: '当前密钥在用' }, text: '已隐藏新密钥。' }) }}>完成并隐藏</button>
      </div>
    </div> : null}
    {status ? <p role="status"><StateMark state={status.line.state} word={status.line.word} /> {status.text}</p> : null}
  </section>
}
