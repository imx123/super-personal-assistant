import { useEffect, useRef, useState, type ReactElement } from 'react'
import { decideAndroidCodePairing, messageOf, readAndroidCodePairing, type AndroidCodePairing } from './api.ts'
import { pairingClock as clock } from './phone-pairing.tsx'
import { LedgerRow, Segmented, StateMark, type WorkState } from './primitives.tsx'

/** How one line of a pairing reads: the state the control plane confirmed, and the word for it. */
interface Line { state: WorkState; word: string }

/**
 * The phone's six-digit pairing: the requests waiting for a person, and the phones that are already paired.
 *
 * A request is not paired until the phone has collected the result, so an agreed request reads as unconfirmed and
 * never as a finished pairing. A device the control plane still holds a grant for is the one thing that reads as
 * confirmed.
 */
export function AndroidShortCodePanel(): ReactElement | null {
  const [view, setView] = useState<AndroidCodePairing>()
  const [status, setStatus] = useState<{ line: Line; text: string }>()
  const [busy, setBusy] = useState(false)
  const [revoke, setRevoke] = useState<string>()
  const [tab, setTab] = useState<'pending' | 'devices'>('pending')
  const pending = useRef(false)
  const seen = useRef(0)
  const local = typeof location !== 'undefined' && location.protocol === 'http:'
    && ['localhost','127.0.0.1','[::1]'].includes(location.hostname)
  useEffect(() => {
    if (!local) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const update = async () => {
      try {
        const result = await readAndroidCodePairing()
        if (current) {
          setView(result)
          // A request that waits for the person shows itself, even while the other list is on screen.
          if (result.pending.length > seen.current) setTab('pending')
          seen.current = result.pending.length
        }
      } catch {
        if (current) setView(undefined)
      } finally {
        if (current) timer=setTimeout(() => { if (document.hidden) timer=setTimeout(update,2_000); else void update() },2_000)
      }
    }
    void update()
    return () => { current=false; clearTimeout(timer) }
  },[local])
  if (!view) return null
  const act = (id: string, action:'approve'|'reject'|'revoke') => {
    if (pending.current) return
    pending.current=true
    setBusy(true)
    setStatus(undefined)
    void decideAndroidCodePairing(id,action).then(() => {
      setStatus(action==='approve'
        ? { line: { state: 'unconfirmed', word: '等待手机领取配对结果' }, text: '已同意，等待手机领取配对结果。' }
        : action==='reject'
          ? { line: { state: 'stopped', word: '已拒绝这次请求' }, text: '已拒绝这次请求。' }
          : { line: { state: 'stopped', word: '已解除配对' }, text: '已解除配对，旧连接凭据立即失效。' })
      setView(previous=>previous && { ...previous,pending:previous.pending.filter(row=>row.id!==id),
        devices:action==='revoke' ? previous.devices.filter(row=>row.nodeId!==id) : previous.devices })
      setRevoke(undefined)
    }, (error: unknown)=>setStatus({ line: { state: 'flag', word: '配对操作未完成' }, text: messageOf(error) }))
      .finally(()=>{ pending.current=false;setBusy(false) })
  }
  // The state of the panel as a whole: a request that waits for the person comes first, then an agreed request that
  // the phone has not collected yet, then the quiet wait for a phone that has not asked.
  const line: Line = !view.enabled ? { state: 'stopped', word: '尚未核验 HTTPS 入口' }
    : view.pending.length ? { state: 'flag', word: '等待你确认' }
      : status?.line.state === 'unconfirmed' ? status.line
        : { state: 'waiting', word: '等待手机发起配对' }
  return <section className="section" aria-label="手机六位码配对">
    <div className="section-heading">
      <h3>手机六位码配对</h3>
      <StateMark state={line.state} word={line.word} />
    </div>
    {view.enabled
      ? <p className="quiet">手机输入电脑的 HTTPS 地址或 Tailnet 名称，点「配对」。只同意与你手上手机屏幕完全相同的六位码。</p>
      : <p className="quiet">尚未核验手机用的 HTTPS 入口。先确保 Windows 可验证现有 HTTPS 证书；若入口使用私有证书，在试用部署中配置它的公开叶证书。</p>}
    <Segmented label="配对记录" value={tab} onChange={value => setTab(value as 'pending' | 'devices')}
      options={[{ value: 'pending', label: `待确认 ${view.pending.length}` },
        { value: 'devices', label: `已配对 ${view.devices.length}` }]} />
    {tab === 'pending'
      ? view.pending.length === 0
        ? <p className="empty">{view.enabled ? '等待手机发起配对' : '尚未核验手机用的 HTTPS 入口，现在配不了。'}</p>
        : <ul className="ledger-list" aria-label="等待确认的配对请求">
          {view.pending.map(row => <LedgerRow key={row.id}
            title={`配对码 ${row.code}`}
            line={{ state: 'flag', word: '等待你确认' }}
            facts={[row.label, `有效期至 ${clock(row.expiresAt)}`]}
            actions={<>
              <button type="button" className="action primary" disabled={busy} onClick={()=>act(row.id,'approve')}
                aria-label={`手机上的配对码是 ${row.code}，同意配对`}>号码一致，同意</button>
              <button type="button" className="action" disabled={busy} onClick={()=>act(row.id,'reject')}>拒绝</button>
            </>} />)}
        </ul>
      : view.devices.length === 0
        ? <p className="empty">还没有已配对的手机。</p>
        : <ul className="ledger-list" aria-label="已配对的手机">
          {view.devices.map(row => <LedgerRow key={row.nodeId}
            title={row.label}
            line={{ state: 'live', word: '已配对' }}
            facts={[`节点 ${row.nodeId}`]}
            actions={revoke===row.nodeId
              ? <><button type="button" className="action" disabled={busy}
                onClick={()=>act(row.nodeId,'revoke')}>确认解除配对</button>
                <button type="button" className="action" onClick={()=>setRevoke(undefined)}>取消</button></>
              : <button type="button" className="action" disabled={busy} onClick={()=>setRevoke(row.nodeId)}>解除配对</button>} />)}
        </ul>}
    {status ? <p role="status"><StateMark state={status.line.state} word={status.line.word} /> {status.text}</p> : null}
  </section>
}
