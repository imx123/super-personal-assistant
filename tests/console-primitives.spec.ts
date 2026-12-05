/**
 * The console's own components: the state line, the segmented control, the waybill and the tide timeline.
 *
 * The state line always carries its word, so a reader who cannot tell the lines apart still reads the state; the tide
 * timeline draws the unconfirmed part of a chain dashed and keeps the label of now outside the stretched drawing.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Segmented, Slip, StateMark, TideTimeline } from '../src/console/primitives.tsx'

const html = (element: React.ReactElement): string => renderToStaticMarkup(element)

it('writes the word of a state beside its line, whatever the line looks like', () => {
  expect(html(createElement(StateMark, { state: 'unconfirmed', word: '已送出，未证实' })))
    .toContain('<span class="state-word">已送出，未证实</span>')
  expect(html(createElement(StateMark, { state: 'flag', word: '需要你处理' })))
    .toContain('state-line is-flag')
})

it('marks the choice in force of a segmented control and names the group', () => {
  const markup = html(createElement(Segmented, { label: '筛选', value: 'all', onChange: () => {},
    options: [{ value: 'all', label: '全部' }, { value: 'flag', label: '需要我处理' }] }))
  expect(markup).toContain('aria-label="筛选"')
  expect(markup).toContain('<button type="button" aria-pressed="true">全部</button>')
  expect(markup).toContain('aria-pressed="false">需要我处理')
})

it('lays a waybill out as fields and a scan log, newest first as it was given', () => {
  const markup = html(createElement(Slip, { no: 'SA-0412-01', title: '汇总今天通知',
    fields: [{ label: '来源', value: '手机 · 3 个应用' }, { label: '发起', value: '14:09' }],
    log: [{ at: '14:12', text: '已送出', tone: 'current' }, { at: '14:09', text: '预览已确认' }],
    note: '已送出的内容不能从模型端收回。' }))
  expect(markup).toContain('<span>来源</span><b>手机 · 3 个应用</b>')
  expect(markup).toContain('<li class="is-current"><time>14:12</time><span><b>已送出</b></span></li>')
  expect(markup).toContain('已送出的内容不能从模型端收回。')
})

it('draws the unconfirmed part of a chain dashed and keeps the label of now out of the stretched drawing', () => {
  const markup = html(createElement(TideTimeline, { from: 0, to: 100, now: 60, nowLabel: '现在 14:20',
    ticks: ['00:00', '24:00'],
    chains: [{ name: '每日简报', points: [[0, 0.1], [50, 0.6], [80, 0.7]], unconfirmedFrom: 50, flagAt: 20 }] }))
  expect(markup).toContain('<polyline class="tide-curve" points="0.0,159.8 500.0,78.8">')
  // The dashed part starts where the confirmed part ended and repeats no point.
  expect(markup).toContain('<polyline class="tide-curve is-unconfirmed" points="500.0,78.8 800.0,62.6">')
  expect(markup).toContain('class="tide-curve is-unconfirmed"')
  expect(markup).toContain('<circle class="tide-mark"')
  expect(markup).toContain('<span class="tide-now-label"')
  expect(markup).not.toContain('<text')
})
