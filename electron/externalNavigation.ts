import type { WebContents } from 'electron'
import { isAppDocument } from './security'

const MAX_EXTERNAL_URL_LENGTH = 2048

/** Validate an external URL for safe OS browser launch: https-only, no credentials, no control chars, bounded length. */
export function parseSafeExternalUrl(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_EXTERNAL_URL_LENGTH) return null
  if (/[\x00-\x1f\x7f]/.test(raw)) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null
    if (url.href.length > MAX_EXTERNAL_URL_LENGTH) return null
    return url.href
  } catch {
    return null
  }
}

/** Guard shell.openExternal so only validated HTTPS URLs without credentials can leave the app. */
export function createSafeOpenExternal(openExternal: (url: string) => Promise<unknown>): (raw: string) => Promise<void> {
  return async (raw: string) => {
    const safeUrl = parseSafeExternalUrl(raw)
    if (!safeUrl) throw new Error('不允许打开不受信任的外部链接')
    await openExternal(safeUrl)
  }
}

/** External pages open without inheriting the app window or its preload privileges. */
export function installExternalNavigation(contents: WebContents, openExternal: (url: string) => Promise<unknown>,
  internal: (url: string) => boolean = isAppDocument, onFailure: () => void = () => { console.warn('无法打开外部网页.') }): void {
  const open = (raw: string) => {
    try {
      const url = new URL(raw)
      if (!['http:', 'https:'].includes(url.protocol) || !isAppDocument(contents.getURL())) return
      void Promise.resolve().then(() => openExternal(url.href)).catch(() => onFailure())
    } catch { /* Unsupported schemes remain outside web navigation. */ }
  }
  contents.setWindowOpenHandler(details => { open(details.url); return { action: 'deny' } })
  const navigate = (event: { preventDefault(): void }, url: string) => {
    if (internal(url)) return
    event.preventDefault()
    open(url)
  }
  contents.on('will-navigate', navigate)
  contents.on('will-redirect', navigate)
}
