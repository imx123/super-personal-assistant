/**
 * The world's own components: the state line, the waybill, the tide timeline and the toolbar.
 *
 * State is never a coloured block. A line says it in one form and the word says it in another, so a reader who cannot
 * tell the lines apart still reads the word, and a reader who skims the lines still gets the state.
 */
import type { ReactElement, ReactNode } from 'react'

/** How one line of work stands. `flag` is the only state that asks the person for something. */
export type WorkState = 'live' | 'unconfirmed' | 'waiting' | 'stopped' | 'flag'

export function StateMark({ state, word }: { state: WorkState; word: string }): ReactElement {
  return (
    <span className="state-mark">
      <i className={`state-line is-${state}`} aria-hidden="true" />
      <span className="state-word">{word}</span>
    </span>
  )
}

/**
 * One record of a list the control plane keeps, as the console shows it: what the record is, the state word the record
 * itself carries, the facts beside it and the actions a person may take on it.
 *
 * The line form only repeats the word, so a state is never told apart by colour alone. What a record says is never
 * shown here: a delivery, a digest or a review carries the lower-trust words of a Session, and this shows the control
 * plane's own facts instead.
 */
/** A time of day or a date and time, as the control plane's own wording writes it. */
const STAMP = /\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}:\d{2}(?::\d{2})?/g

/**
 * One fact, with every timestamp in it set in the mono face: a time is a number a person compares, and the rest of the
 * sentence stays in the interface face. The wording itself is never changed.
 */
function factWithStamps(fact: string): ReactNode {
  const parts: ReactNode[] = []
  let last = 0
  for (const match of fact.matchAll(STAMP)) {
    const at = match.index ?? 0
    if (at > last) parts.push(fact.slice(last, at))
    parts.push(<span className="stamp" key={`${at}-${match[0]}`}>{match[0]}</span>)
    last = at + match[0].length
  }
  if (last === 0) return fact
  if (last < fact.length) parts.push(fact.slice(last))
  return parts
}

export function LedgerRow(props: { title: string; line: { state: WorkState; word: string };
  facts: readonly (string | null | undefined)[]; actions?: ReactNode }): ReactElement {
  const facts = props.facts.filter((fact): fact is string => !!fact)
  return (
    <li className="ledger-row">
      <div className="ledger-head">
        <span className="ledger-title">{props.title}</span>
        <StateMark state={props.line.state} word={props.line.word} />
      </div>
      {facts.length ? (
        <ul className="ledger-facts">
          {facts.map((fact, index) => <li key={index + '-' + fact}>{factWithStamps(fact)}</li>)}
        </ul>
      ) : null}
      {props.actions ? <div className="ledger-actions">{props.actions}</div> : null}
    </li>
  )
}
export interface SegmentedOption { value: string; label: string }

/** A small labelled group of choices; the pressed one is the one in force. */
export function Segmented({ label, options, value, onChange }: {
  label: string
  options: readonly SegmentedOption[]
  value: string
  onChange: (next: string) => void
}): ReactElement {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(option => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  )
}

export interface SlipField { label: string; value: string }
export interface SlipScan { at: string; text: string; tone?: 'current' | 'flag' }

/**
 * One task's own record: the fields it was created with, and every scan since. It is the one light surface on the
 * desk, so a record reads as paper rather than as another panel.
 */
export function Slip({ no, title, fields, log, note }: {
  no: string
  title: string
  fields: readonly SlipField[]
  log: readonly SlipScan[]
  note?: string
}): ReactElement {
  return (
    <section className="slip" aria-label={`${title} 的面单`}>
      <header className="slip-head">
        <b>{title}</b>
        <span className="slip-no">{no}</span>
      </header>
      <div className="slip-fields">
        {fields.map(field => (
          <div key={field.label}>
            <span>{field.label}</span>
            <b>{field.value}</b>
          </div>
        ))}
      </div>
      {note ? <p className="slip-note">{note}</p> : null}
      <ol className="slip-log">
        {log.map(scan => (
          <li key={`${scan.at}-${scan.text}`} className={scan.tone ? `is-${scan.tone}` : undefined}>
            <time>{scan.at}</time>
            <span><b>{scan.text}</b></span>
          </li>
        ))}
      </ol>
    </section>
  )
}

