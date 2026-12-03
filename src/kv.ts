/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { PmReportFacts } from './control/pm-report.ts'
import type { ReportCallRecord } from './control/report-call.ts'
import type { PermissionChangeRecord, PermissionConflict, PermissionConvergenceState, PermissionDeviceState,
  PermissionLedgerEntry, PermissionLogEntry, PermissionScopeState } from './control/permission-sync.ts'
import type { SettingsSave } from './policy.ts'
import type { SessionRecord } from './shared/protocol.ts'
import type { Retry } from './sources/github.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID and whether the default User Session policy entry was seeded. */
  runtime: { masterId: record<string>('master-id'), mainSessionPolicySeeded: record<boolean>('main-session-policy-seeded') },
  /** DSH archive reconciliation: the Session ids observed archived at the last reconcile. */
  archive: { sessionSnapshot: record<string[]>('archive/session-snapshot') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Standalone control-plane kernel: persisted Session records, keyed by Session id. Session tokens stay in memory only. */
  control: { session: family<SessionRecord, [sessionId: string]>('control/session:'),
    /**
     * The call-level ledger of Worker reports, keyed by the Session and the call's own id.
     *
     * It lives in the domain's own KV area, so a report and its ledger entry are written in one transaction: a report can
     * never be written without being recorded, and a recorded call is never forgotten by a restart.
     */
    reportCall: family<ReportCallRecord, [scope: string, callId: string]>('control/report-call:'),
    /** The latest PM notification held back by a pause, one per Ticket. */
    deferredPmReport: family<{ facts: PmReportFacts; ledgerKey?: Key<ReportCallRecord> }, [ticketId: string]>('control/deferred-pm-report:'),
    /**
     * The trust generation of the node, with the node generation it belongs to.
     *
     * It advances whenever the node's registration or its continuity changed: a control plane that restarted cannot prove
     * that the old connection is still there, so it starts a new trust generation rather than trusting the old one.
     */
    nodeTrust: record<{ generation: string; epoch: number }>('control/node-trust'),
    /**
     * The run of a node, by node id.
     *
     * A node that restarts counts its events from 1 again and loses every Session it held in memory, so the id of its
     * process is what tells a restart from a lost network. It is kept per node and outlives a restart of this control
     * plane, so a node that restarted while this control plane was down is still told apart from one that only lost its
     * connection.
     */
    nodeBoot: family<{ bootId: string; previousBootId?: string }, [nodeId: string]>('control/node-boot:'),
    /**
     * The lifecycle generation of a managed Session, by Session id.
     *
     * It advances when the Session's life was ended and a person started it again. A refresh of the Session's credential
     * does not advance it, and neither does an ensure that found the Session missing after the node came back: a new
     * token is a new credential, not a new life.
     */
    sessionEpoch: family<number, [sessionId: string]>('control/session-epoch:'),
    /**
     * The permission sync domain: the changes the devices made, the ledger of the ones that were accepted, the
     * convergence state of every permission object, the open conflicts, the cursor of every device and the log the
     * distribution is read from.
     *
     * They live in the control plane's own file, next to the records they point at, so one snapshot of that file takes
     * the permission state and everything it refers to together.
     */
    permission: {
      /** The change records themselves, by their own id. */
      change: family<PermissionChangeRecord, [changeId: string]>('control/permission-change:'),
      /** Signed changes waiting for a causal predecessor. The signature itself is discarded. */
      pending: family<PermissionChangeRecord, [changeId: string]>('control/permission-pending:'),
      /** The ledger of the accepted changes: what a change id was answered with, and by which device. */
      ledger: family<PermissionLedgerEntry, [changeId: string]>('control/permission-ledger:'),
      /** The convergence state of one permission object, by the key of the object. */
      scope: family<PermissionScopeState, [scopeKey: string]>('control/permission-scope:'),
      /** The conflict that is open on one permission object, by the key of the object. */
      conflict: family<PermissionConflict, [scopeKey: string]>('control/permission-conflict:'),
      /** The cursor of one device: its epoch, its numbering and how far it has seen. */
      device: family<PermissionDeviceState, [deviceId: string]>('control/permission-device:'),
      /** The converged version of the whole permission domain. */
      convergence: record<PermissionConvergenceState>('control/permission-convergence'),
      /** The log the distribution is read from, by the version it was written at. */
      log: family<PermissionLogEntry, [revision: number]>('control/permission-log:') } },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}
