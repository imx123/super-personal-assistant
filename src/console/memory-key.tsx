/**
 * The console's form for the key an Android installation signs its user confirmations with.
 *
 * The phone copies a small public JSON — the installation, the key id and the public key — and the operator registers it
 * here. The form is small on purpose: it names the node the key belongs to, shows exactly what will be sent, and asks
 * once more before it sends anything.
 *
 * What it never does: it does not keep what was pasted, it does not put any of it into the address, and it never shows a
 * private key or a node token. A paste that carries a field the route does not know is refused by its field names alone,
 * and the paste itself is dropped rather than left on the screen.
 *
 * The form is a component of its own because two pages open it: the long-term memory page and the node deployment page.
 * It reads nothing and starts nothing by itself — the nodes it offers are given to it — and it writes only through the
 * console's own API.
 *
 * It is a waybill like every other record of this console: the fields below are what the operator may write, the paper slip
 * above them is what will actually be sent, and the scan log on that slip is the form's own history — what was read, what
 * was asked for, and what the control plane answered.
 */
import { useState, type ReactElement } from 'react'
import { ConsoleApiError, messageOf, registerMemoryStatementKey, revokeMemoryStatementKey,
  type MemoryStatementKeyView } from './api.ts'
import { Slip, type SlipScan } from './primitives.tsx'

/** One node the key may be registered for. */
export interface MemoryKeyNode {
  /** The node's own id: the one the route names. */
  value: string
  /** The name the console shows beside it. */
  label: string
}

/** The fields a pasted JSON may carry, and nothing else. */
const PASTED_FIELDS: readonly string[] = ['installationId', 'keyId', 'publicKey', 'nodeId']

/** What one pasted JSON carries, or why it may not be read. */
type Pasted =
  | { ok: true; installationId: string; keyId: string; publicKey: string; nodeId?: string }
  | { ok: false; reason: string; secret: boolean }

/**
 * Read the JSON the operator pasted from the phone.
 *
 * A paste that is not JSON is refused, and so is a paste that carries a field this route does not know: the phone's own
 * file may hold a private key or a node token, and the console neither shows nor sends them. Only the names of the
 * refused fields are named back — their values are never read.
 */
function readPasted(text: string): Pasted {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: '这不是一份 JSON。请粘贴手机上那段公开公钥 JSON。', secret: false }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: '这份内容不是一个对象。请粘贴手机上那段公开公钥 JSON。', secret: false }
  }
  const record = parsed as Record<string, unknown>
  const refused = Object.keys(record).filter(name => !PASTED_FIELDS.includes(name))
  if (refused.length > 0) {
    return {
      ok: false,
      reason: `这份 JSON 里有控制台不接受的字段：${refused.join('、')}。`
        + '只复制公开公钥那几项，不要复制私钥或节点密钥。',
      secret: true,
    }
  }
  const problems: string[] = []
  const read = (name: string): string | undefined => {
    const raw = record[name]
    if (raw === undefined) return undefined
    if (typeof raw !== 'string' || raw.trim() === '') {
      problems.push(name)
      return undefined
    }
    return raw.trim()
  }
  const installationId = read('installationId')
  const keyId = read('keyId')
  const publicKey = read('publicKey')
  const nodeId = read('nodeId')
  if (problems.length > 0) {
    return { ok: false, reason: `这份 JSON 里的 ${problems.join('、')} 不是一段非空的文字。`, secret: false }
  }
  if (installationId === undefined || keyId === undefined || publicKey === undefined) {
    return { ok: false, reason: '这份 JSON 缺少 installationId、keyId 或 publicKey 里的一个。', secret: false }
  }
  return nodeId === undefined
    ? { ok: true, installationId, keyId, publicKey }
    : { ok: true, installationId, keyId, publicKey, nodeId }
}

/** Whether a value may name an installation or a key, as the control plane reads it. */
function isIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !/[^\w.:@-]/.test(value)
}

/** Whether a text may be the base64url form of a public key, as the control plane reads it. */
function isBase64Url(value: string): boolean {
  return value.length > 0 && value.length <= 1024 && /^[A-Za-z0-9_-]+$/.test(value) && value.length % 4 !== 1
}

/** Why an action failed, in the console's own words. */
function refusalWording(reason: unknown): string {
  // A read-only key reaches every read and no write: the console says which key is needed instead of repeating the refusal.
  if (reason instanceof ConsoleApiError && reason.status === 403) {
    return '只读密钥只能查看，不能登记或撤销：这一步需要控制台连接密钥。'
  }
  return `操作失败：${messageOf(reason)}`
}

/** What a registration did, in the console's own words. */
function registeredWording(key: MemoryStatementKeyView): string {
  return `已登记：节点 ${key.nodeId} 的安装 ${key.installationId} 现在用密钥 ${key.keyId} 签名确认。`
}

/** What a revocation did, in the console's own words. */
function revokedWording(key: MemoryStatementKeyView): string {
  return `已撤销：节点 ${key.nodeId} 的安装 ${key.installationId} 的密钥 ${key.keyId} 已经不能再签名。`
}

