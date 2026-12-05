import { createHash } from 'node:crypto'
import { redact } from '../infra/redact.ts'

export const ANDROID_NOTIFICATION_SOURCE = 'android-notification'
export const ANDROID_NOTIFICATION_EVENT = 'notification.posted'
export const ANDROID_NOTIFICATION_DOMAIN = 'superagent.android.external-notification.v1'
export const ANDROID_NOTIFICATION_CONTENT_DOMAIN = 'superagent.android.external-notification.v2'

export const androidNotificationLevels = ['off', 'metadata', 'title', 'full'] as const
export type AndroidNotificationLevel = typeof androidNotificationLevels[number]
export const androidNotificationRank = (level: AndroidNotificationLevel): number => androidNotificationLevels.indexOf(level)

export interface AndroidNotificationContent {
  readonly contentMode: 'title' | 'full'
  readonly title: string
  readonly body: string
}
const maxAgeMs = 120_000
const maxFutureMs = 30_000

export interface AndroidNotificationSource {
  readonly nodeId: string
  readonly installationId: string
  readonly keyId: string
  readonly postedAt: string
}

export interface AndroidNotificationInput extends Omit<AndroidNotificationSource, 'nodeId'> {
  readonly eventId: string
  readonly packageName: string
  readonly signature: string
}

export const validNotificationNodeId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value)

export const validNotificationPackage = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 223 && /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(value)

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)

export function readAndroidNotificationSource(value: unknown): AndroidNotificationSource | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { nodeId, installationId, keyId, postedAt } = value as Partial<AndroidNotificationSource>
  if (!validNotificationNodeId(nodeId) || !validId(installationId) || !validId(keyId)
      || typeof postedAt !== 'string' || !/^[1-9][0-9]{12}$/.test(postedAt)) return undefined
  return { nodeId, installationId, keyId, postedAt }
}

export function readAndroidNotification(nodeId: string, value: unknown):
{ source: AndroidNotificationSource; packageName: string; eventId: string; signature: string;
  content?: AndroidNotificationContent } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const fields = ['installationId', 'keyId', 'postedAt', 'packageName', 'eventId', 'signature']
  const contentFields = ['contentMode', 'title', 'body']
  const hasContent = contentFields.some(field => Object.hasOwn(value, field))
  if (hasContent) fields.push(...contentFields)
  if (Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) return undefined
  const notification = value as Partial<AndroidNotificationInput & AndroidNotificationContent>
  const source = readAndroidNotificationSource({ ...notification, nodeId })
  if (!source || !validNotificationPackage(notification.packageName)
      || typeof notification.eventId !== 'string' || !/^[a-f0-9]{64}$/.test(notification.eventId)
      || typeof notification.signature !== 'string' || !/^[A-Za-z0-9_-]{64,144}$/.test(notification.signature)) {
    return undefined
  }
  let content: AndroidNotificationContent | undefined
  if (hasContent) {
    const { contentMode, title, body } = notification
    if ((contentMode !== 'title' && contentMode !== 'full') || !validAndroidText(title, 160)
        || !validAndroidText(body, 800) || (contentMode === 'title' && body !== '') || (!title && !body)) return undefined
    content = { contentMode, title, body }
  }
  return { source, packageName: notification.packageName, eventId: notification.eventId, signature: notification.signature,
    ...(content ? { content } : {}) }
}

function validAndroidText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit * 2 && [...value].length <= limit
    && !/[\ud800-\udfff]/u.test(value)
}

/** The phone already strips sensitive content. Apply an independent conservative check before a session sees it. */
export function sanitizedAndroidNotificationContent(content: AndroidNotificationContent): AndroidNotificationContent | undefined {
  const text = `${content.title}\n${content.body}`.normalize('NFKC')
    .replace(/[\p{Cf}\p{Cc}]+/gu, ' ')
  const otp = /(?:验证码|校验码|动态码|一次性(?:密码|码)|身份验证(?:码)?|安全码|交易码|登录码|\b(?:otp|2fa|mfa|totp|passcode|pin|authenticator|one[- ]time|(?:verification|security|login|confirmation|authentication)[ -]code)\b)/iu
  if (otp.test(text) || /^\s*[0-9](?:[ -]?[0-9]){3,9}\s*$/.test(text)
      || /\b(?:password|passwd|api[ -]?key|secret[ -]?key|bearer|access[ -]?token)\s*[:=]/iu.test(text)) return undefined
  const clean = (value: string, limit: number): string =>
    [...redact(value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim())].slice(0, limit).join('')
  const title = clean(content.title, 160)
  const body = content.contentMode === 'full' ? clean(content.body, 800) : ''
  return title || body ? { contentMode: content.contentMode, title, body } : undefined
}

export function androidNotificationFresh(source: AndroidNotificationSource, now: string): boolean {
  const at = Number(source.postedAt)
  const current = Date.parse(now)
  return Number.isFinite(current) && at >= current - maxAgeMs && at <= current + maxFutureMs
}

/** Match the Android signing input byte for byte. Each field carries its UTF-8 byte length. */
export function androidNotificationCanonical(source: AndroidNotificationSource, eventId: string, packageName: string,
  content?: AndroidNotificationContent): string {
  const fields = [content ? ANDROID_NOTIFICATION_CONTENT_DOMAIN : ANDROID_NOTIFICATION_DOMAIN,
    source.nodeId, source.installationId, source.keyId, eventId, packageName, source.postedAt]
  if (content) fields.push(content.contentMode, content.title, content.body)
  return fields.map(field => `${Buffer.byteLength(field, 'utf8')}:${field}`).join('')
}

export function scopedAndroidNotificationId(source: AndroidNotificationSource, eventId: string): string {
  // The phone's opaque event ID is only unique within its installation. A new key for that installation
  // must not reopen a wake-up that was already delivered by its former key.
  return createHash('sha256').update(JSON.stringify([source.nodeId, source.installationId, eventId])).digest('hex')
}