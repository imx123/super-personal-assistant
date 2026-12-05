import { createHash } from 'node:crypto'

export const ANDROID_NOTIFICATION_SOURCE = 'android-notification'
export const ANDROID_NOTIFICATION_EVENT = 'notification.posted'
export const ANDROID_NOTIFICATION_DOMAIN = 'superagent.android.external-notification.v1'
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
{ source: AndroidNotificationSource; packageName: string; eventId: string; signature: string } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const fields = ['installationId', 'keyId', 'postedAt', 'packageName', 'eventId', 'signature']
  if (Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) return undefined
  const notification = value as Partial<AndroidNotificationInput>
  const source = readAndroidNotificationSource({ ...notification, nodeId })
  if (!source || !validNotificationPackage(notification.packageName)
      || typeof notification.eventId !== 'string' || !/^[a-f0-9]{64}$/.test(notification.eventId)
      || typeof notification.signature !== 'string' || !/^[A-Za-z0-9_-]{64,144}$/.test(notification.signature)) {
    return undefined
  }
  return { source, packageName: notification.packageName, eventId: notification.eventId, signature: notification.signature }
}

export function androidNotificationFresh(source: AndroidNotificationSource, now: string): boolean {
  const at = Number(source.postedAt)
  const current = Date.parse(now)
  return Number.isFinite(current) && at >= current - maxAgeMs && at <= current + maxFutureMs
}

/** Match the Android signing input byte for byte. Each field carries its UTF-8 byte length. */
export function androidNotificationCanonical(source: AndroidNotificationSource, eventId: string, packageName: string): string {
  return [ANDROID_NOTIFICATION_DOMAIN, source.nodeId, source.installationId, source.keyId, eventId, packageName, source.postedAt]
    .map(field => `${Buffer.byteLength(field, 'utf8')}:${field}`).join('')
}

export function scopedAndroidNotificationId(source: AndroidNotificationSource, eventId: string): string {
  // The phone's opaque event ID is only unique within its installation. A new key for that installation
  // must not reopen a wake-up that was already delivered by its former key.
  return createHash('sha256').update(JSON.stringify([source.nodeId, source.installationId, eventId])).digest('hex')
}