/** The moment of one step, as the slip's scan log reads it. */
function timeOf(at: Date): string {
  return at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * The form: read the phone's public JSON, name the node, and register or revoke the key.
 *
 * The three values may be pasted as one JSON or typed one by one. The node may be picked from the nodes the control
 * plane really holds or written by hand, and a JSON that names a node of its own fills that field as the default.
 *
 * Nothing is sent before the operator has seen what will be sent and confirmed it: the buttons open a confirmation that
 * names the node, the installation and the key, and only the confirmation writes.
 */
export function MemoryKeyForm(props: {
  /** The nodes the control plane really holds. */
  nodes: MemoryKeyNode[]
  /** The node this form was opened for, when it was opened for one. */
  defaultNodeId?: string
  /** The person gave the form up. */
  onClose?: () => void
}): ReactElement {
  const [pasted, setPasted] = useState('')
  const [installationId, setInstallationId] = useState('')
  const [keyId, setKeyId] = useState('')
  const [publicKey, setPublicKey] = useState('')
  const [nodeId, setNodeId] = useState(props.defaultNodeId ?? '')
  const [pasteError, setPasteError] = useState('')
  /** Which action waits for its confirmation. */
  const [confirming, setConfirming] = useState<'register' | 'revoke' | ''>('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** What this form has done so far: the scan log on the slip. */
  const [scans, setScans] = useState<SlipScan[]>([])

  const node = nodeId.trim()
  const installation = installationId.trim()
  const keyName = keyId.trim()
  const keyMaterial = publicKey.trim()
  const known = props.nodes.some(item => item.value === node)

  /** What the registration still misses. */
  const missingRegister: string[] = []
  if (node === '') missingRegister.push('节点 ID')
  if (!isIdentifier(installation)) missingRegister.push('安装 ID')
  if (!isIdentifier(keyName)) missingRegister.push('密钥 ID')
  if (!isBase64Url(keyMaterial)) missingRegister.push('公钥')
  /** What the revocation still misses: it finds the key by the installation and the key id alone. */
  const missingRevoke: string[] = []
  if (node === '') missingRevoke.push('节点 ID')
  if (!isIdentifier(installation)) missingRevoke.push('安装 ID')
  if (!isIdentifier(keyName)) missingRevoke.push('密钥 ID')

  /** One more step of this form's own history. */
  const scan = (text: string): void => {
    setScans(current => [...current, { at: timeOf(new Date()), text }])
  }

  /**
   * Read the JSON the operator pasted, and fill the fields it carries.
   *
   * A node the paste names is the default: it fills the field when the operator has not chosen another one. When the
   * form was opened for one node and the paste names another, the paste does not decide — the operator is told, and the
   * field keeps what it holds.
   */
  const read = (): void => {
    const text = pasted.trim()
    if (text === '') return
    const parsed = readPasted(text)
    if (!parsed.ok) {
      setPasteError(parsed.reason)
      // A paste that may carry a credential is not kept on the screen: only its field names are named back.
      if (parsed.secret) setPasted('')
      return
    }
    setInstallationId(parsed.installationId)
    setKeyId(parsed.keyId)
    setPublicKey(parsed.publicKey)
    // What was pasted is public and now lives in the three fields: the box itself is emptied.
    setPasted('')
    scan('读取了手机上的公开 JSON')
    const said = parsed.nodeId
    const current = nodeId.trim()
    const opened = props.defaultNodeId ?? ''
    if (said !== undefined && (current === '' || current === opened)) setNodeId(said)
    if (said !== undefined && opened !== '' && opened !== said) {
      setPasteError(`这份 JSON 说的节点是 ${said}，而这个表单是为 ${opened} 打开的。请确认要登记到哪个节点。`)
      return
    }
    setPasteError('')
  }

  /** Register the key of one installation, after the operator confirmed what will be sent. */
  const register = (): void => {
    if (busy || missingRegister.length > 0) return
    setBusy(true)
    setError('')
    setStatus('')
    scan('操作员确认登记这把公钥')
    void registerMemoryStatementKey({ nodeId: node, installationId: installation, keyId: keyName, publicKey: keyMaterial })
      .then(answer => {
        setStatus(registeredWording(answer.key))
        setConfirming('')
        scan('控制面登记了这把公钥')
      }, (reason: unknown) => {
        setError(refusalWording(reason))
      })
      .finally(() => { setBusy(false) })
  }

  /** Take the key of one installation away, after the operator confirmed what will be taken. */
  const revoke = (): void => {
    if (busy || missingRevoke.length > 0) return
    setBusy(true)
    setError('')
    setStatus('')
    scan('操作员确认撤销这把公钥')
    void revokeMemoryStatementKey({ nodeId: node, installationId: installation, keyId: keyName })
      .then(answer => {
        setStatus(revokedWording(answer.key))
        setConfirming('')
        scan('控制面撤销了这把公钥')
      }, (reason: unknown) => {
        setError(refusalWording(reason))
      })
      .finally(() => { setBusy(false) })
  }

  return (
    <div className="memory-form" aria-label="登记 Android 安装确认公钥">
      <label htmlFor="memory-key-json">
        <span>手机上复制的公开 JSON</span>
        <textarea id="memory-key-json" rows={3} value={pasted} spellCheck={false} disabled={busy}
          placeholder={'{"installationId":"…","keyId":"…","publicKey":"…"}'}
          onChange={event => setPasted(event.target.value)} />
      </label>
      <div className="detail-actions">
        <button type="button" className="action" onClick={read} disabled={busy || pasted.trim() === ''}>
          读取这份 JSON
        </button>
      </div>
      {pasteError !== '' ? <p className="notice warning">{pasteError}</p> : null}

      {/* The waybill of this registration: what the control plane will be told, and what this form has done so far. */}
      <Slip no={installation === '' ? '未填写' : installation} title="这把公钥会怎样被登记"
        fields={[
          { label: '节点 ID', value: node === '' ? '—' : node },
          { label: '安装 ID', value: installation === '' ? '—' : installation },
          { label: '密钥 ID', value: keyName === '' ? '—' : keyName },
          { label: '公钥', value: keyMaterial === '' ? '—' : keyMaterial },
        ]}
        log={scans}
        note="这张面单只写公开公钥。私钥与节点密钥不会出现在这里，也不会被发走。" />

      <label htmlFor="memory-key-installation">
        <span>安装 ID（installationId）</span>
        <input id="memory-key-installation" value={installationId} spellCheck={false} disabled={busy}
          onChange={event => setInstallationId(event.target.value)} />
      </label>
      <label htmlFor="memory-key-id">
        <span>密钥 ID（keyId）</span>
        <input id="memory-key-id" value={keyId} spellCheck={false} disabled={busy}
          onChange={event => setKeyId(event.target.value)} />
      </label>
      <label htmlFor="memory-key-public">
        <span>公钥（publicKey，SPKI DER 的无填充 Base64URL）</span>
        <textarea id="memory-key-public" rows={2} value={publicKey} spellCheck={false} disabled={busy}
          onChange={event => setPublicKey(event.target.value)} />
      </label>
      <label htmlFor="memory-key-node-pick">
        <span>控制面里的节点</span>
        <select id="memory-key-node-pick" value={known ? node : ''} disabled={busy}
          onChange={event => { if (event.target.value !== '') setNodeId(event.target.value) }}>
          <option value="">手动填写</option>
          {props.nodes.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>
      <label htmlFor="memory-key-node">
        <span>节点 ID（nodeId）</span>
        <input id="memory-key-node" value={nodeId} spellCheck={false} disabled={busy}
          onChange={event => setNodeId(event.target.value)} />
      </label>

      {missingRegister.length > 0
        ? <p className="quiet">
          {`登记还差：${missingRegister.join('、')}。撤销只需要节点 ID、安装 ID 和密钥 ID。`}
        </p>
        : null}
      {node !== '' && !known && props.nodes.length > 0
        ? <p className="quiet">控制面目前没有列出这个节点；能不能登记由控制面自己判断。</p>
        : null}

      <div className="detail-actions">
        <button type="button" className="action primary"
          onClick={() => { setConfirming('register'); scan('操作员要求登记这把公钥') }}
          disabled={busy || missingRegister.length > 0}>登记这把公钥</button>
        <button type="button" className="action danger"
          onClick={() => { setConfirming('revoke'); scan('操作员要求撤销这把公钥') }}
          disabled={busy || missingRevoke.length > 0}>撤销这把公钥</button>
        {props.onClose === undefined
          ? null
          : <button type="button" className="action" onClick={props.onClose} disabled={busy}>收起</button>}
      </div>

      {confirming === 'register'
        ? <div className="memory-confirm">
          <span className="quiet">
            {`将登记：节点 ${node} 的安装 ${installation} 的密钥 ${keyName}。`
              + '同一把公钥登记多少次都是同一把；一把新公钥会让同一安装的旧公钥失效。'}
          </span>
          <span className="memory-action">
            <button type="button" className="action primary" onClick={register}
              aria-label={`确认登记节点 ${node} 的安装 ${installation} 的公钥`}
              disabled={busy || missingRegister.length > 0}>{busy ? '正在登记……' : '确认登记'}</button>
            <button type="button" className="action" onClick={() => setConfirming('')} disabled={busy}>取消</button>
          </span>
        </div>
        : null}
      {confirming === 'revoke'
        ? <div className="memory-confirm">
          <span className="quiet">
            {`将撤销：节点 ${node} 的安装 ${installation} 的密钥 ${keyName}。`
              + '撤销后这把密钥不能再签名；它之前签过的确认仍按原来的信任保留。'}
          </span>
          <span className="memory-action">
            <button type="button" className="action danger" onClick={revoke}
              aria-label={`确认撤销节点 ${node} 的安装 ${installation} 的公钥`}
              disabled={busy || missingRevoke.length > 0}>{busy ? '正在撤销……' : '确认撤销'}</button>
            <button type="button" className="action" onClick={() => setConfirming('')} disabled={busy}>取消</button>
          </span>
        </div>
        : null}

      {status !== '' ? <p className="notice success">{status}</p> : null}
      {error !== '' ? <p className="notice failure">{error}</p> : null}

    </div>
  )
}
