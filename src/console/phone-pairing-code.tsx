import { useEffect,useRef,useState,type ReactElement } from 'react'
import { decideAndroidCodePairing,messageOf,readAndroidCodePairing,type AndroidCodePairing } from './api.ts'

export function AndroidShortCodePanel(): ReactElement | null {
  const [view,setView] = useState<AndroidCodePairing>()
  const [status,setStatus] = useState('')
  const [busy,setBusy] = useState(false)
  const [revoke,setRevoke] = useState<string>()
  const pending = useRef(false)
  const local = typeof location !== 'undefined' && location.protocol === 'http:'
    && ['localhost','127.0.0.1','[::1]'].includes(location.hostname)
  useEffect(() => {
    if (!local) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const update = async () => {
      try {
        const result = await readAndroidCodePairing()
        if (current) setView(result)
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
    setStatus('')
    void decideAndroidCodePairing(id,action).then(() => {
      setStatus(action==='approve' ? '已同意，等待手机领取配对结果。'
        : action==='reject' ? '已拒绝这次请求。' : '已解除配对，旧连接凭据立即失效。')
      setView(previous=>previous && { ...previous,pending:previous.pending.filter(row=>row.id!==id),
        devices:action==='revoke' ? previous.devices.filter(row=>row.nodeId!==id) : previous.devices })
      setRevoke(undefined)
    }, (error: unknown)=>setStatus(messageOf(error))).finally(()=>{ pending.current=false;setBusy(false) })
  }
  return <section className="memory-block" aria-label="手机六位码配对">
    <h3>手机六位码配对</h3>
    {view.enabled
      ? <p className="quiet">手机输入电脑的 HTTPS 地址或 Tailnet 名称，点「配对」。只同意与你手上手机屏幕完全相同的六位码。</p>
      : <p className="quiet">尚未核验手机用的 HTTPS 入口。先确保 Windows 可验证现有 HTTPS 证书；若入口使用私有证书，在试用部署中配置它的公开叶证书。</p>}
    {view.enabled && view.pending.length===0 ? <p>等待手机发起配对</p> : null}
    {view.pending.map(row=><div className="setting" key={row.id}>
      <span><b>{row.label}</b><span className="quiet">配对码 <strong>{row.code}</strong></span></span>
      <div className="detail-actions">
        <button type="button" className="action primary" disabled={busy} onClick={()=>act(row.id,'approve')}
          aria-label={`手机上的配对码是 ${row.code}，同意配对`}>号码一致，同意</button>
        <button type="button" className="action" disabled={busy} onClick={()=>act(row.id,'reject')}>拒绝</button>
      </div>
    </div>)}
    {view.devices.map(row=><div className="setting" key={row.nodeId}>
      <span><b>{row.label}</b><span className="quiet">已配对 · {row.nodeId}</span></span>
      {revoke===row.nodeId
        ? <div className="detail-actions"><button type="button" className="action" disabled={busy}
          onClick={()=>act(row.nodeId,'revoke')}>确认解除配对</button>
          <button type="button" className="action" onClick={()=>setRevoke(undefined)}>取消</button></div>
        : <button type="button" className="action" disabled={busy} onClick={()=>setRevoke(row.nodeId)}>解除配对</button>}
    </div>)}
    {status ? <p role="status">{status}</p> : null}
  </section>
}