export interface TideChain {
  name: string
  /** The chain's progress as `[time, level]`, level between 0 and 1. */
  points: ReadonlyArray<readonly [number, number]>
  /** From this time on the chain is no longer confirmed; the curve is drawn dashed. */
  unconfirmedFrom?: number
  /** A time at which the chain asked the person for something. */
  flagAt?: number
}

/**
 * The day as one axis: a curve per chain of work, solid where the control plane confirmed it and dashed where it did
 * not, and one vertical line for now. It answers "where did everything get to today" without a word of prose.
 */
export function TideTimeline({ from, to, now, nowLabel, ticks, chains }: {
  from: number
  to: number
  now: number
  nowLabel: string
  ticks: readonly string[]
  chains: readonly TideChain[]
}): ReactElement {
  const width = 1000
  const top = 14
  const bottom = 176
  const x = (at: number): number => Math.max(0, Math.min(width, ((at - from) / (to - from)) * width))
  const y = (level: number): number => bottom - Math.max(0, Math.min(1, level)) * (bottom - top)
  const path = (points: ReadonlyArray<readonly [number, number]>): string =>
    points.map(([at, level]) => `${x(at).toFixed(1)},${y(level).toFixed(1)}`).join(' ')
  const nowX = x(now)
  return (
    <section className="tide" aria-label="今天各条工作链的进展">
      <div className="tide-head">
        {ticks.map(tick => <span key={tick}>{tick}</span>)}
      </div>
      <div className="tide-plot">
      <svg viewBox={`0 0 ${width} 190`} preserveAspectRatio="none" role="img"
        aria-label={`${chains.length} 条工作链，今天的进展与未证实的部分`}>
        {[40, 95, 150].map(line => <line key={line} className="tide-axis" x1="0" y1={line} x2={width} y2={line} />)}
        {chains.map(chain => {
          const confirmed = chain.unconfirmedFrom === undefined
            ? chain.points
            : chain.points.filter(([at]) => at <= chain.unconfirmedFrom!)
          const rest = chain.unconfirmedFrom === undefined ? [] : chain.points.filter(([at]) => at > chain.unconfirmedFrom!)
          const bridge = confirmed.length > 0 && rest.length > 0 ? [confirmed[confirmed.length - 1]!, rest[0]!] : []
          return (
            <g key={chain.name}>
              <polyline className="tide-curve" points={path(confirmed)} />
              {rest.length > 0 ? <polyline className="tide-curve is-unconfirmed" points={path(bridge.length > 0 ? [bridge[0]!, ...rest] : rest)} /> : null}
              {chain.flagAt === undefined ? null : <circle className="tide-mark" cx={x(chain.flagAt)} cy={y(levelAt(chain, chain.flagAt))} r="4" />}
            </g>
          )
        })}
        <line className="tide-now" x1={nowX} y1={top - 6} x2={nowX} y2={bottom + 6} />
      </svg>
      {/* The label is markup, not SVG text: a viewBox stretched to the width would squash its letters. */}
      <span className="tide-now-label" style={nowX / width > 0.8
        ? { left: `${(nowX / width) * 100}%`, transform: 'translateX(calc(-100% - 8px))' }
        : { left: `${(nowX / width) * 100}%`, transform: 'translateX(8px)' }}>{nowLabel}</span>
      </div>
      <div className="tide-legend">
        {chains.map(chain => <span key={chain.name}><b>{chain.name}</b></span>)}
      </div>
    </section>
  )
}

/** The level of a chain at one time: the level of its latest point at or before that time. */
function levelAt(chain: TideChain, at: number): number {
  let level = 0
  for (const [time, value] of chain.points) if (time <= at) level = value
  return level
}
