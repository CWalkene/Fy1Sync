import { MAX_PLATFORM_RESPONSE_BYTES } from '../platformResponse'

export const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
export const YOUTUBE_LIVE_BADGE_RE = /"style":"(?:BADGE_STYLE_TYPE_LIVE_NOW|LIVE)"|"badgeStyle":"THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE"/
export const YOUTUBE_UPCOMING_RE = /"upcomingEventData"|"style":"UPCOMING"|"badgeStyle":"THUMBNAIL_OVERLAY_BADGE_STYLE_UPCOMING"/

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function cleanText(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : ''
}

export function ytText(value: unknown, max = 500): string {
  const row = asRecord(value)
  return cleanText(
    row.simpleText
      ?? row.content
      ?? (Array.isArray(row.runs) ? row.runs.map(item => cleanText(asRecord(item).text, max)).join('') : ''),
    max,
  )
}

/** Parse one bounded JSON assignment from a YouTube HTML script without executing JavaScript. */
export function extractYouTubeScriptData(html: string, variable: string): unknown {
  if (Buffer.byteLength(html) > MAX_PLATFORM_RESPONSE_BYTES) return undefined
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(variable)) return undefined
  const assignment = new RegExp(`^(?:var\\s+)?${variable}\\s*=\\s*`)
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const body = script[1]!.trim()
    const match = assignment.exec(body)
    if (!match) continue
    // YouTube appends DOM setup statements after player JSON in the same script.
    // Scan one bounded JSON value without evaluating any trailing JavaScript.
    const start = match[0].length
    const stack: string[] = []
    let quoted = false
    let escaped = false
    for (let index = start; index < body.length; index++) {
      const char = body[index]!
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (char === '"') {
        quoted = true
      } else if (char === '{' || char === '[') {
        stack.push(char === '{' ? '}' : ']')
        if (stack.length > 128) return undefined
      } else if (char === '}' || char === ']') {
        if (stack.pop() !== char) return undefined
        if (!stack.length) {
          if (!/^\s*(?:;|$)/.test(body.slice(index + 1))) return undefined
          try { return JSON.parse(body.slice(start, index + 1)) as unknown } catch { return undefined }
        }
      } else if (!stack.length && !/\s/.test(char)) {
        return undefined
      }
    }
    return undefined
  }
  return undefined
}

export function findYouTubeSelectedTab(root: unknown, budget = 20_000): Record<string, unknown> | null {
  const stack: unknown[] = [root]
  let remaining = budget
  while (stack.length && --remaining > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const tab = asRecord(asRecord(value).tabRenderer)
    if (tab.selected === true) return tab
    stack.push(...Object.values(value).reverse())
  }
  return null
}

export function collectYouTubeVideoNodes(
  root: unknown,
  options: { budget?: number; onBudgetExceeded?: () => never } = {},
): Record<string, unknown>[] {
  const stack: unknown[] = [root]
  const videos: Record<string, unknown>[] = []
  let remaining = options.budget ?? 25_000
  while (stack.length && --remaining > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    const row = asRecord(value)
    const video = row.videoRenderer ?? row.gridVideoRenderer
      ?? (asRecord(row.lockupViewModel).contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ? row.lockupViewModel : undefined)
    if (video) videos.push(asRecord(video))
    else stack.push(...Object.values(value).reverse())
  }
  if (stack.length && options.onBudgetExceeded) options.onBudgetExceeded()
  return videos
}

export function isYouTubeLiveVideoNode(video: Record<string, unknown>): boolean {
  const serialized = JSON.stringify(video)
  return YOUTUBE_LIVE_BADGE_RE.test(serialized) && !YOUTUBE_UPCOMING_RE.test(serialized)
}
