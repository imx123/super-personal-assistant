/**
 * The backends one node offers, by the id that names them.
 *
 * The registry is an object a node owns, never a global: a second node owns a second registry, and nothing reaches across.
 * It answers the two questions the node asks about its own backends — which one is this, and what can it do — and it owns the
 * index of the runtime backend Sessions, so a runtime Session is always found under the whole tuple.
 *
 * A backend id names one backend inside one node, so registering a second adapter under an id that is already taken is
 * refused: two adapters that share an id would share every runtime Session id as well, and the node could no longer tell
 * their Sessions apart.
 */
import type { BackendCapabilities } from '../../shared/protocol.ts'
import { BackendSessionIndex, type BackendAdapter } from '../adapter.ts'

/** The backends of one node, and the runtime Sessions they run. */
export class BackendRegistry {
  /** The node these backends run on. */
  readonly nodeId: string
  /** The runtime backend Sessions this node knows, keyed by the whole tuple. */
  readonly sessions = new BackendSessionIndex()
  private readonly byId = new Map<string, BackendAdapter>()

  constructor(options: { readonly nodeId: string }) {
    this.nodeId = options.nodeId
  }

  /**
   * Add one backend to this node.
   *
   * The backend id must be free: an id that is already taken names another backend, and a second adapter under it would make
   * two different backends answer to one name.
   */
  register(adapter: BackendAdapter): void {
    if (this.byId.has(adapter.backendId)) {
      throw new Error('The node ' + this.nodeId + ' already offers a backend with the id ' + adapter.backendId)
    }
    this.byId.set(adapter.backendId, adapter)
  }

  /** The backend with that id, when this node offers one. */
  adapter(backendId: string): BackendAdapter | undefined {
    return this.byId.get(backendId)
  }

  /** Every backend this node offers, in the order they were registered. */
  adapters(): readonly BackendAdapter[] {
    return [...this.byId.values()]
  }

  /** What the backend with that id can really do, when this node offers one. */
  capabilitiesOf(backendId: string): BackendCapabilities | undefined {
    return this.byId.get(backendId)?.capabilities()
  }

  /** The capability names the backend with that id advertises, when this node offers one. */
  protocolCapabilitiesOf(backendId: string): readonly string[] {
    return this.byId.get(backendId)?.protocolCapabilities() ?? []
  }
}
