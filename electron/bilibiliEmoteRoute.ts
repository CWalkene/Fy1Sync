import { networkContext } from '../server/networkPolicy'
import { readPlatformBytes } from '../server/platformResponse'
import { safeFetch } from '../server/safeFetch'
import { bilibiliImageUrl } from '../src/core/bilibiliMetadata'
import { isAppOrigin } from './security'

const MAX_CACHE_ENTRIES = 32
const MAX_CACHE_BYTES = 16 * 1_048_576
const cache = new Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>()
let cacheBytes = 0
const allowedTypes = new Set(['image/png', 'image/gif', 'image/webp', 'image/jpeg'])

export function clearBilibiliEmoteCache(): void {
  cache.clear()
  cacheBytes = 0
}

export async function bilibiliEmoteResponse(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const target = bilibiliImageUrl(url.searchParams.get('url'))
  if (!isAppOrigin(url.href) || url.pathname !== '/bilibili-emote' || !target || request.method !== 'GET') {
    return new Response(null, { status: 404 })
  }
  try {
    request.signal.throwIfAborted()
    let image = cache.get(target)
    if (!image) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
      const { response } = await safeFetch(target, {
        enabled: true, hosts: [new URL(target).hostname], allowNonStandardPorts: false, maxRedirects: 0, requestTimeoutMs: 10_000,
      }, { signal, network: networkContext('bilibili'), headers: { Referer: 'https://live.bilibili.com/' } })
      const type = response.headers.get('content-type')?.split(';')[0]?.trim() ?? ''
      if (!response.ok || !allowedTypes.has(type)) {
        await response.body?.cancel()
        return new Response(null, { status: 502 })
      }
      image = { bytes: await readPlatformBytes(response, signal), type }
      if (!image.bytes.length) return new Response(null, { status: 502 })
      if (image.bytes.byteLength <= MAX_CACHE_BYTES) {
        while ((cache.size >= MAX_CACHE_ENTRIES || cacheBytes + image.bytes.byteLength > MAX_CACHE_BYTES) && cache.size > 0) {
          const oldestKey = cache.keys().next().value!
          const oldest = cache.get(oldestKey)
          cache.delete(oldestKey)
          if (oldest) cacheBytes = Math.max(0, cacheBytes - oldest.bytes.byteLength)
        }
        cache.set(target, image)
        cacheBytes += image.bytes.byteLength
      }
    }
    return new Response(image.bytes, {
      headers: { 'Content-Type': image.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'max-age=3600' },
    })
  } catch {
    return new Response(null, { status: 502 })
  }
}
